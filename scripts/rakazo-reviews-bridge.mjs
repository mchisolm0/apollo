#!/usr/bin/env node
/**
 * why: Rakazo runs on Matthew's Mac behind Tailscale, where apollo-cloud can't
 * reach it. This daemon polls apollo-cloud for unreplied App Store and Google
 * Play reviews, posts each review turn to a Rakazo webhook routine, and acks
 * delivery so it catches up cleanly after the Mac sleeps.
 *
 *   node scripts/rakazo-reviews-bridge.mjs            run in the foreground
 *   node scripts/rakazo-reviews-bridge.mjs --install  install macOS LaunchAgent (main checkout only)
 *
 * Settings come from the environment, or from ~/.config/apollo/rakazo-reviews-bridge.env:
 *   APOLLO_CLOUD_URL       https://apollo-cloud.<account>.workers.dev
 *   RAKAZO_REVIEWS_TOKEN   matches the Worker's RAKAZO_REVIEWS_TOKEN secret
 *   RAKAZO_WEBHOOK_URL     http://127.0.0.1:<port>/api/v1/bots/<bot id>/webhook
 *   RAKAZO_WEBHOOK_SECRET  the bot's webhook secret
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const ENV_FILE = path.join(os.homedir(), '.config', 'apollo', 'rakazo-reviews-bridge.env');
const LABEL = 'com.apollo.rakazo-reviews-bridge';
const POLL_MS = 60_000;
const TIMEOUT_MS = 15_000;

export async function fetchPendingReviews({ url, token }, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(`${url.replace(/\/$/, '')}/rakazo/reviews/pending`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Apollo answered ${response.status} listing pending reviews`);
  const data = await response.json();
  return Array.isArray(data?.reviews) ? data.reviews : [];
}

export async function postReviewToRakazo({ url, secret }, item, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `store-review:${item.reviewKey}:${item.updatedAt}`,
    },
    body: JSON.stringify(item),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const result = await response.json().catch(() => null);
  // why: Rakazo answers 200 with `ignored` when the bot has no active webhook routine, dropping the event.
  if (result && typeof result === 'object' && result.ignored) {
    throw new Error('the Rakazo bot has no active webhook routine');
  }
  if (!response.ok) throw new Error(`Rakazo answered ${response.status}`);
  if (!result || typeof result !== 'object' || result.ok !== true || typeof result.messageId !== 'string') {
    throw new Error('Rakazo returned an unexpected webhook response');
  }
}

export async function ackDeliveredReview({ url, token }, item, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(`${url.replace(/\/$/, '')}/rakazo/reviews/delivered`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reviewKey: item.reviewKey, updatedAt: item.updatedAt }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Apollo answered ${response.status} acknowledging ${item.reviewKey}`);
}

export function createReviewsBridge({ fetchPending, deliver, ack, log }) {
  let running = null;
  async function sync() {
    let items;
    try {
      items = await fetchPending();
    } catch (error) {
      log(`Couldn't fetch pending reviews: ${error.message}`);
      return;
    }
    for (const item of items) {
      try {
        await deliver(item);
        await ack(item);
        log(`Sent ${item.storeName} review ${item.reviewKey} to Rakazo`);
      } catch (error) {
        log(`Couldn't send ${item.reviewKey}: ${error.message}. Retrying next poll.`);
      }
    }
  }
  return {
    poll() {
      running ??= sync().finally(() => (running = null));
      return running;
    },
  };
}

function settings() {
  const all = {
    APOLLO_CLOUD_URL: process.env.APOLLO_CLOUD_URL,
    RAKAZO_REVIEWS_TOKEN: process.env.RAKAZO_REVIEWS_TOKEN,
    RAKAZO_WEBHOOK_URL: process.env.RAKAZO_WEBHOOK_URL,
    RAKAZO_WEBHOOK_SECRET: process.env.RAKAZO_WEBHOOK_SECRET,
  };
  const missing = Object.keys(all).filter((name) => !all[name]);
  if (missing.length) throw new Error(`Set ${missing.join(', ')} in the environment or ${ENV_FILE}`);
  return all;
}

function install() {
  const dir = path.dirname(SCRIPT);
  const git = (arg) => path.resolve(dir, spawnSync('git', ['rev-parse', arg], { cwd: dir, encoding: 'utf8' }).stdout.trim());
  if (git('--git-dir') !== git('--git-common-dir')) {
    throw new Error('Run --install from the main checkout, not a worktree');
  }
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const log = path.join(os.homedir(), 'Library', 'Logs', 'rakazo-reviews-bridge.log');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${SCRIPT}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`,
  );
  const domain = `gui/${os.userInfo().uid}`;
  spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`]);
  const result = spawnSync('launchctl', ['bootstrap', domain, plist], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('launchctl bootstrap failed');
  console.log(`Installed ${plist}, logging to ${log}`);
}

function main() {
  if (process.argv[2] === '--install') return install();
  if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const config = settings();
  const apollo = { url: config.APOLLO_CLOUD_URL, token: config.RAKAZO_REVIEWS_TOKEN };
  const rakazo = { url: config.RAKAZO_WEBHOOK_URL, secret: config.RAKAZO_WEBHOOK_SECRET };
  const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
  const bridge = createReviewsBridge({
    fetchPending: () => fetchPendingReviews(apollo),
    deliver: (item) => postReviewToRakazo(rakazo, item),
    ack: (item) => ackDeliveredReview(apollo, item),
    log,
  });
  void bridge.poll();
  setInterval(() => void bridge.poll(), POLL_MS);
  log('Polling Apollo cloud for store reviews');
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
