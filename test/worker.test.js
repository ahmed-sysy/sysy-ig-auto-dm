import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { SweepCoordinator, runSweep, parseCSV, normalizeText, findMatchingRule, isWithin7Days, buildDmPayload, isRateLimitError } from '../worker.js';

const now = () => Math.floor(Date.now() / 1000);
const stamp = () => new Date().toISOString();
const freshState = () => ({ processed: [], usersByMedia: {}, mediaLastSeen: {}, sentTs: [], cooldownUntil: 0, pendingDm: null });
class Storage {
  constructor(state) { this.data = state === undefined ? undefined : structuredClone(state); this.writes = []; this.fail = false; this.other = new Map(); }
  async get(key) { return structuredClone(key === "state" ? this.data : this.other.get(key)); }
  async put(key, value) {
    if (this.fail) throw Error('storage unavailable');
    if (key === "state") this.data = structuredClone(value);
    else this.other.set(key, structuredClone(value));
    this.writes.push(structuredClone(value));
  }
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const comment = (id = 'c1', user = 'alice', text = 'guide') => ({ id, username: user, text, timestamp: stamp() });
function fixture({ state = freshState(), comments = [comment()], handle, kv } = {}) {
  const store = new Storage(state);
  const calls = [];
  const env = { STATE_STORE: store, IG_ACCESS_TOKEN: 'token', IG_USER_ID: 'ig', OWN_USERNAME: 'owner', SHEET_CSV_URL: 'https://sheet.test/rules', STATE_KV: kv };
  const fetcher = async (input, options = {}) => {
    const url = String(input);
    calls.push({ url, options });
    if (handle) {
      const custom = await handle(url, options, store, calls);
      if (custom !== undefined) return custom;
    }
    if (url.includes('sheet.test')) return new Response('keywords,dm_message,active,media_id\nguide,hello,YES,');
    if (url.includes('/media?')) return json({ data: [{ id: 'm1', timestamp: stamp(), media_product_type: 'REELS' }] });
    if (url.includes('/comments?')) return json({ data: comments });
    if (url.includes('/messages') || url.includes('/replies')) return json({ id: 'success' });
    throw Error(`unexpected fetch ${url}`);
  };
  return { store, env, calls, fetcher };
}
async function withFetch(fetcher, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

test('CSV parser handles quoted commas, escaped quotes, and multiline fields', () => {
  assert.deepEqual(parseCSV('a,b\r\n"x,y","say ""hi""\nnext"\r\n'), [['a','b'], ['x,y','say "hi"\nnext']]);
});
test('normalization and matching respect Arabic variants and media filters', () => {
  assert.equal(normalizeText(' أَهْلًا يَا فتاة '), 'اهلا يا فتاه');
  const rules = [{ keywords: ['دليل'], dmMessage: 'hi', mediaId: 'm1' }];
  assert.equal(findMatchingRule('أريد دليل', 'm1', rules), rules[0]);
  assert.equal(findMatchingRule('أريد دليل', 'm2', rules), null);
});
test('time window, payload and rate-limit helpers', () => {
  assert.equal(isWithin7Days(new Date(Date.now() - 7 * 86400e3).toISOString()), false);
  assert.equal(isWithin7Days(stamp()), true);
  assert.deepEqual(buildDmPayload('c1', 'hello'), { recipient: { comment_id: 'c1' }, message: { text: 'hello' } });
  assert.equal(buildDmPayload('c1', 'Read\nhttps://example.com.').message.attachment.payload.elements[0].buttons[0].url, 'https://example.com');
  assert.equal(isRateLimitError('HTTP 429'), true);
  assert.equal(isRateLimitError('HTTP 500'), false);
});
test('records intent before sending and checkpoints successful DM before public reply', async () => {
  const f = fixture({ handle(url, opts, store) {
    if (url.includes('/messages')) assert.equal(store.data.pendingDm.cid, 'c1');
    if (url.includes('/replies')) {
      assert.deepEqual(store.data.processed, ['c1']);
      assert.deepEqual(store.data.usersByMedia.m1, ['alice']);
      assert.equal(store.data.pendingDm, null);
      assert.equal(store.data.sentTs.length, 1);
    }
  }});
  await withFetch(f.fetcher, async () => {
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
    assert.equal((await runSweep(f.env)).sentThisRun, 0);
  });
  assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, 1);
});
test('public reply rate limit survives checkpoint and blocks next run', async () => {
  const f = fixture({ handle(url) { if (url.includes('/replies')) return json({ error: 'rate limit' }, 429); } });
  await withFetch(f.fetcher, async () => {
    assert.equal((await runSweep(f.env)).rateLimited, true);
    assert.ok(f.store.data.cooldownUntil > now());
    const calls = f.calls.length;
    assert.equal((await runSweep(f.env)).paused, true);
    assert.equal(f.calls.length, calls);
  });
});
test('ambiguous send outcome is recovered as processed, not resent', async () => {
  let fail = true;
  const f = fixture({ handle(url) { if (url.includes('/messages') && fail) { fail = false; throw Error('connection lost'); } } });
  await withFetch(f.fetcher, async () => {
    const first = await runSweep(f.env);
    assert.match(first.actions.at(-1).warn, /unknown/);
    assert.equal(f.store.data.pendingDm.cid, 'c1');
    assert.equal((await runSweep(f.env)).sentThisRun, 0);
  });
  assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, 1);
  assert.deepEqual(f.store.data.processed, ['c1']);
});
test('server errors are treated as ambiguous, not retried automatically', async () => {
  const f = fixture({ handle(url) { if (url.includes('/messages')) return json({ error: 'server error' }, 500); } });
  await withFetch(f.fetcher, async () => { await runSweep(f.env); await runSweep(f.env); });
  assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, 1);
});
test('definite DM rejection remains eligible for retry', async () => {
  let first = true;
  const f = fixture({ handle(url) { if (url.includes('/messages') && first) { first = false; return json({ error: 'invalid' }, 400); } } });
  await withFetch(f.fetcher, async () => {
    assert.equal((await runSweep(f.env)).sentThisRun, 0);
    assert.equal(f.store.data.pendingDm, null);
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
  });
});
test('never sends when durable intent cannot be saved', async () => {
  const f = fixture({ handle(url, opts, store) { if (url.includes('/comments?')) store.fail = true; } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /storage unavailable/));
  assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, 0);
});
test('intent survives failure to checkpoint successful DM', async () => {
  const f = fixture({ handle(url, opts, store) { if (url.includes('/messages')) { store.fail = true; return json({ id: 'sent' }); } } });
  await withFetch(f.fetcher, async () => {
    await assert.rejects(runSweep(f.env), /storage unavailable/);
    assert.equal(f.store.data.pendingDm.cid, 'c1');
    f.store.fail = false;
    assert.equal((await runSweep(f.env)).sentThisRun, 0);
  });
  assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, 1);
});
test('manual replies and duplicate users are persisted; unmatched comments stay eligible', async () => {
  const owner = { ...comment('c1'), replies: { data: [{ username: 'owner' }] } };
  const f = fixture({ comments: [owner, comment('c2'), comment('c3', 'bob', 'other')] });
  await withFetch(f.fetcher, async () => { assert.equal((await runSweep(f.env)).sentThisRun, 0); });
  assert.deepEqual(f.store.data.processed, ['c1', 'c2']);
  assert.deepEqual(f.store.data.usersByMedia.m1, ['alice']);
  assert.ok(!f.store.data.processed.includes('c3'));
});
test('dry run leaves existing state unchanged', async () => {
  const state = freshState();
  const f = fixture({ state });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env, true)).sentThisRun, 1));
  assert.deepEqual(f.store.data, state);
  assert.equal(f.calls.filter(c => c.options.method === 'POST').length, 0);
});
test('prunes old media and hourly timestamps but retains recently seen and legacy media', async () => {
  const state = freshState();
  state.usersByMedia = { stale: ['x'], m1: ['a'], legacy: ['b'] };
  state.mediaLastSeen = { stale: now() - 8 * 86400, m1: now() - 8 * 86400 };
  state.sentTs = [now() - 4000, now() - 20];
  const f = fixture({ state, comments: [] });
  await withFetch(f.fetcher, () => runSweep(f.env));
  assert.equal(f.store.data.usersByMedia.stale, undefined);
  assert.deepEqual(f.store.data.usersByMedia.m1, ['a']);
  assert.deepEqual(f.store.data.usersByMedia.legacy, ['b']);
  assert.equal(f.store.data.sentTs.length, 1);
});
test('one-time migration copies KV data into durable storage', async () => {
  let reads = 0;
  const legacy = { ...freshState(), processed: ['legacy'] };
  const f = fixture({ kv: { async get() { reads++; return legacy; } }, comments: [] });
  f.store.data = undefined;
  await withFetch(f.fetcher, async () => { await runSweep(f.env); await runSweep(f.env); });
  assert.equal(reads, 1);
  assert.deepEqual(f.store.data.processed, ['legacy']);
});
test('coordinator rejects concurrent requests and allows later requests', async () => {
  let release, entered;
  const wait = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  const f = fixture({ handle: async (url) => { if (url.includes('sheet.test')) { entered(); await wait; } } });
  const coordinator = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const first = coordinator.fetch(new Request('https://internal/run'));
    await ready;
    assert.equal((await coordinator.fetch(new Request('https://internal/run'))).status, 409);
    release();
    assert.equal((await first).status, 200);
    assert.equal((await coordinator.fetch(new Request('https://internal/run'))).status, 200);
  });
});
test('admin endpoints require a bearer header and POST for runs', async () => {
  let forwarded;
  const env = { ADMIN_SECRET: 's', SWEEP_COORDINATOR: { idFromName: () => 'global', get: () => ({ fetch: async (url) => { forwarded = url; return json({ ok: true }); } }) } };
  assert.equal((await worker.fetch(new Request('https://worker/run?secret=s'), env)).status, 400);
  assert.equal((await worker.fetch(new Request('https://worker/run'), env)).status, 401);
  assert.equal((await worker.fetch(new Request('https://worker/run', { headers: { Authorization: 'Bearer s' } }), env)).status, 405);
  assert.equal(forwarded, undefined);
  assert.equal((await worker.fetch(new Request('https://worker/run?dry=1&max=1', { method: 'POST', headers: { Authorization: 'Bearer s' } }), env)).status, 200);
  assert.equal(new URL(forwarded).searchParams.get('dry'), '1');
  assert.equal(new URL(forwarded).searchParams.has('secret'), false);
  assert.equal((await worker.fetch(new Request('https://worker/run?max=oops', { method: 'POST', headers: { Authorization: 'Bearer s' } }), env)).status, 400);
});

