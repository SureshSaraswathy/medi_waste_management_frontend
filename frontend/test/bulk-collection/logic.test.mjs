// Unit tests for the Bulk Collection frontend logic (plain Node; this project has no frontend test framework).
//   node frontend/test/bulk-collection/run-logic-tests.mjs        (compiles the TypeScript to a scratch folder, then runs this file)
// Env: LOGIC_DIST = folder with the compiled utils/bulkCollectionLogic.js and services/bulkCollectionService.js
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const dist = process.env.LOGIC_DIST;
if (!dist) throw new Error('LOGIC_DIST is required');
const logic = await import(pathToFileURL(path.join(dist, 'utils/bulkCollectionLogic.js')).href);
const service = await import(pathToFileURL(path.join(dist, 'services/bulkCollectionService.js')).href);

let passed = 0;
const failures = [];
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${e.message.split('\n')[0]}`);
  }
};

// ------------------------------------------------------------------ weight text
test('checkWeightText accepts plain positive decimals with at most 2 places', () => {
  for (const [text, cents] of [['0.01', 1], ['1', 100], ['1.2', 120], ['1.25', 125], ['1.00', 100], ['99999999.99', 9999999999], [' 2.50 ', 250]]) {
    assert.deepEqual(logic.checkWeightText(text), { state: 'ok', text: text.trim(), cents });
  }
});
test('checkWeightText: empty is "empty", not an error', () => {
  for (const t of ['', '   ']) assert.equal(logic.checkWeightText(t).state, 'empty');
});
test('checkWeightText rejects zero, negative, more than 2 decimals and junk - and never rounds', () => {
  const cases = [
    ['0', /at least 0.01/], ['0.00', /at least 0.01/], ['0.0', /at least 0.01/],
    ['-1', /greater than zero/], ['-0.01', /greater than zero/],
    ['1.005', /at most 2 decimal/], ['0.001', /at most 2 decimal/], ['1.2345', /at most 2 decimal/],
    ['abc', /number such as/], ['1,25', /number such as/], ['1e2', /number such as/], ['.5', /number such as/], ['1.', /number such as/], ['+1', /number such as/], ['1 2', /number such as/],
    ['100000000', /99999999.99/],
  ];
  for (const [text, message] of cases) {
    const r = logic.checkWeightText(text);
    assert.equal(r.state, 'invalid', `${text} should be invalid`);
    assert.match(r.message, message, text);
  }
});

// ------------------------------------------------------------------ cents arithmetic (no floating point)
test('kgToCents / centsToKg round-trip exactly', () => {
  assert.equal(logic.kgToCents('0.34'), 34);
  assert.equal(logic.kgToCents('1'), 100);
  assert.equal(logic.kgToCents('12.5'), 1250);
  assert.equal(logic.kgToCents(1.2), 120);
  assert.equal(logic.kgToCents('1.005'), null);
  assert.equal(logic.kgToCents('x'), null);
  assert.equal(logic.kgToCents(null), null);
  for (const c of [1, 10, 99, 100, 101, 12345, 9999999999]) assert.equal(logic.kgToCents(logic.centsToKg(c)), c);
});
test('sumKg is exact where floating point is not (0.1 + 0.2, 40 x 0.01, the design examples)', () => {
  assert.equal(logic.sumKg(['0.10', '0.20']), '0.30');
  assert.equal(logic.sumKg(Array(40).fill('0.01')), '0.40');
  assert.equal(logic.sumKg(['0.34', '0.33', '0.33']), '1.00');
  assert.equal(logic.sumKg(['0.40', '0.40', '0.40']), '1.20');
  assert.equal(logic.sumKg(['0.72', '0.72', '0.72', '0.71', '0.71', '0.71', '0.71']), '5.00');
  assert.equal(logic.sumKg(['0.34', '0.33', '0.32']), '0.99'); // a mismatch is visible
  assert.equal(logic.sumKg(['0.34', 'oops']), null);
  assert.equal(logic.sumKg([]), '0.00');
});
test('formatKg shows 2 decimals for text and numbers, and a dash for nothing', () => {
  assert.equal(logic.formatKg('0.5'), '0.50');
  assert.equal(logic.formatKg(1.2), '1.20');
  assert.equal(logic.formatKg('1.00'), '1.00');
  assert.equal(logic.formatKg(null), '-');
  assert.equal(logic.formatKg(undefined), '-');
  assert.equal(logic.formatKg('abc'), '-');
});

// ------------------------------------------------------------------ reference
test('batchReference matches the backend derivation (BWC-yyyymmdd-first 6 id characters upper case)', () => {
  assert.equal(logic.batchReference('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11', '2026-12-09'), 'BWC-20261209-3F2B8C');
  assert.equal(logic.batchReference('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11', '2026-12-09T00:00:00.000Z'), 'BWC-20261209-3F2B8C');
});

// ------------------------------------------------------------------ scan input and queue
test('normalizeScan removes scanner terminators and stray spaces', () => {
  assert.equal(logic.normalizeScan(' 0000015000000\r\n'), '0000015000000');
  assert.equal(logic.normalizeScan('\t0000015000000\t'), '0000015000000');
  assert.equal(logic.normalizeScan('   '), '');
});
test('ScanQueue keeps scan order (first in, first out)', () => {
  const q = new logic.ScanQueue(40);
  for (const b of ['A0001', 'B0002', 'C0003']) assert.equal(q.enqueue(b, []), 'queued');
  const order = [];
  for (let b; (b = q.take()); q.done()) order.push(b);
  assert.deepEqual(order, ['A0001', 'B0002', 'C0003']);
});
test('ScanQueue validates one barcode at a time', () => {
  const q = new logic.ScanQueue(40);
  q.enqueue('A0001', []); q.enqueue('B0002', []);
  assert.equal(q.take(), 'A0001');
  assert.equal(q.take(), null, 'no second barcode while the first is in flight');
  q.done();
  assert.equal(q.take(), 'B0002');
});
test('ScanQueue ignores a repeated Enter for a barcode that is waiting or being checked, and refuses one already in the batch', () => {
  const q = new logic.ScanQueue(40);
  assert.equal(q.enqueue('A0001', []), 'queued');
  assert.equal(q.enqueue('A0001', []), 'duplicate-pending');
  q.take();
  assert.equal(q.enqueue('A0001', []), 'duplicate-pending', 'still in flight');
  q.done();
  assert.equal(q.enqueue('A0001', ['A0001']), 'duplicate-in-batch');
  assert.equal(q.enqueue('  \r\n', []), 'empty');
});
test('ScanQueue stops at 40: the 41st barcode is refused (accepted + waiting + in flight)', () => {
  const q = new logic.ScanQueue(40);
  const accepted = Array.from({ length: 39 }, (_, i) => `ACC${String(i).padStart(4, '0')}`);
  assert.equal(q.enqueue('NEW00001', accepted), 'queued'); // the 40th
  assert.equal(q.enqueue('NEW00002', accepted), 'limit-reached'); // would be the 41st
  const full = Array.from({ length: 40 }, (_, i) => `ACC${String(i).padStart(4, '0')}`);
  assert.equal(new logic.ScanQueue(40).enqueue('NEW00003', full), 'limit-reached');
});
test('ScanQueue.reset drops everything that was waiting', () => {
  const q = new logic.ScanQueue(40);
  q.enqueue('A0001', []); q.enqueue('B0002', []); q.take();
  q.reset();
  assert.equal(q.busy, false);
  assert.equal(q.take(), null);
  assert.equal(q.enqueue('A0001', []), 'queued');
});

// ------------------------------------------------------------------ messages
test('barcodeMessage uses the backend text, with a fallback by code', () => {
  assert.equal(logic.barcodeMessage({ code: 'WRONG_COLOUR', message: 'Batch is Yellow; this barcode is Red.' }), 'Batch is Yellow; this barcode is Red.');
  assert.match(logic.barcodeMessage({ code: 'ALREADY_COLLECTED' }), /already been collected/);
  assert.match(logic.barcodeMessage({ code: 'NOT_FOUND' }), /not found/);
  assert.equal(logic.barcodeMessage({}), 'This barcode cannot be added.');
});
test('describeBulkError: a lost connection or a timeout while SAVING says the outcome is unknown', () => {
  assert.match(logic.describeBulkError({ kind: 'network' }, 'save'), /may or may not have been saved/);
  assert.match(logic.describeBulkError({ kind: 'timeout' }, 'save'), /may or may not have been saved/);
  assert.doesNotMatch(logic.describeBulkError({ kind: 'network' }, 'validate'), /may or may not/);
  assert.match(logic.describeBulkError({ kind: 'timeout' }, 'validate'), /try again/);
});
test('describeBulkError: 400 / 404 / 409 / 503 carry the backend message; 401 and 403 are explained', () => {
  assert.equal(logic.describeBulkError({ kind: 'conflict', message: 'X: Already collected. Nothing was saved.' }, 'save'), 'X: Already collected. Nothing was saved.');
  assert.equal(logic.describeBulkError({ kind: 'validation', message: 'Weight can have at most 2 decimal places.' }, 'save'), 'Weight can have at most 2 decimal places.');
  assert.equal(logic.describeBulkError({ kind: 'notFound', message: 'Batch not found.' }, 'load'), 'Batch not found.');
  assert.match(logic.describeBulkError({ kind: 'unavailable', message: 'The barcode check took too long and was cancelled. Nothing was saved. Please try again.' }, 'save'), /Nothing was saved/);
  assert.match(logic.describeBulkError({ kind: 'unauthenticated' }, 'save'), /session has expired/);
  assert.match(logic.describeBulkError({ kind: 'forbidden', message: 'x' }, 'save'), /do not have permission/);
  assert.equal(logic.describeBulkError({ kind: 'forbidden', code: 'TENANT_MISMATCH', message: 'You can only collect waste for your own organisation.' }, 'save'), 'You can only collect waste for your own organisation.');
  assert.match(logic.describeBulkError({ kind: 'server', message: 'HTTP 500: Internal Server Error' }, 'save'), /Something went wrong/);
  assert.match(logic.describeBulkError(undefined, 'save'), /Something went wrong/);
});
test('shouldRecheckBarcodes covers the conflict codes that mean "a barcode changed"', () => {
  for (const c of ['BARCODE_NOT_ELIGIBLE', 'BARCODE_ALREADY_COLLECTED', 'BARCODE_INVALID', 'BARCODE_CONFLICT', 'DUPLICATE_BARCODE_IN_BATCH']) assert.equal(logic.shouldRecheckBarcodes(c), true, c);
  for (const c of ['BARCODE_IN_USE', 'BATCH_NOT_CANCELLABLE', null, undefined, '']) assert.equal(logic.shouldRecheckBarcodes(c), false, String(c));
});

// ------------------------------------------------------------------ service: how failed responses become errors
test('errorFromResponse keeps status, kind and the structured fields of the backend body', () => {
  const e = service.errorFromResponse(409, 'Conflict', { success: false, statusCode: 409, message: '0000015000001: Already collected. (2 barcodes need attention) Nothing was saved.', code: 'BARCODE_ALREADY_COLLECTED' });
  assert.ok(e instanceof service.BulkApiError);
  assert.equal(e.status, 409); assert.equal(e.kind, 'conflict'); assert.equal(e.code, 'BARCODE_ALREADY_COLLECTED');
  assert.match(e.message, /Nothing was saved/);
});
test('errorFromResponse: every status class is mapped', () => {
  const kind = (s) => service.errorFromResponse(s, '', { message: 'm' }).kind;
  assert.deepEqual([400, 401, 403, 404, 409, 503, 500, 502].map(kind), ['validation', 'unauthenticated', 'forbidden', 'notFound', 'conflict', 'unavailable', 'server', 'server']);
});
test('errorFromResponse: Nest validation messages (a list) are joined; a body without JSON falls back to the status', () => {
  assert.equal(service.errorFromResponse(400, 'Bad Request', { message: ['companyId must be a UUID', 'barcodes must be an array'] }).message, 'companyId must be a UUID, barcodes must be an array');
  assert.equal(service.errorFromResponse(502, 'Bad Gateway', null).message, 'HTTP 502: Bad Gateway');
});
test('errorFromResponse passes duplicates and retry hints through', () => {
  const e = service.errorFromResponse(400, 'Bad Request', { message: 'Already scanned in this batch: A0001.', code: 'DUPLICATE_BARCODE_IN_BATCH', duplicates: ['A0001'], retryAfterSeconds: 3 });
  assert.deepEqual(e.duplicates, ['A0001']);
  assert.equal(e.retryAfterSeconds, 3);
});

// ------------------------------------------------------------------ service transport (stubbed fetch and localStorage)
const atest = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${e.message.split('\n')[0]}`);
  }
};
globalThis.localStorage = { getItem: (k) => (k === 'mw-auth-user' ? JSON.stringify({ token: 'tok123' }) : null) };
const reply = (status, body, statusText = '') => ({ ok: status < 400, status, statusText, json: async () => { if (body === undefined) throw new Error('not json'); return body; } });
let lastRequest = null;
const stub = (impl) => { globalThis.fetch = async (url, init) => { lastRequest = { url, init }; return impl(url, init); }; };

