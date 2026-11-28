import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { SweepCoordinator, runSweep, parseCSV, normalizeText, findMatchingRule, isWithin7Days, buildDmPayload, isRateLimitError } from '../worker.js';

const now = () => Math.floor(Date.now() / 1000);
const stamp = () => new Date().toISOString();
const freshState = () => ({ processed: [], usersByMedia: {}, mediaLastSeen: {}, sentTs: [], cooldownUntil: 0, pendingDm: null });
class Storage {
  constructor(state) { this.raw = state === undefined ? undefined : structuredClone(state); this.writes = []; this.fail = false; this.other = new Map(); }
  get data() {
    if (!this.raw || !this.raw.memberKeys) return this.raw;
    const state = structuredClone(this.raw);
    state.usersByMedia = {};
    for (const [media, keys] of Object.entries(state.memberKeys)) state.usersByMedia[media] = keys.flatMap(key => this.other.get(key) || []);
    delete state.memberKeys;
    return state;
  }
  set data(value) { this.raw = value; }
  async get(key) { return structuredClone(key === "state" ? this.raw : this.other.get(key)); }
  async put(key, value) {
    if (this.fail) throw Error('storage unavailable');
    if (key === "state") this.raw = structuredClone(value);
    else this.other.set(key, structuredClone(value));
    this.writes.push(structuredClone(value));
  }
  async transaction(fn) {
    const draft = new Storage(this.raw);
    draft.other = structuredClone(this.other);
    draft.fail = this.fail;
    draft.delete = async (key) => { if (draft.fail) throw Error('storage unavailable'); draft.other.delete(key); };
    await fn(draft);
    this.raw = draft.raw;
    this.other = draft.other;
    this.writes.push(...draft.writes);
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
    if (url.includes('/messages') || url.includes('/replies')) return json({ id: 'success', message_id: 'success' });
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
    assert.equal((await runSweep(f.env)).sentThisRun, 0);
    f.store.raw.rejected.c1.nextAt = 0;
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
  });
});
test('never sends when durable intent cannot be saved', async () => {
  const f = fixture({ handle(url, opts, store) { if (url.includes('/comments?')) store.fail = true; } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /storage unavailable/));
  assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, 0);
});
test('intent survives failure to checkpoint successful DM', async () => {
  const f = fixture({ handle(url, opts, store) { if (url.includes('/messages')) { store.fail = true; return json({ id: 'sent', message_id: 'sent' }); } } });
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
      if (page === 1) return json({ data: [], paging: { next: 'https://graph.instagram.com/v26.0/m1/comments?after=abc&access_token=secret' } });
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
  await withFetch(f.fetcher, async () => { const result = await runSweep(f.env); assert.match(result.reason, /code 190/); assert.ok(!result.reason.includes('secret')); });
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

test('recent comments on an old reel remain eligible', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/media?')) return json({ data: [{ id: 'm1', timestamp: '2020-01-01T00:00:00Z', media_product_type: 'REELS' }] });
  }});
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 1));
});
test('long URL message keeps complete text, including template content', async () => {
  const { readFile } = await import('node:fs/promises');
  const sample = parseCSV(await readFile(new URL('../ig_rules_template.csv', import.meta.url), 'utf8'))[1][1];
  assert.equal(buildDmPayload('c1', sample).message.text, sample);
  const multi = 'Title\nhttps://example.com\nhttps://example.org';
  assert.equal(buildDmPayload('c1', multi).message.text, multi);
});
test('malformed DM success remains pending and does not send public reply', async () => {
  const f = fixture({ handle(url) { if (url.includes('/messages')) return new Response('not json', { status: 200 }); } });
  await withFetch(f.fetcher, async () => {
    const first = await runSweep(f.env);
    assert.equal(first.ok, false);
    assert.equal(first.sentThisRun, 0);
    assert.equal(f.store.data.pendingDm.cid, 'c1');
    assert.equal(f.calls.some(c => c.url.includes('/replies')), false);
    await runSweep(f.env);
    assert.equal(f.store.data.uncertain[0].cid, 'c1');
  });
});
test('2xx Meta error body is not accepted as a successful send', async () => {
  const f = fixture({ handle(url) { if (url.includes('/messages')) return json({ error: { message: 'failed' } }); } });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 0));
  assert.equal(f.store.data.pendingDm.cid, 'c1');
});
test('authorization errors stop account until explicit resume', async () => {
  let denied = true;
  const f = fixture({ handle(url) {
    if (url.includes('/messages') && denied) return json({ error: { code: 190, message: 'expired' } }, 401);
  }});
  const coordinator = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const result = await (await coordinator.fetch(new Request('https://internal/run'))).json();
    assert.equal(result.ok, false);
    assert.match(f.store.data.halted.reason, /code 190/);
    const count = f.calls.length;
    assert.equal((await runSweep(f.env)).paused, true);
    assert.equal(f.calls.length, count);
    denied = false;
    assert.equal((await coordinator.fetch(new Request('https://internal/resume', { method: 'POST' }))).status, 200);
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
  });
});
test('blocked 4xx comments back off and stop after three attempts', async () => {
  const f = fixture({ handle(url) { if (url.includes('/messages')) return json({ error: { code: 100 } }, 400); } });
  await withFetch(f.fetcher, async () => {
    for (let i = 0; i < 3; i++) {
      await runSweep(f.env);
      if (i < 2) f.store.raw.rejected.c1.nextAt = 0;
    }
    assert.equal(f.store.data.rejected.c1.blocked, true);
    const n = f.calls.filter(c => c.url.includes('/messages')).length;
    await runSweep(f.env);
    assert.equal(f.calls.filter(c => c.url.includes('/messages')).length, n);
  });
});
test('uncertain send can be acknowledged or explicitly released for retry', async () => {
  let fail = true;
  const f = fixture({ handle(url) { if (url.includes('/messages') && fail) { fail = false; throw Error('connection lost'); } } });
  const c = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    await runSweep(f.env);
    await runSweep(f.env);
    assert.equal(f.store.data.uncertain[0].cid, 'c1');
    const req = new Request('https://internal/review', { method: 'POST', body: JSON.stringify({ commentId: 'c1', action: 'retry' }) });
    assert.equal((await c.fetch(req)).status, 200);
    assert.deepEqual(f.store.data.uncertain, []);
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
  });
});
test('status retains last failure and works when Sheet fails', async () => {
  const f = fixture({ handle(url) { if (url.includes('sheet.test')) return new Response('down', { status: 503 }); } });
  await f.store.put('lastFailure', { ok: false, error: 'previous failure' });
  const c = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const response = await c.fetch(new Request('https://internal/status'));
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.sheet.ok, false);
    assert.match(status.sheet.error, /503/);
    assert.equal(status.lastFailure.error, 'previous failure');
  });
});
test('invalid active value fails closed with row number', async () => {
  const f = fixture({ handle(url) { if (url.includes('sheet.test')) return new Response('keywords,dm_message,active,media_id\nguide,hi,N0,'); } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /active value on CSV row 2/));
  assert.equal(f.calls.some(c => c.url.includes('/messages')), false);
});
test('missing identity and partial reply pages do not send', async () => {
  const f = fixture({ comments: [
    { id: 'c1', text: 'guide', timestamp: stamp() },
    { ...comment('c2', 'bob'), replies: { data: [], paging: { next: 'more' } } },
  ] });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 0));
  assert.equal(f.calls.some(c => c.url.includes('/messages')), false);
});
test('rotates across reels when send limit stops a sweep early', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/media?')) return json({ data: [
      { id: 'm1', media_product_type: 'REELS' }, { id: 'm2', media_product_type: 'REELS' },
    ] });
    if (url.includes('/m1/comments?')) return json({ data: [comment('c1', 'alice')] });
    if (url.includes('/m2/comments?')) return json({ data: [comment('c2', 'bob')] });
  }});
  f.env.MAX_SENDS_PER_RUN = '1';
  await withFetch(f.fetcher, async () => {
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
  });
  assert.deepEqual(f.store.data.processed, ['c1', 'c2']);
});
test('comment cursor advances only after a page was completely processed', async () => {
  const next = 'https://graph.instagram.com/v26.0/m1/comments?after=page2';
  const f = fixture({ handle(url) {
    if (url.includes('/comments?after=page2')) return json({ data: [comment('c3', 'carol')] });
    if (url.includes('/comments?')) return json({ data: [comment('c1', 'alice'), comment('c2', 'bob')], paging: { next } });
  }});
  f.env.MAX_SENDS_PER_RUN = '1'; f.env.MAX_COMMENT_PAGES_PER_REEL = '1';
  await withFetch(f.fetcher, async () => {
    await runSweep(f.env);
    assert.equal(f.store.data.commentCursors.m1, undefined);
    await runSweep(f.env);
    assert.equal(f.store.data.commentCursors.m1, next);
    await runSweep(f.env);
    assert.deepEqual(f.store.data.processed, ['c1', 'c2', 'c3']);
  });
});
test('media pagination reaches later media and wraps', async () => {
  const next = 'https://graph.instagram.com/v26.0/ig/media?after=second&access_token=unsafe';
  const f = fixture({ handle(url) {
    if (url.includes('/media?after=second')) return json({ data: [{ id: 'm2', media_product_type: 'REELS' }] });
    if (url.includes('/media?')) return json({ data: [{ id: 'm1', media_product_type: 'REELS' }], paging: { next } });
    if (url.includes('/m2/comments?')) return json({ data: [comment('c2', 'bob')] });
  }});
  await withFetch(f.fetcher, async () => {
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
    assert.equal((await runSweep(f.env)).sentThisRun, 1);
    assert.equal(f.store.data.mediaCursor, null);
  });
  assert.equal(f.calls.some(c => c.url.includes('access_token=unsafe')), false);
});
test('large legacy media users migrate to bounded chunks', async () => {
  const legacy = freshState();
  legacy.usersByMedia.m0 = Array.from({ length: 12000 }, (_, i) => `long-user-name-${i}`);
  const f = fixture({ kv: { async get() { return legacy; } }, comments: [] });
  f.store.data = undefined;
  await withFetch(f.fetcher, () => runSweep(f.env));
  assert.equal(f.store.data.usersByMedia.m0.length, 12000);
  assert.ok(f.store.raw.memberKeys.m0.length > 1);
  assert.equal(f.store.raw.usersByMedia, undefined);
  for (const key of f.store.raw.memberKeys.m0) assert.ok(Buffer.byteLength(JSON.stringify(f.store.other.get(key))) < 61000);
});
test('API version and login host can be configured', async () => {
  const f = fixture();
  f.env.META_API_VERSION = 'v25.0'; f.env.META_LOGIN = 'facebook';
  await withFetch(f.fetcher, () => runSweep(f.env));
  assert.ok(f.calls.some(c => c.url.startsWith('https://graph.facebook.com/v25.0/')));
});

