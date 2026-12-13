// One inbox: its tokens, cards, response log and push registrations, in the
// object's own SQLite database. The Worker validates every body before it gets
// here and passes the caller's token hash; this object owns auth because it
// owns the tokens table.
//
// A Durable Object runs one request at a time and `ctx.storage.sql` is
// synchronous, so each check and the write it guards share one
// `transactionSync`. Nothing awaits in between.
import { DurableObject } from 'cloudflare:workers';

import type {
  ApiError,
  Card,
  CardInput,
  CardPatch,
  CardPick,
  CardResponse,
  CardSnapshot,
  DeviceRegistration,
  DeviceTokenRequest,
  DeviceTokenResponse,
  HookNudge,
  HookResponse,
  InboxEvent,
  Kind,
  PushLevel,
  Source,
  StreamMessage,
  TokenRole,
  TokenScope,
} from './contract';
import { newToken, sha256Hex } from './crypto';
import { sendPush } from './push';

import type { Store } from './stores/review';

export interface RakazoReviewItem {
  kind: 'store_review';
  reviewKey: string;
  store: Store;
  storeName: string;
  app: string;
  appId: string;
  reviewId: string;
  rating: number;
  stars: string;
  title?: string;
  text: string;
  originalText?: string;
  author?: string;
  appVersion?: string;
  device?: string;
  locale?: string;
  updatedAt: string;
  maxReplyLength: number;
  replyTool: 'reply_to_app_store_review' | 'reply_to_google_play_review';
}

const RAKAZO_PENDING_PREFIX = 'rakazo.review.pending.';
const RAKAZO_SEEN_PREFIX = 'rakazo.review.seen.';

const parseTs = (value: string) => {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
};
/** Header the Worker uses to pass the caller's token hash on the stream upgrade. */
export const TOKEN_HASH_HEADER = 'x-apollo-token-hash';

export type Failure = { status: 400 | 401 | 403 | 404 | 409 | 422; body: ApiError };
export type Reply<T> = { status: 200 | 201; body: T } | { status: 204; body: null } | Failure;

export type TokenInfo = { id: string; role: TokenRole; name: string; createdAt: string; scope?: TokenScope; hook?: string };

type Principal = { id: string; role: TokenRole; name: string; scope?: TokenScope };
type TokenRow = { id: string; role: TokenRole; name: string; scope: string | null };
type Hook = { url: string; secret: string };
type CardRow = { data: string };
type EventRow = { seq: number; data: string };
type WithoutSeq<E> = E extends unknown ? Omit<E, 'seq'> : never;

const DEVICE: readonly TokenRole[] = ['device'];
const PRODUCER: readonly TokenRole[] = ['producer', 'connector'];
const CONNECTOR: readonly TokenRole[] = ['connector'];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SNAPSHOT_CLOSED_WINDOW = 7 * DAY;
const RETENTION = 30 * DAY;
const IDEMPOTENCY_WINDOW = DAY;
const EVENTS_PAGE = 500;
/** A claimed push is retried by the alarm if its send never reports back. */
const PUSH_LEASE = MINUTE;
/** Five retries, about ten minutes in total. */
const PUSH_RETRY_DELAYS = [30_000, MINUTE, 2 * MINUTE, 3 * MINUTE, 3.5 * MINUTE];
const HOOK_TIMEOUT = 5_000;

const DEFAULT_PUSH: Record<Kind, PushLevel> = { briefing: 'alert', approval: 'alert', update: 'passive' };

const fail = (status: Failure['status'], code: string, message: string, card?: Card): Failure => ({
  status,
  body: { error: { code, message, ...(card ? { card } : {}) } },
});
const ok = <T>(body: T, status: 200 | 201 = 200): Reply<T> => ({ status, body });
const noContent: Reply<null> = { status: 204, body: null };
const iso = (ms = Date.now()) => new Date(ms).toISOString();

// Append-only. Each entry runs once, in order; the applied count lives in the
// object's synchronous KV store and only ever goes up, so code rolled back to
// an older version never lowers it and a later deploy never re-runs a
// migration (an ALTER would fail and break the object).
const MIGRATIONS = [
  `
  CREATE TABLE tokens (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX tokens_by_name ON tokens (name);

  -- Indexed columns for queries; the full Card lives in data.
  CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    rev INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT,
    push_status TEXT NOT NULL DEFAULT 'none',
    push_attempts INTEGER NOT NULL DEFAULT 0,
    push_next_at INTEGER,
    data TEXT NOT NULL,
    UNIQUE (source, key)
  );

  -- AUTOINCREMENT so seq is never reused after retention deletes old rows.
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id TEXT NOT NULL,
    source TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX events_by_card ON events (card_id);

  CREATE TABLE devices (
    expo_push_token TEXT PRIMARY KEY,
    token_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    name TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX devices_by_token ON devices (token_id);

  -- Who a card still has to reach. Fixed when the card is created, so a
  -- retry never goes to a phone that registered (or re-registered) later.
  CREATE TABLE push_recipients (
    card_id TEXT NOT NULL,
    expo_push_token TEXT NOT NULL,
    token_id TEXT NOT NULL,
    PRIMARY KEY (card_id, expo_push_token)
  );
  CREATE INDEX push_recipients_by_token ON push_recipients (token_id);

  CREATE TABLE idempotency (
    token_id TEXT NOT NULL,
    key TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (token_id, key)
  );

  CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT INTO counters (name, value) VALUES ('rev', 0);
  `,
  // A TokenScope as JSON, or NULL for a token that may write any source.
  `ALTER TABLE tokens ADD COLUMN scope TEXT;`,
  // Bumped on every phase change, so a send still in flight from an earlier phase can tell it's stale.
  `ALTER TABLE cards ADD COLUMN push_generation INTEGER NOT NULL DEFAULT 0;`,
  // A producer's Hook as JSON, or NULL. See HookRequest.
  `ALTER TABLE tokens ADD COLUMN hook TEXT;`,
];

