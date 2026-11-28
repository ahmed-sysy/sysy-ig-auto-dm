import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';

const scriptPath = fileURLToPath(new URL('../worker.js', import.meta.url));
const mockScript = `export default { async fetch(request) {
  const url = new URL(request.url);
  if (url.hostname === 'sheet.test') {
    await new Promise(resolve => setTimeout(resolve, 150));
    return new Response('keywords,dm_message,active,media_id\\nguide,hello,YES,');
  }
  if (url.pathname.endsWith('/m1')) return Response.json({ id: 'm1', media_product_type: 'REELS' });
  if (url.pathname.endsWith('/c2')) return Response.json({ id: 'c2', username: 'bob', text: 'guide', timestamp: new Date().toISOString() });
  if (url.pathname.endsWith('/media')) return Response.json({ data: [{ id: 'm1', media_product_type: 'REELS', timestamp: '2020-01-01T00:00:00Z' }] });
  if (url.pathname.endsWith('/comments')) return Response.json({ data: [{ id: 'c1', username: 'alice', text: 'guide', timestamp: new Date().toISOString() }] });
  if (url.pathname.endsWith('/messages')) return Response.json({ message_id: 'sent' });
  if (url.pathname.endsWith('/replies')) return Response.json({ id: 'reply' });
  return new Response('unexpected', { status: 404 });
} }`;

test('workerd: migrates KV, serializes concurrent runs, and persists successful send', async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ unsafeTriggerHandlers: true, workers: [
    { name: 'app', modules: true, scriptPath, compatibilityDate: '2026-11-01',
      bindings: { META_APP_SECRET: 'app-secret', WEBHOOK_VERIFY_TOKEN: 'verify', ADMIN_SECRET: 'test-secret', IG_ACCESS_TOKEN: 'test-token', IG_USER_ID: 'ig', OWN_USERNAME: 'owner', SHEET_CSV_URL: 'https://sheet.test/rules' },
      durableObjects: { SWEEP_COORDINATOR: { className: 'SweepCoordinator', useSQLite: true } },
      kvNamespaces: ['STATE_KV'], outboundService: 'mock' },
    { name: 'mock', modules: true, script: mockScript, compatibilityDate: '2026-11-01' },
  ] }));
  try {
    const kv = await mf.getKVNamespace('STATE_KV', 'app');
    await kv.put('state', JSON.stringify({ processed: ['old'], usersByMedia: { m0: ['legacy'] }, sentTs: [], cooldownUntil: 0 }));
    const auth = { Authorization: 'Bearer test-secret' };
    assert.equal((await mf.dispatchFetch('https://worker/review', { method: 'POST' })).status, 401);
    const before = await (await mf.dispatchFetch('https://worker/status', { headers: auth })).json();
    assert.equal(before.totalProcessedComments, 1);
    const first = mf.dispatchFetch('https://worker/run', { method: 'POST', headers: auth });
    // Allow first request to enter its Sheet fetch; send a competing coordinator request.
    await new Promise(resolve => setTimeout(resolve, 40));
    const concurrent = await mf.dispatchFetch('https://worker/run', { method: 'POST', headers: auth });
    assert.equal(concurrent.status, 409);
    const cron = await mf.dispatchFetch('https://worker/cdn-cgi/local/scheduled');
    assert.equal(cron.status, 200);
    const result = await (await first).json();
    assert.equal(result.sentThisRun, 1, JSON.stringify(result));
    await mf.unsafeEvictDurableObject('app', 'SweepCoordinator', { name: 'global' });
    const after = await (await mf.dispatchFetch('https://worker/status', { headers: auth })).json();
    assert.equal(after.totalProcessedComments, 2);
    assert.equal(after.lastRun.sent, 1);
    const review = await mf.dispatchFetch('https://worker/review', { method: 'POST', headers: auth, body: JSON.stringify({ commentId: 'missing', action: 'acknowledge' }) });
    assert.equal(review.status, 404);
    const again = await (await mf.dispatchFetch('https://worker/run', { method: 'POST', headers: auth })).json();
    assert.equal(again.sentThisRun, 0);
    const payload = JSON.stringify({ object: 'instagram', entry: [{ id: 'ig', changes: [{ field: 'comments', value: { id: 'c2', media: { id: 'm1' } } }] }] });
    const signature = 'sha256=' + createHmac('sha256', 'app-secret').update(payload).digest('hex');
    const response = await mf.dispatchFetch('https://worker/webhook', { method: 'POST', headers: { 'X-Hub-Signature-256': signature }, body: payload });
    assert.equal(response.status, 200);
    // Workerd's real Durable Object alarm drains the persisted queue.
    await new Promise(resolve => setTimeout(resolve, 2500));
    const live = await (await mf.dispatchFetch('https://worker/status', { headers: auth })).json();
    assert.equal(live.webhookQueue, 0);
    assert.equal(live.totalProcessedComments, 3);
    assert.equal(live.lastRun.source, 'webhook');
    assert.equal(live.stats.days[new Date().toISOString().slice(0, 10)].sent, 2);
  } finally { await mf.dispose(); }
});