test('storage transaction failure cannot partially replace chunked state', async () => {
  const state = freshState();
  state.usersByMedia.m0 = Array.from({ length: 6000 }, (_, i) => `user-${i}`);
  let includeComment = false;
  const f = fixture({ state, handle(url) { if (url.includes('/comments?')) return json({ data: includeComment ? [comment()] : [] }); } });
  await withFetch(f.fetcher, async () => {
    await runSweep(f.env);
    const before = structuredClone(f.store.data);
    const transaction = f.store.transaction.bind(f.store);
    f.store.transaction = fn => transaction(async txn => {
      let writes = 0;
      const put = txn.put.bind(txn);
      txn.put = async (...args) => { if (++writes === 2) throw Error('injected failure'); return put(...args); };
      return fn(txn);
    });
    includeComment = true;
    await assert.rejects(runSweep(f.env), /injected failure/);
    assert.deepEqual(f.store.data, before);
    assert.equal(f.calls.some(c => c.url.includes('/messages')), false);
  });
});
test('last failure survives a later successful run', async () => {
  let fail = true;
  const f = fixture({ handle(url) { if (url.includes('sheet.test') && fail) return new Response('down', { status: 503 }); } });
  const c = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    assert.equal((await c.fetch(new Request('https://internal/run'))).status, 500);
    fail = false;
    assert.equal((await c.fetch(new Request('https://internal/run'))).status, 200);
    const status = await (await c.fetch(new Request('https://internal/status'))).json();
    assert.equal(status.lastRun.ok, true);
    assert.match(status.lastFailure.error, /503/);
  });
});
test('malformed media response fails rather than reporting no reels', async () => {
  const f = fixture({ handle(url) { if (url.includes('/media?')) return json({}); } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /missing data/));
});
test('review acknowledgment keeps deduplication and clears uncertain record', async () => {
  let failed = false;
  const f = fixture({ handle(url) { if (url.includes('/messages') && !failed) { failed = true; throw Error('network'); } } });
  const c = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    await runSweep(f.env); await runSweep(f.env);
    const request = new Request('https://internal/review', { method: 'POST', body: JSON.stringify({ commentId: 'c1', action: 'acknowledge' }) });
    assert.equal((await c.fetch(request)).status, 200);
    assert.equal(f.store.data.uncertain.length, 0);
    assert.equal((await runSweep(f.env)).sentThisRun, 0);
  });
});
test('status reports invalid configuration without hiding stored diagnostics', async () => {
  const f = fixture(); f.env.MAX_DMS_PER_HOUR = '100';
  await f.store.put('lastFailure', { error: 'earlier' });
  const c = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const response = await c.fetch(new Request('https://internal/status'));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.configuration.ok, false);
    assert.equal(data.lastFailure.error, 'earlier');
  });
});