await atest('validate: POSTs the DTO fields as JSON with the bearer token and returns the data', async () => {
  stub(() => reply(200, { success: true, data: { canSave: true, barcodes: [] }, message: '' }));
  const input = { companyId: 'c', hcfId: 'h', barcodes: ['A0001', 'B0002'], totalWeightKg: '1.00' };
  const out = await service.bulkCollectionService.validate(input);
  assert.deepEqual(out, { canSave: true, barcodes: [] });
  assert.ok(lastRequest.url.endsWith('/waste-collections/bulk/validate'));
  assert.equal(lastRequest.init.method, 'POST');
  assert.equal(lastRequest.init.headers.Authorization, 'Bearer tok123');
  assert.deepEqual(JSON.parse(lastRequest.init.body), input);
  assert.equal(typeof JSON.parse(lastRequest.init.body).totalWeightKg, 'string', 'the weight stays text');
});
await atest('create: POSTs to /waste-collections/bulk; getBatch and cancelBatch use the batch routes', async () => {
  stub(() => reply(201, { success: true, data: { batchId: 'b' } }));
  await service.bulkCollectionService.create({ companyId: 'c', hcfId: 'h', collectionDate: '2026-12-09', barcodes: ['A0001'], totalWeightKg: '1.20' });
  assert.ok(lastRequest.url.endsWith('/waste-collections/bulk') && lastRequest.init.method === 'POST');
  stub(() => reply(200, { success: true, data: { batchId: 'b' } }));
  await service.bulkCollectionService.getBatch('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11');
  assert.ok(lastRequest.url.endsWith('/waste-collections/bulk/3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11') && lastRequest.init.method === 'GET' && lastRequest.init.body === undefined);
  await service.bulkCollectionService.cancelBatch('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11');
  assert.ok(lastRequest.url.endsWith('/waste-collections/bulk/3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b4c11/cancel') && lastRequest.init.method === 'POST');
});
await atest('a 409 keeps its status, kind, code and message (the structured body is not lost)', async () => {
  stub(() => reply(409, { success: false, statusCode: 409, message: 'P1: Already collected. Nothing was saved.', code: 'BARCODE_ALREADY_COLLECTED' }, 'Conflict'));
  const e = await service.bulkCollectionService.create({ companyId: 'c', hcfId: 'h', collectionDate: '2026-12-09', barcodes: ['A0001'], totalWeightKg: '1.00' }).catch((x) => x);
  assert.ok(e instanceof service.BulkApiError);
  assert.deepEqual([e.status, e.kind, e.code], [409, 'conflict', 'BARCODE_ALREADY_COLLECTED']);
  assert.match(e.message, /Nothing was saved/);
});
await atest('401, 403, 404, 503 and a non-JSON 502 become the right kinds', async () => {
  const kind = async (status, body) => { stub(() => reply(status, body, 'X')); return (await service.bulkCollectionService.getBatch('b').catch((x) => x)).kind; };
  assert.equal(await kind(401, { message: 'Unauthorized' }), 'unauthenticated');
  assert.equal(await kind(403, { message: 'Forbidden' }), 'forbidden');
  assert.equal(await kind(404, { message: 'Batch not found.' }), 'notFound');
  assert.equal(await kind(503, { message: 'Nothing was saved.' }), 'unavailable');
  stub(() => reply(502, undefined, 'Bad Gateway'));
  const e = await service.bulkCollectionService.getBatch('b').catch((x) => x);
  assert.equal(e.kind, 'server');
  assert.equal(e.message, 'HTTP 502: Bad Gateway');
});
await atest('a network failure becomes kind "network" (nothing was received)', async () => {
  stub(() => { throw new TypeError('Failed to fetch'); });
  const e = await service.bulkCollectionService.validate({ companyId: 'c', hcfId: 'h', barcodes: ['A0001'] }).catch((x) => x);
  assert.ok(e instanceof service.BulkApiError);
  assert.equal(e.kind, 'network');
  assert.equal(e.status, null);
});
await atest('a request that gets no answer is abandoned after the timeout (kind "timeout")', async () => {
  service.BULK_TIMEOUT_MS.validate = 40;
  stub((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
  const started = Date.now();
  const e = await service.bulkCollectionService.validate({ companyId: 'c', hcfId: 'h', barcodes: ['A0001'] }).catch((x) => x);
  assert.equal(e.kind, 'timeout');
  assert.ok(Date.now() - started < 1500);
});

// ------------------------------------------------------------------ HCF details cache (one request per distinct HCF)
const { HcfDetailsCache } = await import(pathToFileURL(path.join(dist, 'utils/hcfDetailsCache.js')).href);
const { companyOptionLabel } = await import(pathToFileURL(path.join(dist, 'utils/companyLabel.js')).href);
const counting = (impl) => { const calls = []; const fetcher = (id) => { calls.push(id); return impl(id); }; return { fetcher, calls }; };
const tick = () => new Promise((r) => setTimeout(r, 5));

await atest('HcfDetailsCache: 300 lookups over 15 distinct HCFs make exactly 15 requests', async () => {
  const { fetcher, calls } = counting(async (id) => ({ id, name: `HCF ${id}` }));
  const cache = new HcfDetailsCache(fetcher);
  const ids = Array.from({ length: 300 }, (_, i) => `h${i % 15}`);
  const results = await Promise.all(ids.map((id) => cache.get(id)));
  assert.equal(calls.length, 15);
  assert.deepEqual(new Set(calls).size, 15);
  assert.ok(results.every((r, i) => r.id === ids[i]), 'every record gets the HCF it asked for');
});
await atest('HcfDetailsCache: a second page load reuses the loaded HCFs (0 new requests)', async () => {
  const { fetcher, calls } = counting(async (id) => ({ id }));
  const cache = new HcfDetailsCache(fetcher);
  await Promise.all(['a', 'b', 'c'].map((id) => cache.get(id)));
  await Promise.all(['a', 'b', 'c', 'a'].map((id) => cache.get(id)));
  assert.equal(calls.length, 3);
});
await atest('HcfDetailsCache: concurrent requests for one HCF share a single request in flight (StrictMode / repeated effects)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { fetcher, calls } = counting(async (id) => { await gate; return { id }; });
  const cache = new HcfDetailsCache(fetcher);
  const first = cache.get('a'); const second = cache.get('a'); const third = cache.get('a');
  assert.equal(calls.length, 1);
  release();
  const [x, y, z] = await Promise.all([first, second, third]);
  assert.ok(x === y && y === z, 'the same answer is shared');
});
await atest('HcfDetailsCache: a failed request is not remembered, does not affect other HCFs, and is retried on the next load', async () => {
  let failA = true;
  const { fetcher, calls } = counting(async (id) => { if (id === 'a' && failA) throw new Error('boom'); return { id }; });
  const cache = new HcfDetailsCache(fetcher);
  const outcomes = await Promise.allSettled([cache.get('a'), cache.get('b'), cache.get('a')]);
  assert.deepEqual(outcomes.map((o) => o.status), ['rejected', 'fulfilled', 'rejected']);
  assert.equal(calls.filter((c) => c === 'a').length, 1, 'the two concurrent asks for the failing HCF shared one request');
  failA = false;
  assert.deepEqual(await cache.get('a'), { id: 'a' });
  assert.equal(calls.filter((c) => c === 'a').length, 2, 'retried once on the next load');
  await cache.get('a');
  assert.equal(calls.filter((c) => c === 'a').length, 2, 'then remembered');
});
await atest('HcfDetailsCache: entries expire after the TTL', async () => {
  let now = 1000;
  const { fetcher, calls } = counting(async (id) => ({ id }));
  const cache = new HcfDetailsCache(fetcher, 60000, () => now);
  await cache.get('a');
  now += 59999; await cache.get('a');
  assert.equal(calls.length, 1);
  now += 2; await cache.get('a');
  assert.equal(calls.length, 2, 'expired entries are fetched again');
});
await atest('HcfDetailsCache.clear drops everything, and an answer that was in flight is returned but not stored', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { fetcher, calls } = counting(async (id) => { await gate; return { id }; });
  const cache = new HcfDetailsCache(fetcher);
  const pending = cache.get('a');
  cache.clear();
  release();
  assert.deepEqual(await pending, { id: 'a' });
  await tick();
  assert.equal(cache.size, 0, 'the pre-clear answer was not stored');
  await cache.get('a');
  assert.equal(calls.length, 2);
  cache.clear();
  assert.equal(cache.size, 0);
});