test('finally persists manual-reply dedupe if a later media fetch fails', async () => {
  const f = fixture({ comments: [{ ...comment(), replies: { data: [{ username: 'owner' }] } }], handle(url) {
    if (url.includes('/media?')) return json({ data: [{ id: 'm1', timestamp: stamp(), media_product_type: 'REELS' }, { id: 'm2', timestamp: stamp(), media_product_type: 'REELS' }] });
    if (url.includes('/m2/comments?')) throw Error('network failure');
  }});
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /network failure/));
  assert.deepEqual(f.store.data.processed, ['c1']);
  assert.deepEqual(f.store.data.usersByMedia.m1, ['alice']);
});
test('rate limit on DM preserves cooldown and retries only after it expires', async () => {
  const f = fixture({ handle(url) { if (url.includes('/messages')) return json({ error: '(#4) request limit reached' }, 400); } });
  await withFetch(f.fetcher, async () => {
    assert.equal((await runSweep(f.env)).rateLimited, true);
    assert.equal(f.store.data.pendingDm, null);
    assert.ok(f.store.data.cooldownUntil > now());
    assert.equal((await runSweep(f.env)).paused, true);
  });
});

test('keyword matches whole Unicode words and phrases, not substrings', () => {
  const r = [{ keywords: ['yt', 'دليل', 'free guide'], mediaId: '' }];
  assert.equal(findMatchingRule('city', 'm1', r), null);
  assert.equal(findMatchingRule('yt!', 'm1', r), r[0]);
  assert.equal(findMatchingRule('الدليل', 'm1', r), null);
  assert.equal(findMatchingRule('أريد دليل، شكرا', 'm1', r), r[0]);
  assert.equal(findMatchingRule('a free guide!', 'm1', r), r[0]);
  assert.equal(findMatchingRule('a free guidebook', 'm1', r), null);
});
test('missing, invalid, and future timestamps fail closed', async () => {
  assert.equal(isWithin7Days(''), false);
  assert.equal(isWithin7Days('not-a-date'), false);
  assert.equal(isWithin7Days(new Date(Date.now() + 86400e3).toISOString()), false);
  const f = fixture({ comments: [{ ...comment(), timestamp: null }] });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 0));
  assert.deepEqual(f.store.data.processed, []);
});
test('only recent REELS are scanned from recent media', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/media?')) return json({ data: [
      { id: 'photo', timestamp: stamp(), media_product_type: 'FEED' },
      { id: 'm1', timestamp: stamp(), media_product_type: 'REELS' },
      { id: 'unknown', timestamp: stamp() },
    ] });
  }});
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 1));
  assert.equal(f.calls.some(c => c.url.includes('/photo/comments')), false);
});
test('rejects malicious pagination and never sends token to foreign host', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/comments?')) return json({ data: [], paging: { next: 'https://evil.example/steal' } });
  }});
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /Unsafe Meta pagination/));
  assert.equal(f.calls.some(c => c.url.includes('evil.example')), false);
});
test('removes token from allowed paging URLs', async () => {
  let page = 0;
  const f = fixture({ handle(url) {
    if (url.includes('/comments?')) {
      page++;
      if (page === 1) return json({ data: [], paging: { next: 'https://graph.instagram.com/v21.0/m1/comments?after=abc&access_token=secret' } });
      assert.ok(!url.includes('access_token'));
      return json({ data: [] });
    }
  }});
  await withFetch(f.fetcher, () => runSweep(f.env));
  assert.equal(page, 2);
});
test('validates CSV headers and rejects malformed quoted data', async () => {
  assert.throws(() => parseCSV('a,"unterminated'), /unterminated/);
  const f = fixture({ handle(url) { if (url.includes('sheet.test')) return new Response('<html>not a sheet</html>'); } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /Invalid CSV headers/));
});
test('limits configuration and respects lowered send cap', async () => {
  const f = fixture({ comments: [comment('c1', 'alice'), comment('c2', 'bob')] });
  f.env.MAX_SENDS_PER_RUN = '1';
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 1));
  f.env.MAX_DMS_PER_HOUR = '61';
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /MAX_DMS_PER_HOUR/));
});
test('status reports whether token was checked and last run', async () => {
  const f = fixture({ handle(url) { if (url.endsWith('/ig?fields=id')) return json({ id: 'ig' }); } });
  const c = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const status = await (await c.fetch(new Request('https://internal/status'))).json();
    assert.equal(status.tokenCheck.state, 'not_checked');
    const checked = await (await c.fetch(new Request('https://internal/status?check=1'))).json();
    assert.equal(checked.tokenCheck.state, 'valid');
    await c.fetch(new Request('https://internal/run'));
    const after = await (await c.fetch(new Request('https://internal/status'))).json();
    assert.equal(after.lastRun.ok, true);
    assert.equal(after.lastRun.sent, 1);
  });
});
test('Meta API errors do not expose response body or token', async () => {
  const f = fixture({ handle(url) { if (url.includes('/media?')) return json({ error: { code: 190, message: 'secret token abc' } }, 400); } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), err => /code 190/.test(err.message) && !err.message.includes('secret')));
});

test('a generic 403 is not silently treated as a rate limit', () => {
  assert.equal(isRateLimitError('Meta API HTTP 403'), false);
  assert.equal(isRateLimitError('Meta API HTTP 403 (code 4)'), true);
});
test('status records a failed token probe without exposing response body', async () => {
  const f = fixture({ handle(url) {
    if (url.endsWith('/ig?fields=id')) return json({ error: { code: 190, message: 'sensitive-token' } }, 401);
  }});
  const coordinator = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const result = await (await coordinator.fetch(new Request('https://internal/status?check=1'))).json();
    assert.equal(result.tokenCheck.state, 'failed');
    assert.match(result.tokenCheck.error, /code 190/);
    assert.ok(!result.tokenCheck.error.includes('sensitive-token'));
  });
});
test('failed sweep is visible in lastRun', async () => {
  const f = fixture();
  delete f.env.IG_ACCESS_TOKEN;
  const coordinator = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    assert.equal((await coordinator.fetch(new Request('https://internal/run'))).status, 500);
    const status = await (await coordinator.fetch(new Request('https://internal/status'))).json();
    assert.equal(status.lastRun.ok, false);
    assert.match(status.lastRun.error, /Missing IG_ACCESS_TOKEN/);
  });
});