test('missing active value fails closed', async () => {
  const f = fixture({ handle(url) { if (url.includes('sheet.test')) return new Response('keywords,dm_message,active,media_id\nguide,hi,,'); } });
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /active value on CSV row 2/));
});
test('missing owner or account configuration prevents sending', async () => {
  const f = fixture();
  f.env.OWN_USERNAME = '';
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /Missing OWN_USERNAME/));
  f.env.OWN_USERNAME = 'owner'; f.env.IG_USER_ID = '';
  await withFetch(f.fetcher, async () => assert.rejects(runSweep(f.env), /Missing IG_USER_ID/));
  assert.equal(f.calls.length, 0);
});

test('old version cursors reset safely after an API version change', async () => {
  const state = freshState();
  state.mediaCursor = 'https://graph.instagram.com/v21.0/ig/media?after=old';
  state.mediaOffset = 2;
  state.commentCursors = { m1: 'https://graph.instagram.com/v21.0/m1/comments?after=old' };
  const f = fixture({ state });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 1));
  assert.ok(!f.calls.some(c => c.url.includes('/v21.0/')));
  assert.equal(f.store.data.mediaCursor, null);
});
test('media rate limits are reported as rateLimited', async () => {
  const f = fixture({ handle(url) { if (url.includes('/media?')) return json({ error: { code: 4 } }, 429); } });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).rateLimited, true));
});