// ------------------------------------------------------------------ batch status wording and the date helper
const history = await import(pathToFileURL(path.join(dist, 'utils/bulkBatchHistory.js')).href);
test('batchStatusOf: Pending / Collected / Partly Collected from the records that remain', () => {
  assert.equal(history.batchStatusOf(['Pending', 'Pending']), 'Pending');
  assert.equal(history.batchStatusOf(['Collected', 'Collected']), 'Collected');
  assert.equal(history.batchStatusOf(['Collected', 'In Transit']), 'Collected');
  assert.equal(history.batchStatusOf(['Pending', 'Collected']), 'Partly Collected');
});
test('localDateText gives the local calendar day, shifted by whole days', () => {
  const d = new Date(2026, 11, 9, 23, 59);
  assert.equal(history.localDateText(d), '2026-12-09');
  assert.equal(history.localDateText(d, -6), '2026-12-03');
  assert.equal(history.localDateText(d, 1), '2026-12-10');
  assert.equal(history.localDateText(new Date(2026, 0, 1), -1), '2025-12-31');
});
test('history range: at most 92 inclusive days, same rule as the server', () => {
  assert.equal(history.MAX_HISTORY_DAYS, 92);
  assert.equal(history.historyRangeProblem('2026-01-01', '2026-04-02'), null); // exactly 92 days
  assert.match(history.historyRangeProblem('2026-01-01', '2026-04-03'), /at most 92 days/); // 93 days
  assert.equal(history.historyRangeProblem('2026-12-10', '2026-12-10'), null); // one day
  assert.equal(history.historyRangeProblem('2028-01-01', '2028-04-01'), null); // leap year: 92 days
  assert.match(history.historyRangeProblem('2028-01-01', '2028-04-02'), /at most 92 days/);
  assert.equal(history.historyRangeProblem('2027-01-01', '2027-04-02'), null); // non-leap: 92 days ends a day later
  assert.equal(history.historyRangeProblem('2026-12-01', '2027-03-02'), null); // across a year end, 92 days
  assert.match(history.historyRangeProblem('2026-12-01', '2027-03-03'), /at most 92 days/);
});
test('history range: reversed or incomplete dates are rejected, and inclusiveDays is DST-proof', () => {
  assert.match(history.historyRangeProblem('2026-12-10', '2026-12-01'), /From must not be after To/);
  assert.match(history.historyRangeProblem('', '2026-12-01'), /valid date range/);
  assert.match(history.historyRangeProblem('2026-12-01', ''), /valid date range/);
  assert.equal(history.inclusiveDays('2026-03-28', '2026-03-30'), 3);
  assert.equal(history.inclusiveDays('2026-10-24', '2026-10-26'), 3);
  assert.equal(history.inclusiveDays('2028-02-28', '2028-03-01'), 3);
  // the default 7-day window is always valid
  const d = new Date(2026, 2, 30);
  assert.equal(history.historyRangeProblem(history.localDateText(d, -6), history.localDateText(d)), null);
});
test('the old client-side grouping is gone (the server builds the history)', () => {
  assert.equal(history.groupBatches, undefined);
  assert.equal(history.filterBatches, undefined);
});

