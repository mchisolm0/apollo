import assert from 'node:assert/strict';
import test from 'node:test';

import { createReviewsBridge, postReviewToRakazo } from './rakazo-reviews-bridge.mjs';

const sampleReview = (reviewKey = 'play:com.sowinghope.count:r1', updatedAt = '2026-12-13T00:00:00.000Z') => ({
  kind: 'store_review',
  reviewKey,
  store: 'play',
  storeName: 'Google Play',
  app: 'Scryve',
  rating: 2,
  stars: '★★☆☆☆',
  text: 'Crashes on launch',
  updatedAt,
  maxReplyLength: 350,
  replyTool: 'reply_to_google_play_review',
});

test('delivers pending reviews once and acknowledges each delivered turn', async () => {
  const delivered = [];
  const acked = [];
  const logs = [];
  const bridge = createReviewsBridge({
    fetchPending: async () => [sampleReview()],
    deliver: async (item) => delivered.push(item.reviewKey),
    ack: async (item) => acked.push(`${item.reviewKey}:${item.updatedAt}`),
    log: (line) => logs.push(line),
  });

  await bridge.poll();

  assert.deepEqual(delivered, ['play:com.sowinghope.count:r1']);
  assert.deepEqual(acked, ['play:com.sowinghope.count:r1:2026-12-13T00:00:00.000Z']);
  assert.equal(logs.length, 1);
});

test('does not acknowledge when Rakazo ignores or fails delivery', async () => {
  const item = sampleReview();
  await assert.rejects(
    postReviewToRakazo(
      { url: 'http://rakazo.test/webhook', secret: 'sec' },
      item,
      async () => new Response(JSON.stringify({ ignored: true }), { status: 200 }),
    ),
    /no active webhook routine/,
  );
  await assert.rejects(
    postReviewToRakazo(
      { url: 'http://rakazo.test/webhook', secret: 'sec' },
      item,
      async () => new Response('<html>login</html>', { status: 200 }),
    ),
    /unexpected webhook response/,
  );
  await assert.rejects(
    postReviewToRakazo(
      { url: 'http://rakazo.test/webhook', secret: 'sec' },
      item,
      async () => new Response(JSON.stringify({ ok: false }), { status: 200 }),
    ),
    /unexpected webhook response/,
  );

  const acked = [];
  const bridge = createReviewsBridge({
    fetchPending: async () => [item],
    deliver: async () => {
      throw new Error('Rakazo unavailable');
    },
    ack: async (entry) => acked.push(entry.reviewKey),
    log: () => {},
  });
  await bridge.poll();
  assert.deepEqual(acked, []);
});

test('sends Idempotency-Key derived from reviewKey and updatedAt', async () => {
  let seenHeaders;
  const item = sampleReview('appstore:6798955244:abc', '2026-12-13T01:02:03.000Z');
  await postReviewToRakazo(
    { url: 'http://rakazo.test/webhook', secret: 'sec' },
    item,
    async (_url, init) => {
      seenHeaders = init.headers;
      return new Response(JSON.stringify({ ok: true, messageId: 'msg-1', runId: 'run-1', seq: 1 }), { status: 200 });
    },
  );
  assert.equal(seenHeaders.Authorization, 'Bearer sec');
  assert.equal(seenHeaders['Idempotency-Key'], 'store-review:appstore:6798955244:abc:2026-12-13T01:02:03.000Z');
});