test('deduplicates a renamed user using a stable Meta ID', async () => {
  const f = fixture({ comments: [
    { ...comment('c1', 'alice'), from: { id: 'user123' } },
    { ...comment('c2', 'renamed'), from: { id: 'user123' } },
  ] });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 1));
  assert.deepEqual(f.store.data.processed, ['c1', 'c2']);
  assert.deepEqual(f.store.data.usersByMedia.m1, ['alice', 'user123', 'renamed']);
});
test('existing username dedupe works when a stable ID appears later', async () => {
  const state = freshState(); state.usersByMedia.m1 = ['alice'];
  const f = fixture({ state, comments: [{ ...comment(), from: { id: 'user123' } }, { ...comment('c2', 'renamed'), from: { id: 'user123' } }] });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 0));
  assert.ok(f.store.data.usersByMedia.m1.includes('user123'));
  assert.deepEqual(f.store.data.processed, ['c1', 'c2']);
});

test('owner comments and replies are recognized by ID when username is absent', async () => {
  const f = fixture({ comments: [
    { ...comment('c1', ''), from: { id: 'ig' } },
    { ...comment('c2', 'alice'), replies: { data: [{ from: { id: 'ig' } }] } },
  ] });
  await withFetch(f.fetcher, async () => assert.equal((await runSweep(f.env)).sentThisRun, 0));
  assert.deepEqual(f.store.data.processed, ['c1', 'c2']);
  assert.equal(f.calls.some(call => call.url.includes('/messages')), false);
});