// ------------------------------------------------------------------ company label
test('companyOptionLabel shows the code next to the name so duplicate names can be told apart', () => {
  assert.equal(companyOptionLabel({ companyName: 'Test Company', companyCode: 'COMP001' }), 'Test Company (COMP001)');
  assert.equal(companyOptionLabel({ companyName: 'Test Company', companyCode: 'TEST001' }), 'Test Company (TEST001)');
  assert.notEqual(companyOptionLabel({ companyName: 'Test Company', companyCode: 'COMP001' }), companyOptionLabel({ companyName: 'Test Company', companyCode: 'TEST001' }));
  assert.equal(companyOptionLabel({ companyName: 'Acme' }), 'Acme');
  assert.equal(companyOptionLabel({ companyName: 'Acme', companyCode: '  ' }), 'Acme');
  assert.equal(companyOptionLabel({ companyName: 'Acme', companyCode: null }), 'Acme');
});

await atest('listBatches: GETs /waste-collections/bulk and sends only the parameters that are set (url-encoded)', async () => {
  stub(() => reply(200, { success: true, data: { items: [], total: 0, page: 1, limit: 25, totalPages: 1 } }));
  await service.bulkCollectionService.listBatches({ fromDate: '2026-12-01', toDate: '2026-12-31', companyId: undefined, hcfId: '', status: 'Partly Collected', search: '50% & co', page: 2, limit: 25 });
  const url = new URL(lastRequest.url);
  assert.ok(url.pathname.endsWith('/waste-collections/bulk'));
  assert.equal(lastRequest.init.method, 'GET');
  assert.equal(lastRequest.init.body, undefined);
  assert.deepEqual(Object.fromEntries(url.searchParams), { fromDate: '2026-12-01', toDate: '2026-12-31', status: 'Partly Collected', search: '50% & co', page: '2', limit: '25' });
  await service.bulkCollectionService.listBatches({});
  assert.ok(lastRequest.url.endsWith('/waste-collections/bulk'), 'no query string when nothing is set');
});

console.log(`\n==== bulk collection logic: ${passed} passed, ${failures.length} failed ====`);
process.exit(failures.length ? 1 : 0);