export class Inbox extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.storage.transactionSync(() => {
      const applied = ctx.storage.kv.get<number>('schemaVersion') ?? 0;
      if (applied < MIGRATIONS.length) {
        for (const migration of MIGRATIONS.slice(applied)) this.sql.exec(migration);
        ctx.storage.kv.put('schemaVersion', MIGRATIONS.length);
      }
    });
    // Answered by the runtime without waking a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // --- Cards -------------------------------------------------------------

  /**
   * Upserts by (source, key). A new card is pushed, and so is a re-upsert that
   * changes its phase. With `replaces`, the earlier card settles in the same
   * write and the two link.
   */
  async upsertCard(tokenHash: string, input: CardInput): Promise<Reply<Card>> {
    const who = this.#authorize(tokenHash, PRODUCER);
    if ('status' in who) return who;
    if (who.scope && input.source !== who.scope.source) return fail(403, 'out_of_scope', `this token only writes ${who.scope.source} cards`);
    if (who.scope && !linksAllowed(input, who.scope.urls)) return fail(403, 'link_not_allowed', `a link on this card is outside the token's allowed prefixes`);

    const { push, replaces, reopen, ...fields } = input;
    const { card, superseded, created, changed, pushing } = this.ctx.storage.transactionSync(() => {
      const stored = this.#cardBy('source = ? AND key = ?', input.source, input.key);
      // `reopen` brings a closed card back as if it had stayed open, with its answer cleared.
      const existing = stored && reopen && stored.state !== 'open' ? { ...stored, state: 'open' as const, resolution: undefined } : stored;
      if (existing && existing.state !== 'open') return { card: existing, superseded: [], created: false, changed: false, pushing: false };

      const id = existing?.id ?? crypto.randomUUID();
      const earlier = replaces === undefined || replaces === input.key ? undefined : this.#cardBy('source = ? AND key = ?', input.source, replaces);
      const link = earlier ? { replaces: { id: earlier.id, title: earlier.title } } : existing?.replaces ? { replaces: existing.replaces } : {};
      const plain = who.scope || existing?.plainText ? { plainText: true } : {};
      const rePush = existing !== undefined && fields.phase !== existing.phase;
      // Producer fields are replaced; state, resolution and links stay, and push changes only with the phase.
      const next = existing && {
        ...fields, ...link, ...plain, id, picks: keepDone(fields.picks, existing.picks),
        push: rePush ? push ?? DEFAULT_PUSH[input.kind] : existing.push,
        state: existing.state, resolution: existing.resolution, replacedBy: existing.replacedBy, createdAt: existing.createdAt,
      };
      // Producers re-post on every sync, and each write counts against the Durable Object row quota.
      if (stored && existing === stored && next && !earlier && sameCard(next, stored)) return { card: existing, superseded: [], created: false, changed: false, pushing: false };
      const card = next ? this.#commit(next) : this.#commit({ ...fields, ...link, ...plain, id, push: push ?? DEFAULT_PUSH[input.kind], state: 'open', createdAt: iso() });

      // A new phase drops whatever the last one still owed, so an old alert can't retry after it.
      if (rePush) {
        this.sql.exec(`DELETE FROM push_recipients WHERE card_id = ?`, id);
        this.sql.exec(`UPDATE cards SET push_generation = push_generation + 1 WHERE id = ?`, id);
      }
      const pushing = (!existing || rePush) && card.push !== 'none' && this.#addRecipients(card.id) > 0;
      if (pushing) this.sql.exec(`UPDATE cards SET push_status = 'pending', push_attempts = 0, push_next_at = ? WHERE id = ?`, Date.now(), card.id);
      else if (rePush) this.sql.exec(`UPDATE cards SET push_status = 'none', push_next_at = NULL WHERE id = ?`, id);

      const superseded = earlier && (earlier.state === 'open' || earlier.replacedBy?.id !== id)
        ? [this.#commit({ ...earlier, state: earlier.state === 'open' ? 'settled' : earlier.state, replacedBy: { id, title: card.title } })]
        : [];
      return { card, superseded, created: !existing, changed: true, pushing };
    });

    if (changed) this.#broadcast(...[card, ...superseded].map((c): StreamMessage => ({ type: 'card', card: c })));
    if (pushing) this.ctx.waitUntil(this.#deliverDuePushes());
    await this.#scheduleAlarm();
    return ok(card, created ? 201 : 200);
  }

  async patchCard(tokenHash: string, id: string, patch: CardPatch): Promise<Reply<Card>> {
    const who = this.#authorize(tokenHash, PRODUCER);
    if ('status' in who) return who;

    const result = this.ctx.storage.transactionSync(() => {
      const card = this.#cardBy('id = ?', id);
      if (!card) return fail(404, 'not_found', 'card not found');
      if (who.scope && card.source !== who.scope.source) return fail(403, 'out_of_scope', `this token only writes ${who.scope.source} cards`);
      // Only an open card changes state. Closing a closed card is a no-op.
      const { state, ...fields } = patch;
      const next = { ...card, ...fields, ...(who.scope ? { plainText: true } : {}), state: card.state === 'open' && state ? state : card.state };
      if (JSON.stringify(next) === JSON.stringify(card)) return { card, changed: false };
      return { card: this.#commit(next), changed: true };
    });
    if ('status' in result) return result;

    if (result.changed) {
      this.#broadcast({ type: 'card', card: result.card });
      await this.#scheduleAlarm();
    }
    return ok(result.card);
  }

  /** Every open card plus cards closed in the last 7 days, with the rev they were read at. */
  listCards(tokenHash: string): Reply<CardSnapshot> {
    const who = this.#authorize(tokenHash, DEVICE);
    if ('status' in who) return who;

    return ok(
      this.ctx.storage.transactionSync(() => ({
        rev: this.#rev(),
        cards: this.sql
          .exec<CardRow>(`SELECT data FROM cards WHERE state = 'open' OR updated_at >= ? ORDER BY rev DESC`, iso(Date.now() - SNAPSHOT_CLOSED_WINDOW))
          .toArray()
          .map(parseCard),
      })),
    );
  }

  /**
   * Records a phone's answer. The first action sets the card's resolution:
   * approvals and updates resolve and later actions get 409; a briefing (so
   * picks keep working) or a `keepOpen` card (so its producer can move it on)
   * stays open, and later actions return it unchanged. A `repeat` action
   * records an event each time and leaves the card as it is. `text` comes
   * with, and only with, an `input` action. A replayed Idempotency-Key
   * returns the stored response.
   */
  async respond(tokenHash: string, id: string, response: CardResponse, idempotency: { key: string; bodyHash: string }): Promise<Reply<Card>> {
    const who = this.#authorize(tokenHash, DEVICE);
    if ('status' in who) return who;

    const result = this.ctx.storage.transactionSync((): Failure | { card: Card; changed: boolean; logged?: Source } => {
      const [prior] = this.sql
        .exec<{ body_hash: string; response: string }>(
          'SELECT body_hash, response FROM idempotency WHERE token_id = ? AND key = ? AND created_at > ?',
          who.id,
          idempotency.key,
          Date.now() - IDEMPOTENCY_WINDOW,
        )
        .toArray();
      if (prior) {
        return prior.body_hash === idempotency.bodyHash
          ? { card: parseCard({ data: prior.response }), changed: false }
          : fail(422, 'idempotency_mismatch', 'this Idempotency-Key was used with a different body');
      }

      const card = this.#cardBy('id = ?', id);
      if (!card) return fail(404, 'not_found', 'card not found');
      if (card.state !== 'open') return fail(409, 'card_closed', `card is ${card.state}`, card);

      const at = iso();
      const base = { cardId: card.id, source: card.source, key: card.key, at, by: who.name };
      let next: Card;
      // Undefined when the card is returned unchanged.
      let event: WithoutSeq<InboxEvent> | undefined;
      if ('actionId' in response) {
        const action = card.actions?.find((a) => a.id === response.actionId && !a.url);
        if (!action) return fail(400, 'unknown_action', 'card has no such recordable action');
        if ((action.input === 'text') !== (response.text !== undefined)) {
          return fail(400, 'bad_text', action.input === 'text' ? 'this action needs text' : 'this action takes no text');
        }
        const resolution = { actionId: action.id, by: who.name, at };
        const staysOpen = card.kind === 'briefing' || card.keepOpen === true;
        if (action.repeat) {
          next = card;
          event = { ...base, type: 'action', actionId: action.id, ...(response.text === undefined ? {} : { text: response.text }) };
        } else if (staysOpen && card.resolution) {
          // The first answer wins. Later ones return the card as it is.
          next = card;
        } else {
          next = this.#commit({ ...card, state: staysOpen ? 'open' : 'resolved', resolution });
          event = { ...base, type: 'action', actionId: action.id, ...(response.text === undefined ? {} : { text: response.text }) };
        }
      } else {
        if (!card.picks?.some((p) => p.n === response.pick)) return fail(400, 'unknown_pick', 'card has no such pick');
        const picks = card.picks.map((p) => (p.n === response.pick ? { ...p, done: response.done } : p));
        next = this.#commit({ ...card, picks });
        event = { ...base, type: 'pick', pick: response.pick, done: response.done };
      }

      if (event) this.sql.exec('INSERT INTO events (card_id, source, data) VALUES (?, ?, ?)', card.id, card.source, JSON.stringify(event));
      // Stored even for a no-op, so the key can't later carry a different body.
      this.sql.exec(
        'INSERT OR REPLACE INTO idempotency (token_id, key, body_hash, response, created_at) VALUES (?, ?, ?, ?, ?)',
        who.id,
        idempotency.key,
        idempotency.bodyHash,
        JSON.stringify(next),
        Date.now(),
      );
      return { card: next, changed: next !== card, ...(event ? { logged: card.source } : {}) };
    });

    if ('status' in result) return result;
    if (result.changed) this.#broadcast({ type: 'card', card: result.card });
    if (result.logged) this.ctx.waitUntil(this.#nudgeHooks(result.logged));
    // A resolved card waits on retention, and every answer leaves an idempotency record to sweep.
    await this.#scheduleAlarm();
    return ok(result.card);
  }

  /** The response log, oldest first. Producers page with the last seq they saw. */
  listEvents(tokenHash: string, query: { after?: number; source?: string }): Reply<InboxEvent[]> {
    const who = this.#authorize(tokenHash, PRODUCER);
    if ('status' in who) return who;

    if (who.scope && query.source !== undefined && query.source !== who.scope.source) return fail(403, 'out_of_scope', `this token only reads ${who.scope.source} events`);
    const after = query.after ?? 0;
    const source = who.scope?.source ?? query.source;
    const rows = source
      ? this.sql.exec<EventRow>('SELECT seq, data FROM events WHERE seq > ? AND source = ? ORDER BY seq LIMIT ?', after, source, EVENTS_PAGE)
      : this.sql.exec<EventRow>('SELECT seq, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?', after, EVENTS_PAGE);
    return ok(rows.toArray().map((row): InboxEvent => ({ seq: row.seq, ...JSON.parse(row.data) })));
  }

  // --- State for jobs the Worker runs itself, like store reviews ---------

  jobNumber(name: string): number | undefined {
    return this.ctx.storage.kv.get<number>(`job.${name}`);
  }

  jobText(name: string): string | undefined {
    return this.ctx.storage.kv.get<string>(`job.${name}`);
  }

  /** `undefined` deletes it. */
  setJobValue(name: string, value: string | number | undefined) {
    if (value === undefined) this.ctx.storage.kv.delete(`job.${name}`);
    else this.ctx.storage.kv.put(`job.${name}`, value);
  }

  /** True if the caller now holds `name` for `ms`. One holder at a time; a holder that dies lets go when the lease runs out. */
  takeJobLease(name: string, ms: number) {
    const key = `job.lease.${name}`;
    const now = Date.now();
    if ((this.ctx.storage.kv.get<number>(key) ?? 0) > now) return false;
    this.ctx.storage.kv.put(key, now + ms);
    return true;
  }

  releaseJobLease(name: string) {
    this.ctx.storage.kv.delete(`job.lease.${name}`);
  }

  // --- Rakazo store-review bridge queue ----------------------------------

  hasReviewCard(key: string): boolean {
    return this.sql.exec(`SELECT 1 FROM cards WHERE source = 'reviews' AND key = ?`, key).toArray().length > 0;
  }

  /**
   * Queues a review turn for Rakazo unless this version (or a newer one) was
   * already delivered or seeded. `alreadyReplied` records the version as seen
   * and drops any non-newer pending item; `isBacklog` seeds only on first
   * sighting so an undelivered pending item isn't lost after 48 hours.
   */
  queueRakazoReview(item: RakazoReviewItem, options: { alreadyReplied: boolean; isBacklog: boolean }) {
    this.ctx.storage.transactionSync(() => {
      const seenKey = `${RAKAZO_SEEN_PREFIX}${item.reviewKey}`;
      const pendingKey = `${RAKAZO_PENDING_PREFIX}${item.reviewKey}`;
      const seen = this.ctx.storage.kv.get<string>(seenKey);
      const pendingRaw = this.ctx.storage.kv.get<string>(pendingKey);
      const pending = pendingRaw ? (JSON.parse(pendingRaw) as RakazoReviewItem) : undefined;
      const itemMs = parseTs(item.updatedAt);
      const seenMs = seen ? parseTs(seen) : -Infinity;
      const pendingMs = pending ? parseTs(pending.updatedAt) : -Infinity;

      if (options.alreadyReplied) {
        if (itemMs >= seenMs) this.ctx.storage.kv.put(seenKey, item.updatedAt);
        if (pending && itemMs >= pendingMs) this.ctx.storage.kv.delete(pendingKey);
        return;
      }
      if (itemMs <= seenMs) return;
      if (options.isBacklog && !seen && !pending) {
        this.ctx.storage.kv.put(seenKey, item.updatedAt);
        return;
      }
      if (pending && itemMs < pendingMs) return;
      this.ctx.storage.kv.put(pendingKey, JSON.stringify(item));
    });
  }

  listRakazoReviews(): RakazoReviewItem[] {
    const items: RakazoReviewItem[] = [];
    for (const [, raw] of this.ctx.storage.kv.list<string>({ prefix: RAKAZO_PENDING_PREFIX })) {
      items.push(JSON.parse(raw) as RakazoReviewItem);
    }
    return items.sort((a, b) => parseTs(a.updatedAt) - parseTs(b.updatedAt));
  }

  /** Marks a review turn delivered; keeps a newer edit queued if one arrived in between. */
  markRakazoReviewDelivered(reviewKey: string, updatedAt: string) {
    this.ctx.storage.transactionSync(() => {
      const seenKey = `${RAKAZO_SEEN_PREFIX}${reviewKey}`;
      const pendingKey = `${RAKAZO_PENDING_PREFIX}${reviewKey}`;
      const ackMs = parseTs(updatedAt);
      const seen = this.ctx.storage.kv.get<string>(seenKey);
      if (!seen || ackMs >= parseTs(seen)) this.ctx.storage.kv.put(seenKey, updatedAt);
      const raw = this.ctx.storage.kv.get<string>(pendingKey);
      if (raw && parseTs((JSON.parse(raw) as RakazoReviewItem).updatedAt) <= ackMs) {
        this.ctx.storage.kv.delete(pendingKey);
      }
    });
  }

  /** Clears a pending review up to `updatedAt` after a reply is sent, preserving any newer edit. */
  clearRakazoReviewPending(reviewKey: string, updatedAt?: string) {
    if (!updatedAt) return;
    this.ctx.storage.transactionSync(() => {
      const seenKey = `${RAKAZO_SEEN_PREFIX}${reviewKey}`;
      const pendingKey = `${RAKAZO_PENDING_PREFIX}${reviewKey}`;
      const clearMs = parseTs(updatedAt);
      const seen = this.ctx.storage.kv.get<string>(seenKey);
      if (!seen || clearMs >= parseTs(seen)) this.ctx.storage.kv.put(seenKey, updatedAt);
      const raw = this.ctx.storage.kv.get<string>(pendingKey);
      if (raw && parseTs((JSON.parse(raw) as RakazoReviewItem).updatedAt) <= clearMs) {
        this.ctx.storage.kv.delete(pendingKey);
      }
    });
  }

  /** Removes Rakazo bridge state older than `cutoffMs` so KV storage stays bounded. */
  pruneRakazoReviews(cutoffMs: number) {
    this.ctx.storage.transactionSync(() => {
      for (const [key, raw] of this.ctx.storage.kv.list<string>({ prefix: RAKAZO_PENDING_PREFIX })) {
        if (parseTs((JSON.parse(raw) as RakazoReviewItem).updatedAt) < cutoffMs) {
          this.ctx.storage.kv.delete(key);
        }
      }
      for (const [key, seenAt] of this.ctx.storage.kv.list<string>({ prefix: RAKAZO_SEEN_PREFIX })) {
        if (parseTs(seenAt) < cutoffMs) {
          this.ctx.storage.kv.delete(key);
        }
      }
    });
  }

  // --- Devices and tokens -------------------------------------------------

  registerDevice(tokenHash: string, registration: DeviceRegistration): Reply<null> {
    const who = this.#authorize(tokenHash, DEVICE);
    if ('status' in who) return who;

    this.ctx.storage.transactionSync(() => {
      // A push token that moves to a new device token leaves its old owner's
      // pending pushes behind; the new owner decides from here on.
      this.sql.exec('DELETE FROM push_recipients WHERE expo_push_token = ? AND token_id != ?', registration.expoPushToken, who.id);
      this.sql.exec(
        `INSERT INTO devices (expo_push_token, token_id, platform, name, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (expo_push_token) DO UPDATE SET token_id = excluded.token_id, platform = excluded.platform, name = excluded.name`,
        registration.expoPushToken,
        who.id,
        registration.platform,
        registration.name ?? null,
        iso(),
      );
    });
    return noContent;
  }

  unregisterDevice(tokenHash: string): Reply<null> {
    const who = this.#authorize(tokenHash, DEVICE);
    if ('status' in who) return who;

    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM devices WHERE token_id = ?', who.id);
      this.sql.exec('DELETE FROM push_recipients WHERE token_id = ?', who.id);
    });
    return noContent;
  }

  /** Mints a device token named after the connector's device id, revoking any earlier one. */
  async mintDeviceToken(tokenHash: string, request: DeviceTokenRequest): Promise<Reply<DeviceTokenResponse>> {
    const token = newToken();
    const hash = await sha256Hex(token);
    // Authorize after the await so the check and the writes stay in one step.
    const who = this.#authorize(tokenHash, CONNECTOR);
    if ('status' in who) return who;

    this.#revoke(this.#deviceTokenIds(request.name), () => this.#insertToken(hash, 'device', request.name));
    return ok({ token, name: request.name }, 201);
  }

  revokeDeviceToken(tokenHash: string, name: string): Reply<null> {
    const who = this.#authorize(tokenHash, CONNECTOR);
    if ('status' in who) return who;

    this.#revoke(this.#deviceTokenIds(name));
    return noContent;
  }

  // --- Admin (the Worker checks ADMIN_SECRET before calling these) --------

  async createToken(request: { role: TokenRole; name: string; scope?: TokenScope }): Promise<TokenInfo & { token: string }> {
    const token = newToken();
    const info = this.#insertToken(await sha256Hex(token), request.role, request.name, request.scope);
    return { ...info, token };
  }

  listTokens(): TokenInfo[] {
    return this.sql
      .exec<TokenRow & { createdAt: string; hook: string | null }>('SELECT id, role, name, scope, hook, created_at AS createdAt FROM tokens ORDER BY created_at')
      .toArray()
      .map(({ scope, hook, ...info }) => ({ ...info, ...parseScope(scope), ...(hook ? { hook: (JSON.parse(hook) as Hook).url } : {}) }));
  }

  /** Sets a producer token's hook with a new secret, replacing any earlier one. */
  setHook(id: string, url: string): Reply<HookResponse> {
    const [token] = this.sql.exec<{ role: TokenRole }>('SELECT role FROM tokens WHERE id = ?', id).toArray();
    if (!token) return fail(404, 'not_found', 'token not found');
    if (!PRODUCER.includes(token.role)) return fail(400, 'not_producer', 'only producer and connector tokens take a hook');
    const secret = newToken();
    this.sql.exec('UPDATE tokens SET hook = ? WHERE id = ?', JSON.stringify({ url, secret } satisfies Hook), id);
    return ok({ secret });
  }

  /** Replaces a scoped token's link prefixes. Takes effect on its next request. */
  setLinks(id: string, urls: string[]): Reply<TokenInfo> {
    const [token] = this.sql.exec<{ scope: string | null }>('SELECT scope FROM tokens WHERE id = ?', id).toArray();
    if (!token) return fail(404, 'not_found', 'token not found');
    const { scope } = parseScope(token.scope);
    if (!scope) return fail(400, 'not_scoped', 'only a token limited to one source has link prefixes');
    this.sql.exec('UPDATE tokens SET scope = ? WHERE id = ?', JSON.stringify({ ...scope, urls } satisfies TokenScope), id);
    const info = this.listTokens().find((candidate) => candidate.id === id);
    return info ? ok(info) : fail(404, 'not_found', 'token not found');
  }

  clearHook(id: string): boolean {
    return this.sql.exec('UPDATE tokens SET hook = NULL WHERE id = ? RETURNING id', id).toArray().length > 0;
  }

  revokeToken(id: string): boolean {
    const found = this.sql.exec('SELECT 1 FROM tokens WHERE id = ?', id).toArray().length > 0;
    if (found) this.#revoke([id]);
    return found;
  }

  // --- Stream ------------------------------------------------------------

  /** Accepts the device WebSocket. Hibernation keeps idle sockets free. */
  async fetch(request: Request): Promise<Response> {
    const who = this.#authorize(request.headers.get(TOKEN_HASH_HEADER) ?? '', DEVICE);
    if ('status' in who) return Response.json(who.body, { status: who.status });

    const { 0: client, 1: server } = new WebSocketPair();
    // Tagged with the token id so revocation can find and close it.
    this.ctx.acceptWebSocket(server, [who.id]);
    return new Response(null, { status: 101, webSocket: client });
  }

  // The stream is server to client; anything else a phone sends is ignored.
  async webSocketMessage() {}

  // --- Alarm -------------------------------------------------------------

  /** Settles expired cards, applies retention, and sends due pushes. */
  async alarm() {
    const now = Date.now();
    const { settled, removed } = this.ctx.storage.transactionSync(() => {
      const settled = this.sql
        .exec<CardRow>(`SELECT data FROM cards WHERE state = 'open' AND expires_at <= ?`, iso(now))
        .toArray()
        .map((row) => this.#commit({ ...parseCard(row), state: 'settled' }));

      const cutoff = iso(now - RETENTION);
      this.sql.exec(`DELETE FROM events WHERE card_id IN (SELECT id FROM cards WHERE state != 'open' AND updated_at < ?)`, cutoff);
      const removed = this.sql
        .exec<{ id: string }>(`DELETE FROM cards WHERE state != 'open' AND updated_at < ? RETURNING id`, cutoff)
        .toArray()
        .map((row) => row.id);
      this.sql.exec('DELETE FROM idempotency WHERE created_at <= ?', now - IDEMPOTENCY_WINDOW);
      return { settled, removed };
    });

    this.#broadcast(
      ...settled.map((card): StreamMessage => ({ type: 'card', card })),
      ...removed.map((id): StreamMessage => ({ type: 'remove', id })),
    );
    await this.#deliverDuePushes();
    await this.#scheduleAlarm();
  }

  // --- Internals ---------------------------------------------------------

  #authorize(tokenHash: string, roles: readonly TokenRole[]): Principal | Failure {
    const [token] = this.sql.exec<TokenRow>('SELECT id, role, name, scope FROM tokens WHERE hash = ?', tokenHash).toArray();
    if (!token) return fail(401, 'unauthorized', 'token is missing, invalid or revoked');
    if (!roles.includes(token.role)) return fail(403, 'forbidden', `needs a ${roles.join(' or ')} token`);
    const { scope, ...principal } = token;
    return { ...principal, ...parseScope(scope) };
  }

  #insertToken(hash: string, role: TokenRole, name: string, scope?: TokenScope): TokenInfo {
    const info: TokenInfo = { id: crypto.randomUUID(), role, name, createdAt: iso(), ...(scope ? { scope } : {}) };
    this.sql.exec(
      'INSERT INTO tokens (id, hash, role, name, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      info.id, hash, role, name, scope ? JSON.stringify(scope) : null, info.createdAt,
    );
    return info;
  }

  /** Tells each producer that can read `source` events that there's a new one. Failures only log: producers still poll. */
  async #nudgeHooks(source: Source) {
    const hooks = this.sql
      .exec<{ name: string; scope: string | null; hook: string }>('SELECT name, scope, hook FROM tokens WHERE hook IS NOT NULL')
      .toArray()
      .filter((row) => (parseScope(row.scope).scope?.source ?? source) === source);
    await Promise.all(hooks.map(async (row) => {
      const hook: Hook = JSON.parse(row.hook);
      const status = await fetch(hook.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${hook.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source } satisfies HookNudge),
        signal: AbortSignal.timeout(HOOK_TIMEOUT),
      }).then((response) => response.status, () => 0);
      if (status < 200 || status >= 300) console.warn(`hook for ${row.name} answered ${status || 'nothing'}`);
    }));
  }

  #deviceTokenIds(name: string) {
    return this.sql
      .exec<{ id: string }>(`SELECT id FROM tokens WHERE role = 'device' AND name = ?`, name)
      .toArray()
      .map((row) => row.id);
  }

  /** Deletes tokens with their push registrations and pending pushes, then closes their sockets. */
  #revoke(ids: string[], alsoInTransaction?: () => void) {
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        this.sql.exec('DELETE FROM tokens WHERE id = ?', id);
        this.sql.exec('DELETE FROM devices WHERE token_id = ?', id);
        this.sql.exec('DELETE FROM push_recipients WHERE token_id = ?', id);
        this.sql.exec('DELETE FROM idempotency WHERE token_id = ?', id);
      }
      alsoInTransaction?.();
    });
    for (const id of ids) {
      for (const ws of this.ctx.getWebSockets(id)) ws.close(1008, 'token revoked');
    }
  }

  #cardBy(where: string, ...bindings: string[]): Card | undefined {
    const [row] = this.sql.exec<CardRow>(`SELECT data FROM cards WHERE ${where}`, ...bindings).toArray();
    return row && parseCard(row);
  }

  #rev() {
    return this.sql.exec<{ value: number }>(`SELECT value FROM counters WHERE name = 'rev'`).one().value;
  }

  /** Writes a card with the next inbox rev. Every card write goes through here. */
  #commit(card: Omit<Card, 'rev' | 'updatedAt'>): Card {
    const rev = this.sql.exec<{ value: number }>(`UPDATE counters SET value = value + 1 WHERE name = 'rev' RETURNING value`).one().value;
    const next: Card = { ...card, rev, updatedAt: iso() };
    this.sql.exec(
      `INSERT INTO cards (id, source, key, state, rev, updated_at, expires_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state, rev = excluded.rev, updated_at = excluded.updated_at,
         expires_at = excluded.expires_at, data = excluded.data`,
      next.id,
      next.source,
      next.key,
      next.state,
      next.rev,
      next.updatedAt,
      next.expiresAt ?? null,
      JSON.stringify(next),
    );
    return next;
  }

  #broadcast(...messages: StreamMessage[]) {
    if (messages.length === 0) return;
    const frames = messages.map((message) => JSON.stringify(message));
    for (const ws of this.ctx.getWebSockets()) {
      try {
        for (const frame of frames) ws.send(frame);
      } catch {
        // The socket is closing; the phone reconciles when it reconnects.
      }
    }
  }

  /** Fixes a new card's recipients to the phones registered right now. Returns how many. */
  #addRecipients(cardId: string) {
    this.sql.exec('INSERT INTO push_recipients (card_id, expo_push_token, token_id) SELECT ?, expo_push_token, token_id FROM devices', cardId);
    return this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM push_recipients WHERE card_id = ?', cardId).one().n;
  }

  /**
   * Sends every push that is due to the recipients it still owes. Claiming is
   * one statement that runs before the first await, so the alarm and an upsert
   * can't send the same card twice. Recipients with an ok ticket are done; the
   * rest are retried, up to five times.
   */
  async #deliverDuePushes() {
    const now = Date.now();
    const due = this.sql
      .exec<{ id: string; data: string; push_attempts: number; push_generation: number }>(
        `UPDATE cards SET push_next_at = ? WHERE push_status = 'pending' AND push_next_at <= ? RETURNING id, data, push_attempts, push_generation`,
        now + PUSH_LEASE,
        now,
      )
      .toArray();

    await Promise.all(
      due.map(async (row) => {
        const card = parseCard(row);
        const recipients = this.sql
          .exec<{ expo_push_token: string }>('SELECT expo_push_token FROM push_recipients WHERE card_id = ?', row.id)
          .toArray()
          .map((r) => r.expo_push_token);
        const done = (status: 'sent' | 'failed' | 'skipped') => {
          this.sql.exec('DELETE FROM push_recipients WHERE card_id = ?', row.id);
          this.sql.exec('UPDATE cards SET push_status = ?, push_next_at = NULL WHERE id = ?', status, row.id);
        };
        // Closed before it went out, or every recipient was revoked.
        if (card.state !== 'open' || recipients.length === 0) return this.ctx.storage.transactionSync(() => done('skipped'));

        const outcome = await sendPush(card, recipients, this.env.EXPO_ACCESS_TOKEN);
        this.ctx.storage.transactionSync(() => {
          if (outcome.status === 'tickets')
            for (const token of outcome.unregistered) {
              this.sql.exec('DELETE FROM devices WHERE expo_push_token = ?', token);
              this.sql.exec('DELETE FROM push_recipients WHERE expo_push_token = ?', token);
            }
          // A phase change during the send reset this card's delivery; that new delivery isn't this send's to finish.
          const current = this.sql.exec<{ push_generation: number }>('SELECT push_generation FROM cards WHERE id = ?', row.id).toArray()[0];
          if (current?.push_generation !== row.push_generation) return;
          if (outcome.status === 'failed') return done('failed');
          if (outcome.status === 'tickets')
            for (const token of outcome.delivered) this.sql.exec('DELETE FROM push_recipients WHERE card_id = ? AND expo_push_token = ?', row.id, token);
          // Revocation may also have removed recipients while the send was in flight.
          const left = this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM push_recipients WHERE card_id = ?', row.id).one().n;
          if (left === 0) return done('sent');
          const delay = PUSH_RETRY_DELAYS[row.push_attempts];
          if (delay === undefined) {
            console.warn(`push for card ${row.id} gave up with ${left} recipient(s) left`);
            return done('failed');
          }
          this.sql.exec('UPDATE cards SET push_attempts = push_attempts + 1, push_next_at = ? WHERE id = ?', Date.now() + delay, row.id);
        });
      }),
    );
    if (due.length > 0) await this.#scheduleAlarm();
  }

  /**
   * Keeps one alarm at the earliest of: the next card expiry, the next due
   * push, and a daily sweep while anything awaits retention.
   */
  async #scheduleAlarm() {
    const { expiry, push, sweep } = this.sql
      .exec<{ expiry: string | null; push: number | null; sweep: number }>(
        `SELECT
          (SELECT min(expires_at) FROM cards WHERE state = 'open') AS expiry,
          (SELECT min(push_next_at) FROM cards WHERE push_status = 'pending') AS push,
          EXISTS (SELECT 1 FROM cards WHERE state != 'open') OR EXISTS (SELECT 1 FROM idempotency) AS sweep`,
      )
      .one();
    const candidates = [expiry ? Date.parse(expiry) : null, push, sweep ? Date.now() + DAY : null].filter((at) => at !== null);
    if (candidates.length === 0) return;
    const next = Math.min(...candidates);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }
}