test('webhook verification, signature, account filtering, deduplication and alarm processing', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/m1?fields=')) return json({ id: 'm1', media_product_type: 'REELS' });
    if (url.includes('/c1?fields=')) return json(comment());
  } });
  f.store.setAlarm = async (when) => { f.store.alarmAt = when; };
  const object = new SweepCoordinator({ storage: f.store }, f.env);
  const env = { ...f.env, META_APP_SECRET: 'app-secret', WEBHOOK_VERIFY_TOKEN: 'verify', SWEEP_COORDINATOR: { idFromName: () => 'global', get: () => ({ fetch: (url, options) => object.fetch(new Request(url, options)) }) } };
  const verify = await worker.fetch(new Request('https://site/webhook?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=abc'), env);
  assert.equal(await verify.text(), 'abc');
  assert.equal((await worker.fetch(new Request('https://site/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc'), env)).status, 403);
  const payload = JSON.stringify({ object: 'instagram', entry: [
    { id: 'other', changes: [{ field: 'comments', value: { id: 'ignored', media: { id: 'm1' } } }] },
    { id: 'ig', changes: [{ field: 'comments', value: { id: 'c1', media: { id: 'm1', media_product_type: 'REELS' } } }, { field: 'comments', value: { id: 'c1', media: { id: 'm1' } } }] },
  ] });
  const { createHmac } = await import('node:crypto');
  const signature = 'sha256=' + createHmac('sha256', 'app-secret').update(payload).digest('hex');
  const post = (sig, body = payload) => worker.fetch(new Request('https://site/webhook', { method: 'POST', headers: { 'X-Hub-Signature-256': sig }, body }), env);
  assert.equal((await post('sha256=' + '0'.repeat(64))).status, 403);
  assert.equal((await post(signature, payload + ' ')).status, 403);
  await withFetch(f.fetcher, async () => {
    assert.equal((await post(signature)).status, 200);
    assert.equal((await post(signature)).status, 200);
    assert.equal((await f.store.get('webhookQueue')).length, 1);
    assert.ok(f.store.alarmAt);
    await object.alarm();
    assert.equal((await f.store.get('webhookQueue')).length, 0);
    assert.equal((await post(signature)).status, 200);
    assert.equal((await f.store.get('webhookQueue')).length, 0);
    assert.equal(f.calls.filter((call) => call.url.includes('/messages')).length, 1);
    assert.equal((await f.store.get('stats')).days[new Date().toISOString().slice(0, 10)].sent, 1);
  });
});

test('webhook keeps paused events and resumes processing without duplicate sends', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/m1?fields=')) return json({ id: 'm1', media_product_type: 'REELS' });
    if (url.includes('/c1?fields=')) return json(comment());
  } });
  f.store.setAlarm = async (when) => { f.store.alarmAt = when; };
  const object = new SweepCoordinator({ storage: f.store }, f.env);
  const request = (path, body) => object.fetch(new Request('https://coordinator/' + path, { method: 'POST', body: body && JSON.stringify(body) }));
  await withFetch(f.fetcher, async () => {
    await request('pause');
    await request('webhook-queue', [{ commentId: 'c1', mediaId: 'm1' }]);
    await object.alarm();
    assert.equal((await f.store.get('webhookQueue')).length, 1);
    assert.equal(f.calls.filter((call) => call.url.includes('/messages')).length, 0);
    assert.equal((await (await request('run')).json()).paused, true);
    assert.equal((await (await object.fetch(new Request('https://coordinator/run?dry=1'))).json()).sentThisRun, 1);
    await request('resume');
    // Resume should make the queued item immediately eligible, not wait 15 minutes.
    const queue = await f.store.get('webhookQueue');
    assert.ok(queue[0].nextAt <= Date.now() + 1000);
    await object.alarm();
    assert.equal((await f.store.get('webhookQueue')).length, 0);
    assert.equal(f.calls.filter((call) => call.url.includes('/messages')).length, 1);
  });
});

test('rule tester selects per-reel variants without sending or mutating delivery state', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('sheet.test')) return new Response('keywords,dm_message,active,media_id,dm_variants\nguide,first,YES,m1,second|||third\nguide,general,YES,,');
  } });
  const object = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    const req = (mediaId) => object.fetch(new Request('https://coordinator/test-rule', { method: 'POST', body: JSON.stringify({ text: 'send guide', mediaId }) }));
    const specific = await (await req('m1')).json();
    assert.deepEqual(specific.rule.variants, ['first', 'second', 'third']);
    assert.equal((await (await req('m2')).json()).rule.variants[0], 'general');
  });
  assert.deepEqual(f.store.data, freshState());
  assert.equal(f.calls.filter((call) => call.options.method === 'POST').length, 0);
});

test('dashboard endpoints require authentication and use correct methods', async () => {
  const env = { ADMIN_SECRET: 'secret' };
  for (const path of ['/pause', '/resume', '/test-rule', '/review', '/status']) {
    assert.equal((await worker.fetch(new Request('https://site' + path), env)).status, 401);
  }
  assert.equal((await worker.fetch(new Request('https://site/pause', { headers: { Authorization: 'Bearer secret' } }), env)).status, 405);
});

test('repeated identical issue is deduplicated for thirty minutes', async () => {
  const f = fixture();
  const object = new SweepCoordinator({ storage: f.store }, f.env);
  await object.issue('sheet', 'Sheet unavailable');
  await object.issue('sheet', 'Sheet unavailable');
  assert.equal((await f.store.get('issues')).length, 1);
});

test('ambiguous webhook send is reconciled without retrying the DM', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/m1?fields=')) return json({ id: 'm1', media_product_type: 'REELS' });
    if (url.includes('/c1?fields=')) return json(comment());
    if (url.includes('/messages')) throw Error('network lost after dispatch');
  } });
  f.store.setAlarm = async () => {};
  const object = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    await object.fetch(new Request('https://coordinator/webhook-queue', { method: 'POST', body: JSON.stringify([{ commentId: 'c1', mediaId: 'm1' }]) }));
    await object.alarm();
    assert.equal(f.store.data.pendingDm.cid, 'c1');
    const queue = await f.store.get('webhookQueue'); queue[0].nextAt = 0; await f.store.put('webhookQueue', queue);
    await object.alarm();
    assert.equal(f.store.data.uncertain[0].cid, 'c1');
    assert.equal(f.calls.filter(call => call.url.includes('/messages')).length, 1);
    assert.equal((await f.store.get('webhookQueue')).length, 0);
  });
});

test('webhook target identity mismatch fails closed and remains queued', async () => {
  const f = fixture({ handle(url) {
    if (url.includes('/m1?fields=')) return json({ id: 'different', media_product_type: 'REELS' });
  } });
  f.store.setAlarm = async () => {};
  const object = new SweepCoordinator({ storage: f.store }, f.env);
  await withFetch(f.fetcher, async () => {
    await object.fetch(new Request('https://coordinator/webhook-queue', { method: 'POST', body: JSON.stringify([{ commentId: 'c1', mediaId: 'm1' }]) }));
    await object.alarm();
    assert.equal((await f.store.get('webhookQueue'))[0].attempts, 1);
    assert.equal(f.calls.filter(call => call.url.includes('/messages')).length, 0);
  });
});