function parseCard(row: CardRow): Card {
  return JSON.parse(row.data);
}

/** Whether a card would store the same content again, ignoring the `rev` and `updatedAt` a write stamps. */
function sameCard(next: Omit<Card, 'rev' | 'updatedAt'>, { rev: _rev, updatedAt: _updatedAt, ...stored }: Card) {
  // Keys sorted at every level, so property order never counts as a change.
  const canonical = (value: unknown) => JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
  return canonical(next) === canonical(stored);
}

/** `{ scope }` for a scoped token's stored column, `{}` for an unscoped one. */
function parseScope(column: string | null): { scope?: TokenScope } {
  return column === null ? {} : { scope: JSON.parse(column) };
}

/**
 * A scoped token's tappable links, `url`, action and pick URLs, stay under its
 * prefixes and must be canonical (what `new URL` prints), so a path like
 * `/HashingSeeds/../elsewhere` can't pass the prefix and then resolve outside
 * it. Links in the body aren't checked: the card is marked `plainText`, so
 * none of them can be opened.
 */
function linksAllowed(input: CardInput, prefixes: readonly string[]) {
  const canonical = (link: string) => URL.canParse(link) && new URL(link).href === link;
  return [input.url, ...(input.actions ?? []).map((action) => action.url), ...(input.picks ?? []).map((pick) => pick.url)]
    .filter((link) => link !== undefined)
    .every((link) => canonical(link) && prefixes.some((prefix) => link.startsWith(prefix)));
}

/** A re-upserted pick keeps its done value when one with the same n and text existed. */
function keepDone(next: CardPick[] | undefined, previous: CardPick[] | undefined) {
  return next?.map((pick) => {
    const match = previous?.find((p) => p.n === pick.n && p.text === pick.text);
    return match ? { ...pick, done: match.done } : pick;
  });
}
