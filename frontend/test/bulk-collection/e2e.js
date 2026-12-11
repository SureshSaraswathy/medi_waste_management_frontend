// Browser (headless Chrome) tests of the Bulk Collection screens.
//
// How it works: the production build of the frontend is served from a scratch folder, and every request the page makes to the
// API (port 3000) is answered INSIDE THIS PROCESS by the REAL backend code running on the isolated test database:
// the real WasteCollectionController, use cases, BarcodeReuseGuard, repository, Nest ValidationPipe and the real global
// CustomExceptionFilter (so error bodies look exactly like the real server's). Nothing is sent to the running backend on
// port 3000, no token is forged against it, and no real login is bypassed: only authentication is replaced, by this harness.
// Companies and HCFs are read (read-only) from the local master database.
//
// Safety: refuses to run unless the database name ends with "_gbtest" and the host is local. It never deletes a row. It INSERTS
// only identifiable test rows (barcode_labels.barcode_value LIKE 'P4L%', waste_collections.barcode LIKE 'P4L%').
//
// Env: FE_DIST=<vite build folder>  DIST=<compiled backend dist>  NODE_PATH=<backend>/node_modules
//      PG_HOST PG_PORT PG_USER PG_PASSWORD PG_DATABASE (transaction test DB)  PG_MASTER_DATABASE
//      SHOTS=<folder for screenshots>
const path = require('path');
const fs = require('fs');
require('reflect-metadata');
const puppeteer = require('puppeteer');
const { Client } = require('pg');
const { DataSource } = require('typeorm');
const { ValidationPipe, ServiceUnavailableException } = require('@nestjs/common');

const FE_DIST = process.env.FE_DIST, DIST = process.env.DIST, SHOTS = process.env.SHOTS;
const cfg = { host: process.env.PG_HOST || 'localhost', port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER, password: process.env.PG_PASSWORD, database: process.env.PG_DATABASE };
if (!FE_DIST || !DIST) throw new Error('FE_DIST and DIST are required');
if (!/_gbtest$/.test(cfg.database || '')) throw new Error('REFUSING: database name must end with _gbtest');
if (!/^(localhost|127\.0\.0\.1)$/.test(cfg.host)) throw new Error('REFUSING: host must be local');
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const load = (p) => require(path.join(DIST, p));
const { WasteCollectionEntity } = load('modules/waste-collection/infrastructure/transaction/waste-collection.entity.js');
const { BarcodeLabelEntity } = load('modules/barcode-label/infrastructure/transaction/barcode-label.entity.js');
const { WasteCollectionRepository } = load('modules/waste-collection/infrastructure/persistence/waste-collection.repository.js');
const { BarcodeReuseGuard } = load('modules/waste-collection/application/services/barcode-reuse.guard.js');
const uc = (n) => load(`modules/waste-collection/application/use-cases/${n}.use-case.js`);
const { WasteCollectionController } = load('modules/waste-collection/presentation/waste-collection.controller.js');
const { CustomExceptionFilter } = load('common/exceptions/custom-exception.filter.js');
const dto = load('modules/waste-collection/application/dto/bulk-waste-collection.dto.js');
const { CreateWasteCollectionDto } = load('modules/waste-collection/application/dto/create-waste-collection.dto.js');
const { ListBulkBatchesQueryDto } = load('modules/waste-collection/application/dto/bulk-batch-list.dto.js');
const { UpdateWasteCollectionDto } = load('modules/waste-collection/application/dto/update-waste-collection.dto.js');

const RUN = Date.now().toString(36).toUpperCase();
// every test day is a different, far-future date so the list shows only this run's rows
const day = new Date(Date.UTC(2031, 0, 1) + (Math.floor(Date.now() / 60000) % 3000) * 86400000);
const E2E_DATE = day.toISOString().slice(0, 10);
const OTHER_DATE = new Date(day.getTime() + 86400000).toISOString().slice(0, 10);
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const results = [];
const ok = (cond, name, detail = '') => { results.push({ ok: !!cond, name }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? '\n        ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = (id) => `[data-testid="${id}"]`;
const USER_ID = '00000000-0000-4000-8000-0000000000dd';

// ---------------------------------------------------------------------------------------------------------------- emulator state
const ST = { scope: undefined, batchListFor: null, batchListCalls: [], listFor: null, listDelays: {}, hcfFail: new Set(), synthHcfs: new Map(), calls: [], faults: [], perms: ['*'], isSuper: true, validateDelay: 0, bulkDelay: 0, inflight: 0, maxInflight: 0, consoleErrors: [], pageErrors: [], failedRequests: [] };
const faultFor = (method, p) => { const i = ST.faults.findIndex((f) => f.method === method && f.re.test(p) && f.times > 0); if (i < 0) return null; ST.faults[i].times -= 1; return ST.faults[i]; };

(async () => {
  const raw = new Client(cfg); await raw.connect();
  const master = new Client({ ...cfg, database: process.env.PG_MASTER_DATABASE || 'medi_waste_management_master' }); await master.connect();
  await master.query('SET default_transaction_read_only = on');
  const q = async (sql, params) => (await raw.query(sql, params)).rows;
  const mq = async (sql, params) => (await master.query(sql, params)).rows;

  // ---- companies / HCFs from the master (read only), in the shapes the frontend services expect
  const companies = (await mq(`SELECT company_id, company_code, company_name, status FROM companies WHERE is_deleted=false ORDER BY company_code`))
    .map((c) => ({ id: c.company_id, companyCode: c.company_code, companyName: c.company_name, status: c.status }));
  const hcfs = (await mq(`SELECT hcf_id, company_id, hcf_code, hcf_name, status FROM hcfs WHERE is_deleted=false ORDER BY hcf_code`))
    .map((h) => ({ id: h.hcf_id, companyId: h.company_id, hcfCode: h.hcf_code, hcfName: h.hcf_name, status: h.status, pincode: '600001', stateCode: 'TN', hcfTypeCode: 'H' }));
  const base = (await q(`SELECT company_id, hcf_id, hcf_code FROM barcode_labels WHERE is_deleted=false AND barcode_value NOT LIKE 'P%L%' LIMIT 1`))[0];
  const BASE_COMPANY = companies.find((c) => c.id === base.company_id);
  const BASE_HCF = hcfs.find((h) => h.id === base.hcf_id);
  const OTHER_HCF = hcfs.find((h) => h.companyId === base.company_id && h.id !== base.hcf_id);
  const OTHER_COMPANY = companies.find((c) => c.id !== base.company_id);
  if (!BASE_COMPANY || !BASE_HCF || !OTHER_HCF || !OTHER_COMPANY) throw new Error('test master data not found');
  console.log(`test data: company "${BASE_COMPANY.companyName}", HCF ${BASE_HCF.hcfCode}, other HCF ${OTHER_HCF.hcfCode}, other company ${OTHER_COMPANY.companyCode}; test date ${E2E_DATE}; run ${RUN}`);

  // ---- real backend objects over the test database
  const ds = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: cfg.database, entities: [WasteCollectionEntity, BarcodeLabelEntity], synchronize: false, migrationsRun: false, extra: { max: 20, application_name: 'bulk-ui-e2e' } });
  await ds.initialize();
  // the master database, READ ONLY: the batch history reads company / HCF names from it, exactly as the real application does
  const masterDs = new DataSource({ type: 'postgres', host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password, database: process.env.PG_MASTER_DATABASE || 'medi_waste_management_master', entities: [], synchronize: false, migrationsRun: false, extra: { max: 3, options: '-c default_transaction_read_only=on' } });
  await masterDs.initialize();
  const repo = new WasteCollectionRepository(ds.getRepository(WasteCollectionEntity));
  const guard = new BarcodeReuseGuard();
  const controller = new WasteCollectionController(
    new (uc('create-waste-collection').CreateWasteCollectionUseCase)(repo, { findAll: async () => [] }, guard, ds),
    new (uc('get-waste-collection').GetWasteCollectionUseCase)(repo),
    new (uc('get-all-waste-collections').GetAllWasteCollectionsUseCase)(repo),
    new (uc('update-waste-collection').UpdateWasteCollectionUseCase)(repo),
    new (uc('delete-waste-collection').DeleteWasteCollectionUseCase)(repo),
    null,
    new (uc('collect-waste').CollectWasteUseCase)(repo),
    new (uc('validate-bulk-collection').ValidateBulkCollectionUseCase)(guard, ds),
    new (uc('create-bulk-collection').CreateBulkCollectionUseCase)(repo, guard, ds),
    new (uc('get-bulk-collection').GetBulkCollectionUseCase)(ds),
    new (uc('cancel-bulk-collection').CancelBulkCollectionUseCase)(guard, ds),
    new (uc('list-bulk-batches').ListBulkBatchesUseCase)(ds, masterDs),
    { customerScope: () => ST.scope },
  );
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const filter = new CustomExceptionFilter();
  const req = { user: { userId: USER_ID } };

  // ---- test labels
  let n = 0;
  const newLabel = async (o = {}) => {
    const v = `P4L${RUN}${String(++n).padStart(4, '0')}`;
    await q(`INSERT INTO barcode_labels (barcode_label_id, hcf_code, hcf_id, company_id, sequence_number, barcode_value, barcode_type, color_block, status, is_deleted, created_on, modified_on)
             VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, 'Barcode', $5, $6, $7, now(), now())`,
      [base.hcf_code, o.hcfId || base.hcf_id, o.companyId || base.company_id, v, o.color || 'Yellow', o.status || 'Active', !!o.deleted]);
    return v;
  };
  const labels = async (count, o) => { const out = []; for (let i = 0; i < count; i++) out.push(await newLabel(o)); return out; };
  const rowsOf = (list) => q(`SELECT barcode, weight_kg::text w, status, is_deleted, notes FROM waste_collections WHERE barcode = ANY($1) ORDER BY barcode`, [list]);
  const statusOf = async (b) => (await q('SELECT status FROM barcode_labels WHERE barcode_value=$1', [b]))[0].status;

  // ---------------------------------------------------------------------------------------------------------- the API emulator
  const normalize = (v) => JSON.parse(JSON.stringify(v));
  const emulate = async (method, p, query, bodyText) => {
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    const send = (status, json) => ({ status, json });
    let m;
    if (p === '/entitlements/me') return send(200, { success: true, data: { mode: 'OFF', tenantMode: 'OFF', version: 'v1', isSuperAdmin: ST.isSuper, modules: [], submodules: [], features: [] } });
    if (p === '/auth/permissions') return send(200, { success: true, data: { userId: 'u1', permissions: ST.perms, isSuperAdmin: ST.isSuper } });
    if (/^\/dashboard/.test(p)) return send(200, { success: true, data: { kpis: [], widgets: [], charts: [], tables: [], layout: [], widgetCatalog: [], config: {}, items: [] }, message: '' });
    if (p.endsWith('/notifications/my')) return send(200, []);
    if (p.endsWith('/unread-count')) return send(200, { count: 0 });
    if (p === '/companies') return send(200, { success: true, data: companies });
    if (p === '/hcfs') return send(200, { success: true, data: hcfs.filter((h) => !query.companyId || h.companyId === query.companyId) });
    if ((m = /^\/hcfs\/([0-9a-f-]+)$/.exec(p)) && ST.synthHcfs.has(m[1])) { if (ST.hcfFail.has(m[1])) return send(500, { success: false, message: 'HCF service error' }); return send(200, { success: true, data: ST.synthHcfs.get(m[1]) }); }
    if ((m = /^\/hcfs\/([0-9a-f-]+)$/.exec(p))) { const h = hcfs.find((x) => x.id === m[1]); return h ? send(200, { success: true, data: h }) : send(404, { success: false, message: 'HCF not found' }); }
    if (p === '/barcode-labels') return send(200, { success: true, data: ST.labelList || [] });
    if ((m = /^\/waste-collections\/barcode\/(.+)$/.exec(p))) {
      const code = decodeURIComponent(m[1]);
      const r = (await q(`SELECT * FROM barcode_labels WHERE barcode_value=$1 AND is_deleted=false`, [code]))[0];
      if (!r) return send(404, { success: false, statusCode: 404, message: `Barcode ${code} not found. Please verify the barcode and try again.` });
      const h = hcfs.find((x) => x.id === r.hcf_id), c = companies.find((x) => x.id === r.company_id);
      return send(200, { success: true, data: { barcode: code, companyId: r.company_id, companyName: c ? c.companyName : '', hcfId: r.hcf_id, hcfCode: h ? h.hcfCode : '', hcfName: h ? h.hcfName : '', wasteColor: r.color_block, sequenceNumber: String(r.sequence_number) } });
    }
    // ---- the real controller from here on
    const call = async (fn, successStatus = 200) => {
      try { return send(successStatus, normalize(await fn())); } catch (e) {
        let out; const res = { status(c) { out = { status: c }; return this; }, json(b) { out.body = b; } };
        filter.catch(e, { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ url: '/api/v1' + p }) }) });
        return send(out.status, out.body);
      }
    };
    const validated = async (Dto, b) => pipe.transform(b, { type: 'body', metatype: Dto });
    if (method === 'GET' && p === '/waste-collections/bulk') {
      ST.batchListCalls.push(query);
      if (ST.batchListFor) { const out = await ST.batchListFor(query); return send(200, { success: true, data: out, message: '' }); }
      return call(async () => controller.bulkList(await pipe.transform(query, { type: 'query', metatype: ListBulkBatchesQueryDto }), req), 200);
    }
    if (method === 'POST' && p === '/waste-collections/bulk/validate') return call(async () => controller.bulkValidate(await validated(dto.BulkValidateRequestDto, body), req), 200);
    if (method === 'POST' && p === '/waste-collections/bulk') return call(async () => controller.bulkCreate(await validated(dto.BulkCreateRequestDto, body), req), 201);
    if ((m = /^\/waste-collections\/bulk\/([^/]+)\/cancel$/.exec(p)) && method === 'POST') return call(() => controller.bulkCancel(m[1], req), 200);
    if ((m = /^\/waste-collections\/bulk\/([^/]+)$/.exec(p)) && method === 'GET') return call(() => controller.bulkFind(m[1], req), 200);
    if (method === 'GET' && p === '/waste-collections' && ST.listFor) { const l = ST.listFor(query.date); if (l) { if (ST.listDelays[query.date]) await sleep(ST.listDelays[query.date]); return send(200, { success: true, data: l, message: '' }); } }
    if (method === 'GET' && p === '/waste-collections') return call(() => controller.findAll(query.companyId, query.hcfId, query.date, query.endDate, query.status, query.routeAssignmentId), 200);
    if (method === 'POST' && p === '/waste-collections') return call(async () => controller.create(await validated(CreateWasteCollectionDto, body), req), 201);
    if ((m = /^\/waste-collections\/([0-9a-f-]+)\/collect$/.exec(p)) && method === 'POST') return call(() => controller.collect(m[1], body, req), 201);
    if ((m = /^\/waste-collections\/([0-9a-f-]+)$/.exec(p))) {
      if (method === 'PUT') return call(async () => controller.update(m[1], await validated(UpdateWasteCollectionDto, body), req), 200);
      if (method === 'DELETE') { const r = await call(async () => { await controller.remove(m[1], req); return {}; }, 204); return r.status === 204 ? { status: 204, json: null } : r; }
      if (method === 'GET') return call(() => controller.findOne(m[1]), 200);
    }
    return send(200, { success: true, data: [], message: '' });
  };

  // ---------------------------------------------------------------------------------------------------------- the browser
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const FIXED = Date.parse(`${E2E_DATE}T09:00:00Z`);
  const setup = async (page, { mobile } = {}) => {
    if (mobile) await page.emulate({ viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' });
    else await page.setViewport({ width: 1440, height: 900 });
    await page.evaluateOnNewDocument((fixed) => {
      localStorage.setItem('mw-auth-user', JSON.stringify({ id: 'u1', name: 'Test User', email: 'user@test.com', roles: ['admin'], token: 'aaa.bbb.ccc' }));
      const RealDate = Date; // the page's "today" is the test day (time still flows), so the list only holds this run's rows
      const offset = fixed - RealDate.now();
      class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(RealDate.now() + offset); else super(...a); } static now() { return RealDate.now() + offset; } }
      window.Date = FakeDate;
    }, FIXED);
    await page.setRequestInterception(true);
    page.on('console', (msg) => { if (msg.type() === 'error') ST.consoleErrors.push(msg.text()); });
    page.on('pageerror', (e) => ST.pageErrors.push(String(e.message || e)));
    page.on('requestfailed', (r) => ST.failedRequests.push(`${r.method()} ${r.url()} ${r.failure() && r.failure().errorText}`));
    page.on('request', async (r) => {
      const u = new URL(r.url());
      if (u.port === '3000') {
        const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        if (r.method() === 'OPTIONS') return r.respond({ status: 204, headers: CORS, body: '' });
        const p = u.pathname.replace(/^\/api\/v1/, '');
        const query = Object.fromEntries(u.searchParams.entries());
        const entry = { method: r.method(), path: p, query, body: r.postData() ? JSON.parse(r.postData()) : undefined, t: Date.now(), auth: r.headers().authorization };
        ST.calls.push(entry);
        const f = faultFor(r.method(), p);
        if (f && f.action === 'drop') return r.abort('connectionfailed');
        if (f && f.action === 'status') return r.respond({ status: f.status, contentType: 'application/json', headers: CORS, body: JSON.stringify(f.body) });
        const isValidate = p === '/waste-collections/bulk/validate';
        if (isValidate) { ST.inflight++; ST.maxInflight = Math.max(ST.maxInflight, ST.inflight); }
        try {
          if (isValidate && ST.validateDelay) await sleep(ST.validateDelay);
          if (p === '/waste-collections/bulk' && r.method() === 'POST' && ST.bulkDelay) await sleep(ST.bulkDelay);
          const out = await emulate(r.method(), p, query, r.postData());
          entry.status = out.status; entry.resp = out.json && out.json.message; entry.respBody = out.json;
          return r.respond({ status: out.status, contentType: 'application/json', headers: CORS, body: out.json === null ? '' : JSON.stringify(out.json) });
        } catch (e) {
          return r.respond({ status: 500, contentType: 'application/json', headers: CORS, body: JSON.stringify({ success: false, message: 'harness error: ' + e.message }) });
        } finally { if (isValidate) ST.inflight--; }
      }
      if (u.port === '5199') return r.continue();
      if (u.hostname === 'app.local') {
        let f = path.join(FE_DIST, decodeURIComponent(u.pathname));
        if (u.pathname === '/' || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(FE_DIST, 'index.html');
        return r.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
      }
      r.respond({ status: 204, body: '' });
    });
  };

  const page = await browser.newPage();
  await setup(page);
  const waitFor = async (fn, ms = 10000, step = 60) => { const end = Date.now() + ms; for (;;) { try { const v = await fn(); if (v) return v; } catch { /* keep polling */ } if (Date.now() > end) return false; await sleep(step); } };
  const has = async (sel) => !!(await page.$(sel));
  const text = async (sel) => (await page.$(sel)) ? page.$eval(sel, (e) => e.innerText) : null;
  const texts = (sel) => page.$$eval(sel, (els) => els.map((e) => e.innerText.trim()));
  const calls = (re, from = 0) => ST.calls.slice(from).filter((c) => re.test(`${c.method} ${c.path}`));
  const mark = () => ST.calls.length;
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
  // Like the existing browser tests: boot on /dashboard (permissions load), then navigate inside the app.
  const spaGo = async (p, route) => {
    await p.goto('http://app.local/dashboard', { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(900);
    await p.evaluate((x) => { history.pushState({}, '', x); window.dispatchEvent(new PopStateEvent('popstate')); }, route);
    await sleep(900);
  };
  const gotoList = async (p = page) => {
    await spaGo(p, '/transaction/waste-collection');
    await waitFor(async () => (await p.$('.wc-table')) !== null, 20000);
    await sleep(500);
    if (process.env.DBG) { console.log('   DBG url', p.url(), '| text:', (await p.evaluate(() => document.body.innerText)).slice(0, 200).split(String.fromCharCode(10)).join(' / '), '| console errors:', JSON.stringify(ST.consoleErrors.slice(-5)), '| page errors:', JSON.stringify(ST.pageErrors.slice(-3))); }
  };
  const listRows = () => page.$$eval('.wc-table tbody tr', (rows) => rows.map((r) => ({ t: r.innerText.replace(/\s+/g, ' ').trim(), chip: r.querySelector('[data-testid=batch-chip]') ? r.querySelector('[data-testid=batch-chip]').innerText : null })));
  const idle = async (p = page) => { for (let i = 0; i < 80; i++) { const busy = (await p.$(T('bulk-checking'))) || /Calculating/.test((await p.evaluate(() => document.body.innerText)) || ''); if (!busy) { await sleep(180); const still = await p.$(T('bulk-checking')); if (!still) return true; } await sleep(100); } return false; };
  // The Bulk Collection screens are pages now: navigate inside the app (permissions stay loaded), like the existing tests do.
  const WC = '/transaction/waste-collection', BULK = WC + '/bulk';
  const navTo = async (p, route) => { await p.evaluate((r) => { history.pushState({}, '', r); window.dispatchEvent(new PopStateEvent('popstate')); }, route); await sleep(700); };
  const toWc = async (p = page) => { await navTo(p, WC); await waitFor(async () => (await p.$('.wc-table')) !== null && (await p.$(T('hist-table'))) === null, 15000); await sleep(900); };
  const toHistory = async (p = page) => { await navTo(p, BULK); await waitFor(() => p.$(T('hist-table')), 15000); await sleep(1000); };
  const openBulk = async (p = page) => { await navTo(p, BULK + '/new'); await p.waitForSelector(T('bulk-workflow'), { timeout: 15000 }); };
  const doneBack = async (p = page) => { await p.click(T('bulk-done')); await waitFor(() => p.$(T('hist-table')), 15000); await sleep(900); };
  const fmtDate = (d) => d.split('-').reverse().join('/');
  const histRows = (p = page) => p.$$eval(`${T('hist-table')} tbody tr[data-testid=hist-row]`, (rowsEls) => rowsEls.map((r) => { const c = [...r.querySelectorAll('td')].map((td) => td.innerText.trim()); return { date: c[0], ref: c[1], company: c[2], hcf: c[3], count: c[4], orig: c[5], cur: c[6], status: c[7], hasView: !!r.querySelector('[data-testid=hist-view]'), hasCancel: !!r.querySelector('[data-testid=hist-cancel]') }; }));
  const setNative = (sel, value, p = page) => p.$eval(sel, (e, v) => { const proto = e.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  const clickRowAction = (ref, testid, p = page) => p.evaluate((r, id) => { const row = [...document.querySelectorAll('[data-testid=hist-row]')].find((x) => x.querySelector('[data-testid=hist-ref]').innerText === r); const el = row && row.querySelector(`[data-testid="${id}"]`); if (el) el.click(); return !!el; }, ref, testid);
  const selectBatch = async (p = page, companyId = BASE_COMPANY.id, hcfId = BASE_HCF.id) => {
    await p.select(T('bulk-company'), companyId);
    await waitFor(async () => p.$eval(T('bulk-hcf'), (s, id) => [...s.options].some((o) => o.value === id), hcfId));
    await p.select(T('bulk-hcf'), hcfId);
    await waitFor(async () => p.$eval(T('bulk-scan-input'), (e) => !e.disabled));
  };
  const scan = async (p, barcode) => { await p.focus(T('bulk-scan-input')); await p.keyboard.type(barcode); await p.keyboard.press('Enter'); };
  const scanAndWait = async (p, barcode) => { await scan(p, barcode); await sleep(60); await idle(p); };
  const setTotal = async (p, value) => { await p.focus(T('bulk-total')); await p.keyboard.down('Control'); await p.keyboard.press('KeyA'); await p.keyboard.up('Control'); if (value === '') await p.keyboard.press('Backspace'); else await p.keyboard.type(value); await sleep(500); await idle(p); };
  const itemBarcodes = (p = page) => p.$$eval(`${T('bulk-items')} tbody tr td:nth-child(2)`, (els) => els.map((e) => e.innerText.trim()).filter((x) => /^P4L|^LEG|^ab/.test(x) || x.length > 3));
  const allocs = (p = page) => p.$$eval(T('bulk-alloc'), (els) => els.map((e) => e.innerText.trim()));
  const countText = (p = page) => text(T('bulk-count'));
  const rejectedTexts = (p = page) => p.$$eval(`${T('bulk-rejected')} li`, (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim())).catch(() => []);
  const enabled = (sel, p = page) => p.$eval(sel, (e) => !e.disabled);
  const saveAndConfirm = async (p = page) => { await p.click(T('bulk-save')); await p.waitForSelector(T('bulk-confirm')); await p.click(T('bulk-confirm-save')); };
  const closeModal = async (p = page) => { await p.click(T('bulk-cancel')); if (await waitFor(() => p.$(T('bulk-discard')), 800)) await p.click(T('bulk-discard-confirm')); await waitFor(() => p.$(T('hist-table')), 15000); };
  const pendingPage = async (labelsList, total, o = {}) => { // one full successful save through the screen
    await openBulk(); await selectBatch(); for (const b of labelsList) await scanAndWait(page, b); await setTotal(page, total);
    await saveAndConfirm(); await page.waitForSelector(T('bulk-success'), { timeout: 15000 });
    const ref = await text(T('bulk-result-reference')); await doneBack(); return ref;
  };

  // =============================================================================================================== S0 entry point
  console.log('\n[S0] navigation: Transaction submenu, the two pages, permissions');
  await spaGo(page, '/transaction'); await sleep(1200);
  const hubHrefs = await page.$$eval('a.master-card', (as) => as.map((a) => [a.getAttribute('href'), a.innerText.split('\n').filter(Boolean).find((t) => t.length > 3 && !/Favorite/i.test(t))]));
  ok(hubHrefs.some(([h]) => h === WC) && hubHrefs.some(([h]) => h === BULK), 'the Transaction hub offers both "Waste Collection" and "Bulk Collection" cards', JSON.stringify(hubHrefs.slice(0, 6)));
  await shot(page, '00-transaction-hub');
  await page.$eval(`a.master-card[href="${BULK}"]`, (a) => a.click());
  ok(await waitFor(() => page.$(T('hist-table')), 15000), 'the Bulk Collection card opens the dedicated Bulk Collection page');
  await sleep(800);
  const activeOf = () => page.$$eval('[data-testid^=tx-subnav-]', (els) => els.map((e) => [e.innerText.trim(), e.getAttribute('aria-current') === 'page', e.classList.contains('tx-subnav-link--active')]));
  ok(JSON.stringify(await activeOf()) === JSON.stringify([['Waste Collection', false, false], ['Bulk Collection', true, true]]), 'on the Bulk Collection page "Bulk Collection" is the highlighted submenu item', JSON.stringify(await activeOf()));
  ok(await page.$$eval('.nav-link--active .nav-label', (els) => els.map((e) => e.innerText)).then((t) => t.join() === 'Transaction'), 'the sidebar keeps "Transaction" highlighted');
  ok(/Bulk Collection/.test(await page.$eval('.dashboard-main', (e) => e.innerText)) && (await page.$$eval('.breadcrumb, nav[aria-label*=readcrumb] *', (e) => e.length)) >= 0, 'the page title is "Bulk Collection"');
  await page.$eval(T('tx-subnav-waste-collection'), (a) => a.click());
  ok(await waitFor(async () => (await page.$('.wc-table')) !== null && (await page.$(T('hist-table'))) === null, 15000), 'the Waste Collection tab opens the existing single-collection page');
  await sleep(800);
  ok(JSON.stringify(await activeOf()) === JSON.stringify([['Waste Collection', true, true], ['Bulk Collection', false, false]]), 'on the Waste Collection page "Waste Collection" is the highlighted submenu item', JSON.stringify(await activeOf()));
  ok(!(await has(T('bulk-open'))) && !(await has('.wc-btn--bulk')) && !(await has(T('bulk-workflow'))), 'the Waste Collection page no longer has a Bulk Collection button or modal');
  ok((await has('.wc-barcode-input')) && (await has('.wc-btn--scan-inline')) && (await has('.wc-search-input')) && (await has('.wc-table')), 'the single scan row, search and table are unchanged');
  await shot(page, '01-waste-collection-page');

  // RBAC
  ST.perms = ['MENU_TRANSACTION_VIEW', 'WASTE_COLLECTION_VIEW']; ST.isSuper = false;
  await spaGo(page, '/transaction'); await sleep(1000);
  ok((await has(`a.master-card[href="${BULK}"]`)) && (await has(`a.master-card[href="${WC}"]`)), 'a user with WASTE_COLLECTION_VIEW sees both the Waste Collection and the Bulk Collection cards');
  await toHistory();
  ok(!(await has(T('bulk-create'))) && (await has(T('hist-table'))), 'without WASTE_COLLECTION_CREATE the history opens but has no "Create Bulk Collection" button');
  await navTo(page, BULK + '/new'); await sleep(1000);
  ok(/not-authorized/.test(page.url()), 'without WASTE_COLLECTION_CREATE the create page is not reachable (Not Authorized)', page.url());
  ST.perms = ['ROUTE_ASSIGNMENT_VIEW', 'MENU_TRANSACTION_VIEW']; ST.isSuper = false;
  await spaGo(page, '/transaction'); await sleep(1000);
  ok((await has('a.master-card[href="/transaction/route-assignment"]')) && !(await has(`a.master-card[href="${BULK}"]`)) && !(await has(`a.master-card[href="${WC}"]`)), 'a user without any Waste Collection permission sees neither card (other cards still show)');
  await navTo(page, BULK); await sleep(1000);
  ok(/not-authorized/.test(page.url()) && !(await has(T('tx-subnav'))), 'and cannot open the Bulk Collection page directly');
  ST.perms = ['*']; ST.isSuper = true;
  await gotoList();

  // =============================================================================================================== S1 basic workflow
  console.log('\n[S1] basic workflow: details, scan one then several, total, preview, save');
  const b1 = await labels(3);
  let m0 = mark();
  await openBulk();
  ok((await page.$eval(T('bulk-date'), (e) => e.value)) === E2E_DATE, 'the collection date defaults to today\'s date');
  ok(!(await enabled(T('bulk-scan-input'))), 'the scan field is disabled until company, HCF and date are chosen');
  ok(!(await enabled(T('bulk-total'))), 'the total weight field is disabled until a valid barcode is scanned');
  ok(!(await enabled(T('bulk-save'))), 'Save Bulk Collection is disabled at the start');
  const companyOpts = await page.$$eval(`${T('bulk-company')} option`, (os) => os.map((o) => o.innerText.trim()));
  ok(companyOpts.includes(`${BASE_COMPANY.companyName} (${BASE_COMPANY.companyCode})`) && companyOpts.every((t, i) => i === 0 || /\([A-Z0-9]+\)$/.test(t)), 'the Bulk Collection company dropdown shows "Name (CODE)" for every company', JSON.stringify(companyOpts));
  const dupNames = companies.filter((c) => companies.filter((d) => d.companyName === c.companyName).length > 1);
  ok(dupNames.length < 2 || new Set(dupNames.map((c) => companyOpts.find((t) => t.includes(`(${c.companyCode})`)))).size === dupNames.length, 'companies that share a name are distinguishable by their code in the dropdown', dupNames.map((c) => c.companyCode).join(','));
  await page.select(T('bulk-company'), BASE_COMPANY.id);
  await waitFor(async () => page.$eval(T('bulk-hcf'), (s) => s.options.length > 1));
  const hcfOptions = await page.$$eval(`${T('bulk-hcf')} option`, (os) => os.map((o) => o.innerText));
  ok(hcfOptions.length > 2 && hcfOptions.every((t) => !/^\d/.test(t)) && calls(/GET \/hcfs$/, m0).length === 1, 'HCFs are filtered by the selected company (one request)', JSON.stringify(hcfOptions));
  await page.select(T('bulk-hcf'), BASE_HCF.id);
  ok(await waitFor(() => enabled(T('bulk-scan-input'))), 'the scan field is enabled once company, HCF and date are set');
  ok((await countText()) === 'Scanned: 0 / 40', 'the running count starts at "Scanned: 0 / 40"');
  m0 = mark();
  await scanAndWait(page, b1[0]);
  ok((await countText()) === 'Scanned: 1 / 40' && (await has(T('bulk-colour'))) && /Yellow/.test(await text(T('bulk-colour'))), 'one valid barcode: count 1 / 40 and the batch colour Yellow are shown');
  ok(calls(/POST \/waste-collections\/bulk\/validate/, m0).length === 1, 'exactly one validate request per scanned barcode');
  await scanAndWait(page, b1[1]); await scanAndWait(page, b1[2]);
  ok((await countText()) === 'Scanned: 3 / 40' && JSON.stringify(await itemBarcodes()) === JSON.stringify(b1), 'several barcodes are listed in scan order');
  ok(await enabled(T('bulk-total')), 'total weight entry is enabled after a valid barcode');
  ok(calls(/POST .*validate/, m0).every((c) => c.body.totalWeightKg === undefined), 'scan validations are sent without a total weight (nothing to allocate yet)');
  m0 = mark();
  await setTotal(page, '1.00');
  ok(JSON.stringify(await allocs()) === JSON.stringify(['0.34', '0.33', '0.33']), 'preview 1.00 KG over 3 barcodes = 0.34 / 0.33 / 0.33 (the server\'s allocation)');
  ok((await text(T('bulk-alloc-total'))) === '1.00' && (await text(T('bulk-entered-total'))) === '1.00' && /add up exactly/.test(await text(T('bulk-totals-check'))), 'original total and allocated total are both 1.00 and match');
  const lastValidate = calls(/POST .*validate/, m0).pop();
  ok(lastValidate && lastValidate.body.totalWeightKg === '1.00' && typeof lastValidate.body.totalWeightKg === 'string' && !('allocations' in lastValidate.body), 'the total is sent as text and no client-calculated weights are sent');
  ok(await enabled(T('bulk-save')), 'Save is enabled when details, barcodes, weight and preview are all valid');
  await shot(page, '01-desktop-preview');
  await page.click(T('bulk-save')); await page.waitForSelector(T('bulk-confirm'));
  const confirmText = await text(T('bulk-confirm'));
  ok(new RegExp(BASE_COMPANY.companyName).test(confirmText) && new RegExp(BASE_HCF.hcfCode).test(confirmText) && new RegExp(E2E_DATE).test(confirmText) && /Yellow/.test(confirmText) && /Barcodes\s*3/.test(confirmText) && /1\.00 KG/.test(confirmText), 'the confirmation summary shows company, HCF, date, colour, barcode count and total', confirmText.replace(/\s+/g, ' '));
  m0 = mark();
  await page.click(T('bulk-confirm-save'));
  ok(await waitFor(() => page.$(T('bulk-success'))), 'saving shows the success screen');
  const bulkPosts = calls(/POST \/waste-collections\/bulk$/, m0);
  ok(bulkPosts.length === 1 && JSON.stringify(Object.keys(bulkPosts[0].body).sort()) === JSON.stringify(['barcodes', 'collectionDate', 'companyId', 'hcfId', 'totalWeightKg']) && bulkPosts[0].body.totalWeightKg === '1.00' && JSON.stringify(bulkPosts[0].body.barcodes) === JSON.stringify(b1) && bulkPosts[0].body.collectionDate === E2E_DATE, 'the save request has exactly the backend DTO fields, the barcodes in scan order, the weight as text and the chosen date');
  const ref1 = await text(T('bulk-result-reference'));
  ok(/^BWC-\d{8}-[0-9A-F]{6}$/.test(ref1) && ref1.startsWith('BWC-' + E2E_DATE.replace(/-/g, '')) && (await text(T('bulk-result-count'))) === '3' && (await text(T('bulk-result-total'))) === '1.00 KG', 'the success screen shows the batch reference, barcode count and original total', `${ref1}`);
  const dbRows = await rowsOf(b1);
  ok(dbRows.length === 3 && dbRows.every((r) => r.status === 'Pending') && JSON.stringify(b1.map((b) => dbRows.find((r) => r.barcode === b).w)) === JSON.stringify(['0.34', '0.33', '0.33']), 'the database holds 3 Pending records with 0.34 / 0.33 / 0.33 in scan order');
  await shot(page, '02-desktop-success');
  ok((await page.evaluate(() => location.pathname)) === BULK + '/new' && (await has(T('bulk-workflow'))) && !(await has('[role=dialog][aria-label="Bulk Collection"]')), 'the workflow runs on its own full page (not inside the Waste Collection page, not a modal)');
  await doneBack();
  ok((await page.evaluate(() => location.pathname)) === BULK, 'Back to Bulk Collection returns to the history');
  await toWc();
  let rows = await listRows();
  ok(rows.filter((r) => r.chip === ref1).length === 3 && rows.filter((r) => r.chip === ref1).every((r) => /PENDING/.test(r.t)), 'the Waste Collection list was refreshed: 3 Pending records, each with the batch reference chip', JSON.stringify(rows.slice(0, 2)));
  ok(rows.every((r) => !/BULK:|\[\[/.test(r.t)), 'no raw marker text anywhere in the list');
  await shot(page, '03-desktop-list');

  // =============================================================================================================== S2 weights
  console.log('\n[S2] weight validation and allocation');
  const w3 = await labels(3);
  await openBulk(); await selectBatch(); for (const b of w3) await scanAndWait(page, b);
  await setTotal(page, '1.20');
  ok(JSON.stringify(await allocs()) === JSON.stringify(['0.40', '0.40', '0.40']), '1.20 / 3 = 0.40 each');
  m0 = mark();
  for (const bad of ['0', '0.00', '-1', '1.005', 'abc', '1e2']) {
    await setTotal(page, bad);
    const err = await text(T('bulk-weight-error'));
    ok(!!err && !(await has(T('bulk-preview'))) && !(await enabled(T('bulk-save'))), `total "${bad}" is rejected: message shown, no preview, Save disabled (${err})`);
  }
  ok(calls(/POST .*validate/, m0).length === 0, 'invalid weights are rejected without calling the server and are never rounded');
  ok((await page.$eval(T('bulk-total'), (e) => e.value)) === '1e2', 'what the operator typed is kept as typed (never rewritten or rounded)');
  await setTotal(page, '');
  ok(!(await has(T('bulk-preview'))) && !(await enabled(T('bulk-save'))), 'an empty total shows no preview and keeps Save disabled');
  await closeModal();

  const w7 = await labels(7);
  await openBulk(); await selectBatch(); for (const b of w7) await scanAndWait(page, b);
  await setTotal(page, '5.00');
  ok(JSON.stringify(await allocs()) === JSON.stringify(['0.72', '0.72', '0.72', '0.71', '0.71', '0.71', '0.71']) && (await text(T('bulk-alloc-total'))) === '5.00', '5.00 / 7 = three at 0.72 and four at 0.71, total 5.00');
  await closeModal();

  const w40 = await labels(40);
  await openBulk(); await selectBatch();
  m0 = mark();
  for (const b of w40) await scan(page, b); // a scanner: no waiting between barcodes
  await waitFor(async () => (await countText()) === 'Scanned: 40 / 40', 40000);
  ok((await countText()) === 'Scanned: 40 / 40' && JSON.stringify(await itemBarcodes()) === JSON.stringify(w40), '40 barcodes scanned in a burst are all accepted, in scan order');
  ok(ST.maxInflight <= 1, 'validate requests never overlapped while scanning (one at a time)', `max in flight ${ST.maxInflight}`);
  ok(!(await enabled(T('bulk-scan-input'))) && /at most 40|Maximum of 40/.test(await page.evaluate(() => document.body.innerText)), 'at 40 barcodes the scan field is disabled and says the maximum was reached (a 41st cannot be added)');
  await setTotal(page, '0.40');
  ok((await allocs()).length === 40 && (await allocs()).every((a) => a === '0.01') && (await text(T('bulk-alloc-total'))) === '0.40', '0.40 / 40 = 0.01 each');
  await setTotal(page, '0.39');
  const small = await text(T('bulk-weight-error'));
  ok(/too small/.test(small || '') && /0\.40/.test(small || '') && !(await has(T('bulk-preview'))) && !(await enabled(T('bulk-save'))), '0.39 / 40 is rejected with the backend message; no preview; Save disabled', small);
  await shot(page, '04-desktop-too-small');
  await closeModal();

  // =============================================================================================================== S3 barcode validation
  console.log('\n[S3] barcode validation');
  const [v1, v2, v3] = await labels(3);
  const unknown = `P4L${RUN}NOSUCH`;
  const collectedEarlier = await newLabel(); await controller.create({ barcode: collectedEarlier, collectionDate: '2026-01-05', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending' }, req); await q(`UPDATE barcode_labels SET status='Active' WHERE barcode_value=$1`, [collectedEarlier]);
  const inactive = await newLabel({ status: 'Inactive' });
  const wrongCompany = await newLabel({ companyId: OTHER_COMPANY.id });
  const wrongHcf = await newLabel({ hcfId: OTHER_HCF.id });
  const red = await newLabel({ color: 'Red' });
  const legacy = `LEGACY${RUN}0001`;
  const collectedLabel = await newLabel(); await controller.create({ barcode: collectedLabel, collectionDate: '2026-01-06', companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending' }, req); // its label is now Collected
  await openBulk(); await selectBatch();
  await scanAndWait(page, v1);
  m0 = mark();
  await scanAndWait(page, v1);
  ok(calls(/POST .*validate/, m0).length === 0 && (await countText()) === 'Scanned: 1 / 40' && /already/i.test(await text(T('bulk-note'))), 'a duplicate barcode is rejected instantly with no server call');
  const cases = [
    [unknown, /not found/i, 'an unknown barcode'],
    [collectedEarlier, /already been collected/i, 'a previously collected barcode (label reset to Active)'],
    [collectedLabel, /already been collected and cannot be collected again/i, 'a collected barcode whose label is Collected (the usual case) says so plainly'],
    [inactive, /not found or not available/i, 'an inactive barcode'],
    [wrongCompany, /different HCF or company/i, 'a barcode of another company'],
    [wrongHcf, /different HCF or company/i, 'a barcode of another HCF'],
    [red, /Batch is Yellow; this barcode is Red/i, 'a barcode of a different colour (mixed colours)'],
    [legacy, /not found/i, 'a legacy barcode without a label row'],
    ['ab12', /Invalid barcode format/i, 'a malformed barcode'],
  ];
  for (const [code, re, label] of cases) {
    await scanAndWait(page, code);
    const list = await rejectedTexts();
    ok(list.some((t) => t.includes(code) && re.test(t)), `${label} is rejected with a clear message`, JSON.stringify(list.slice(0, 2)));
  }
  ok((await countText()) === 'Scanned: 1 / 40' && JSON.stringify(await itemBarcodes()) === JSON.stringify([v1]), 'none of the rejected barcodes entered the batch list');
  m0 = mark();
  await page.focus(T('bulk-scan-input')); await page.keyboard.type(v2); await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  await sleep(300); await idle(page);
  ok(calls(/POST .*validate/, m0).length === 1 && (await countText()) === 'Scanned: 2 / 40', 'a scanner repeating Enter three times causes exactly one validation request and one row');
  ST.validateDelay = 150; ST.maxInflight = 0; m0 = mark();
  await page.focus(T('bulk-scan-input')); await page.keyboard.type(`${v3}\n`, { delay: 0 });
  await sleep(100);
  const [x1, x2] = await labels(2);
  await page.keyboard.type(`${x1}\n${x2}\n`, { delay: 0 });
  await sleep(300); await idle(page); ST.validateDelay = 0;
  ok(JSON.stringify(await itemBarcodes()) === JSON.stringify([v1, v2, v3, x1, x2]) && ST.maxInflight === 1, 'barcodes scanned while a validation is running are queued: scan order kept, never two requests at once', `order ${JSON.stringify(await itemBarcodes())} max in flight ${ST.maxInflight}`);
  await shot(page, '05-desktop-rejections');

  console.log('\n[S4] changing company, HCF and date');
  await setTotal(page, '1.00');
  const dateBefore = await page.$eval(T('bulk-date'), (e) => e.value);
  await page.$eval(T('bulk-date'), (e) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, '2031-12-25'); e.dispatchEvent(new Event('input', { bubbles: true })); });
  await sleep(300);
  ok((await countText()) === 'Scanned: 5 / 40' && (await page.$eval(T('bulk-total'), (e) => e.value)) === '1.00' && (await page.$eval(T('bulk-date'), (e) => e.value)) === '2031-12-25' && dateBefore === E2E_DATE, 'changing the date changes only the date: barcodes and total stay');
  await page.select(T('bulk-hcf'), OTHER_HCF.id); await sleep(400);
  ok((await countText()) === 'Scanned: 0 / 40' && /HCF changed/.test(await text(T('bulk-note'))), 'changing the HCF clears the scanned barcodes and says so');
  await page.select(T('bulk-company'), OTHER_COMPANY.id); await sleep(500);
  ok((await page.$eval(T('bulk-hcf'), (e) => e.value)) === '' && (await countText()) === 'Scanned: 0 / 40', 'changing the company resets the HCF and the barcodes');
  await closeModal();

  // =============================================================================================================== S5 save and errors
  console.log('\n[S5] save and error handling');
  const mkBatch = async (count, total, o) => { const list = await labels(count, o); await openBulk(); await selectBatch(); for (const b of list) await scanAndWait(page, b); await setTotal(page, total); return list; };
  // 503 then retry
  let list = await mkBatch(3, '1.00');
  ST.faults.push({ method: 'POST', re: /^\/waste-collections\/bulk$/, times: 1, action: 'status', status: 503, body: { success: false, statusCode: 503, message: 'The barcode check took too long and was cancelled. Nothing was saved. Please try again.', code: 'BARCODE_CHECK_TIMEOUT' } });
  await saveAndConfirm();
  await waitFor(() => page.$(T('bulk-save-error')));
  ok(/Nothing was saved/.test(await text(T('bulk-save-error'))) && (await countText()) === 'Scanned: 3 / 40' && (await page.$eval(T('bulk-total'), (e) => e.value)) === '1.00' && (await enabled(T('bulk-save'))), '503 (server timeout): clear message, the batch and total are kept, Save is available again');
  ok((await rowsOf(list)).length === 0, '...and nothing was saved');
  m0 = mark();
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-success')));
  ok((await rowsOf(list)).length === 3 && calls(/POST \/waste-collections\/bulk$/, m0).length === 1, 'retry after the 503 succeeds: exactly 3 records');
  await doneBack();
  // network failure then retry
  list = await mkBatch(2, '1.01');
  ST.faults.push({ method: 'POST', re: /^\/waste-collections\/bulk$/, times: 1, action: 'drop' });
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-save-error')));
  ok(/may or may not have been saved/.test(await text(T('bulk-save-error'))) && (await countText()) === 'Scanned: 2 / 40' && (await enabled(T('bulk-save'))), 'network failure while saving: tells the operator to check the list, keeps the batch, allows retry');
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-success')));
  const netRows = await rowsOf(list);
  ok(netRows.length === 2 && JSON.stringify(netRows.map((r) => r.w).sort()) === JSON.stringify(['0.50', '0.51']), 'retry after the network failure succeeds (1.01 over 2 = 0.51 + 0.50)');
  await doneBack();
  // 401 / 403 messages
  list = await mkBatch(2, '1.00');
  ST.faults.push({ method: 'POST', re: /^\/waste-collections\/bulk$/, times: 1, action: 'status', status: 401, body: { statusCode: 401, message: 'Unauthorized' } });
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-save-error')));
  const e401 = await text(T('bulk-save-error'));
  ST.faults.push({ method: 'POST', re: /^\/waste-collections\/bulk$/, times: 1, action: 'status', status: 403, body: { statusCode: 403, message: 'Forbidden resource' } });
  await saveAndConfirm(); await sleep(400);
  const e403 = await text(T('bulk-save-error'));
  ok(/session has expired/.test(e401) && /do not have permission/.test(e403), '401 and 403 give clear, different messages', `${e401} | ${e403}`);
  // double click
  ST.bulkDelay = 900; m0 = mark();
  await page.click(T('bulk-save')); await page.waitForSelector(T('bulk-confirm'));
  await page.click(T('bulk-confirm-save'), { clickCount: 2, delay: 10 }); await page.evaluate(() => document.querySelector('[data-testid="bulk-confirm-save"]') && document.querySelector('[data-testid="bulk-confirm-save"]').click());
  const savingText = await text(T('bulk-confirm-save'));
  const closeDisabled = await page.$eval(T('bulk-cancel'), (e) => e.disabled);
  await waitFor(() => page.$(T('bulk-success')), 15000); ST.bulkDelay = 0;
  ok(calls(/POST \/waste-collections\/bulk$/, m0).length === 1 && (await rowsOf(list)).length === 2 && /Saving/.test(savingText || '') && closeDisabled, 'double-click: exactly ONE save request, the button shows "Saving...", Cancel is disabled meanwhile');
  await doneBack();
  // conflict: one barcode taken meanwhile
  list = await mkBatch(3, '1.20');
  await controller.create({ barcode: list[1], collectionDate: E2E_DATE, companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending' }, req); // someone else collects it first
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-save-error')));
  await sleep(600); await idle(page);
  const conflictMsg = await text(T('bulk-save-error'));
  const badRow = await page.$$eval(`${T('bulk-items')} tbody tr.bk-row--bad td:nth-child(2)`, (els) => els.map((e) => e.innerText.trim()));
  const conflictCall = calls(/POST \/waste-collections\/bulk$/).pop();
  ok(conflictCall.status === 409 && conflictCall.respBody.code === 'BARCODE_ALREADY_COLLECTED' && Array.isArray(conflictCall.respBody.violations) && conflictCall.respBody.violations.length === 1 && conflictCall.respBody.violations[0].barcode === list[1] && conflictCall.respBody.violationCount === 1, 'the 409 body now carries code, violationCount and the violations list (structured fields are no longer dropped)', JSON.stringify(conflictCall.respBody));
  ok(/already been collected/.test(conflictMsg) && /Nothing was saved/.test(conflictMsg) && conflictMsg.includes(list[1]) && JSON.stringify(badRow) === JSON.stringify([list[1]]) && !(await enabled(T('bulk-save'))), 'duplicate/unavailable conflict (409): backend message shown, the offending row is marked in the table, Save is blocked', `${conflictMsg} | ${JSON.stringify(badRow)}`);
  ok((await rowsOf([list[0], list[2]])).length === 0, '...and the other barcodes were not saved');
  await page.click(`${T('bulk-items')} tbody tr.bk-row--bad .bk-remove`); await sleep(600); await idle(page);
  ok(JSON.stringify(await allocs()) === JSON.stringify(['0.60', '0.60']) && (await enabled(T('bulk-save'))), 'after removing it the preview is recalculated (1.20 / 2 = 0.60) and Save is enabled again');
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-success')));
  ok((await rowsOf([list[0], list[2]])).length === 2, 'the corrected batch saves');
  await doneBack();

  // =============================================================================================================== S6 history, detail, edit, cancellation
  console.log('\n[S6] Bulk Collection history, batch detail, Edit and cancellation');
  await toHistory();
  const hr = await histRows();
  const row1 = hr.find((r) => r.ref === ref1);
  ok(!!row1 && row1.count === '3' && row1.orig === '1.00' && row1.cur === '1.00' && row1.status === 'PENDING' && row1.date === fmtDate(E2E_DATE) && /\(COMP002\)$/.test(row1.company) && row1.hcf.startsWith(BASE_HCF.hcfCode), 'history row: date, reference, company (with code), HCF, 3 barcodes, original 1.00, current 1.00, Pending', JSON.stringify(row1));
  ok(hr.length >= 4 && hr.every((r) => r.hasView), 'the history lists the batches created so far, each with a View action', `${hr.length} batches`);
  ok(hr.filter((r) => r.status === 'PENDING').every((r) => r.hasCancel), 'a Cancel action is offered for every Pending batch');
  ok((await page.$$eval('[data-testid=hist-row]', (els) => els.every((e) => !/BULK:|\[\[/.test(e.innerText)))), 'no raw marker text in the history');
  await shot(page, '06-bulk-history');
  // filters
  await setNative(T('hist-search'), ref1); await sleep(1300);
  ok((await histRows()).length === 1 && (await histRows())[0].ref === ref1, 'search by batch reference finds the batch');
  await setNative(T('hist-search'), b1[1].slice(-7)); await sleep(1300);
  ok((await histRows()).some((r) => r.ref === ref1), 'search by a barcode of the batch finds the batch');
  await setNative(T('hist-search'), 'zzz-nothing'); await sleep(1300);
  ok(/No batches match/.test((await text(T('hist-empty'))) || ''), 'a search with no match says so');
  await page.click(T('hist-clear')); await sleep(1300);
  await setNative(T('hist-status'), 'Collected'); await sleep(1300);
  ok(!(await histRows()).some((r) => r.ref === ref1), 'the status filter "Collected" hides Pending batches');
  await setNative(T('hist-status'), 'Pending'); await sleep(1300);
  ok((await histRows()).some((r) => r.ref === ref1), 'the status filter "Pending" shows them');
  await page.click(T('hist-clear')); await sleep(1300);
  await page.select(T('hist-company'), OTHER_COMPANY.id); await sleep(1300);
  ok((await histRows()).length === 0, 'the company filter narrows the history (another company has no batches)');
  await page.select(T('hist-company'), BASE_COMPANY.id); await sleep(1500);
  await page.select(T('hist-hcf'), OTHER_HCF.id); await sleep(1300);
  const otherHcfRows = await histRows();
  await page.select(T('hist-hcf'), BASE_HCF.id); await sleep(1300);
  ok(otherHcfRows.length === 0 && (await histRows()).some((r) => r.ref === ref1), 'the HCF filter narrows the history to that HCF');
  await page.click(T('hist-clear')); await sleep(1300);
  await setNative(T('hist-from'), OTHER_DATE); await setNative(T('hist-to'), OTHER_DATE); await sleep(1300);
  ok((await histRows()).length === 0 && /No bulk batches in this period/.test(await text(T('hist-empty'))), 'the date range filter: a day without batches shows the empty state');
  // 92-day maximum: 93 days is explained on the page and never sent; 92 days is searched
  await page.click(T('hist-clear')); await sleep(1300);
  const listCount = () => ST.calls.filter((c) => c.method === 'GET' && c.path === '/waste-collections/bulk').length;
  await setNative(T('hist-from'), '2041-01-01'); await sleep(200);
  await setNative(T('hist-to'), '2041-04-03'); await sleep(1300);
  const before93 = listCount();
  const err93 = await text(T('hist-range-error'));
  ok(/at most 92 days/.test(err93 || '') && (await histRows()).length === 0, 'a 93-day range shows the "at most 92 days" message and no rows', err93);
  await setNative(T('hist-to'), '2041-04-02'); await sleep(1500);
  ok(!(await page.$(T('hist-range-error'))) && listCount() === before93 + 1, 'a 92-day range is accepted: the message disappears and exactly one list request is made');
  await page.click(T('hist-clear')); await sleep(1300);
  ok((await histRows()).some((r) => r.ref === ref1), 'Clear filters restores the default range');

  // detail page
  const vOk = await clickRowAction(ref1, 'hist-view');
  ok(vOk && (await waitFor(() => page.$(T('batch-detail')), 15000)) && /\/bulk\/[0-9a-f-]{36}$/.test(await page.evaluate(() => location.pathname)), 'View opens the dedicated batch detail page');
  await waitFor(async () => /COMP002/.test((await text(T('batch-company'))) || ''), 8000);
  const bd = { ref: await text(T('batch-reference')), company: await text(T('batch-company')), hcf: await text(T('batch-hcf')), date: await text(T('batch-date')), status: await text(T('batch-status')), orig: await text(T('batch-original-total')), cur: await text(T('batch-current-total')), cnt: await text(T('batch-original-count')), act: await text(T('batch-active-count')), cancel: await has(T('batch-cancel')) };
  ok(bd.ref === ref1 && /\(COMP002\)$/.test(bd.company) && bd.hcf.startsWith(BASE_HCF.hcfCode) && bd.date === E2E_DATE && /Pending/i.test(bd.status) && bd.orig === '1.00 KG' && bd.cur === '1.00 KG' && bd.cnt === '3' && bd.act === '3' && bd.cancel, 'detail: reference, company and HCF, date, status, original / current total, counts, Cancel Batch', JSON.stringify(bd));
  const recs = await page.$$eval(`${T('batch-records')} tbody tr`, (rs) => rs.map((r) => [...r.querySelectorAll('td')].map((td) => td.innerText.trim())));
  ok(recs.length === 3 && JSON.stringify(recs.map((r) => r[1])) === JSON.stringify([...b1].sort()) && JSON.stringify(recs.map((r) => r[2]).sort()) === JSON.stringify(['0.33', '0.33', '0.34']) && recs.every((r) => /^pending$/i.test(r[3])), 'detail: every barcode with its allocated weight (0.34 / 0.33 / 0.33) and its status', JSON.stringify(recs));
  const recId = (await q(`SELECT waste_collection_id id FROM waste_collections WHERE barcode=$1`, [b1[2]]))[0].id;
  await controller.update(recId, { notes: 'checked by QA' }, req);
  await page.$eval(T('batch-back'), (a) => a.click()); await waitFor(() => page.$(T('hist-table')), 15000); await sleep(800);
  await clickRowAction(ref1, 'hist-view'); await waitFor(() => page.$(T('batch-detail')), 15000); await sleep(1500);
  const bodyText = await page.evaluate(() => document.body.innerText);
  ok(/checked by QA/.test(bodyText) && !/BULK:|\[\[/.test(bodyText), 'detail: the record\'s own note is shown and the internal batch marker is not');
  await shot(page, '07-bulk-detail');
  await page.$eval(T('batch-back'), (a) => a.click()); await waitFor(() => page.$(T('hist-table')), 15000); await sleep(800);

  // edit one record through the EXISTING Edit workflow, then check the batch rules
  await toWc();
  const editTarget = b1[0];
  const rowIndex = (await listRows()).findIndex((r) => r.t.includes(editTarget));
  const chipHref = await page.$eval(`${T('batch-chip')}`, (a) => a.getAttribute('href'));
  ok(/\/bulk\/[0-9a-f-]{36}$/.test(chipHref), 'the batch chip on the Waste Collection list is a link to the batch detail page', chipHref);
  await (await page.$$('.wc-table tbody tr'))[rowIndex].$eval('.wc-action-btn--edit', (b) => b.click());
  await page.waitForSelector('.wc-edit-modal');
  const info = { ref: await text(T('batch-info-reference')), total: await text(T('batch-info-total')), count: await text(T('batch-info-count')), editable: await page.$$eval('.wc-batch-info input, .wc-batch-info textarea, .wc-batch-info select', (e) => e.length) };
  ok(/^BWC-/.test(info.ref) && info.total === '1.00 KG' && info.count === '3' && info.editable === 0, 'the Edit modal shows the batch reference, original total and count - read only', JSON.stringify(info));
  await page.focus('.wc-edit-modal input[type=number]'); await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control'); await page.keyboard.type('1.005');
  await page.$eval('.wc-edit-modal form', (f) => f.setAttribute('novalidate', 'true'));
  m0 = mark();
  await page.click('.wc-edit-btn--update'); await sleep(1300);
  ok(/at most 2 decimal/.test(await page.evaluate(() => document.querySelector('.wc-edit-modal').innerText)) && calls(/POST .*collect/, m0).length === 0, 'Edit: 1.005 is refused on screen (not rounded) and nothing is sent');
  await page.focus('.wc-edit-modal input[type=number]'); await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control'); await page.keyboard.type('0.50');
  await page.click('.wc-edit-btn--update'); await waitFor(async () => !(await page.$('.wc-edit-modal'))); await sleep(1200);
  const afterEdit = await rowsOf([editTarget]);
  ok(afterEdit[0].w === '0.50' && /\[\[BULK:/.test(afterEdit[0].notes), 'individual weight edit saved (0.50) and the batch marker is untouched in the database');
  await toHistory();
  const row1b = (await histRows()).find((r) => r.ref === ref1);
  ok(!!row1b && row1b.orig === '1.00' && row1b.cur === '1.16' && row1b.status === 'PARTLY COLLECTED' && !row1b.hasCancel, 'after the edit the history shows original 1.00, current 1.16, "Partly collected", and no Cancel action', JSON.stringify(row1b));
  await clickRowAction(ref1, 'hist-view'); await waitFor(() => page.$(T('batch-detail')), 15000); await sleep(1200);
  const bd2 = { orig: await text(T('batch-original-total')), cur: await text(T('batch-current-total')), cancel: await has(T('batch-cancel')), hint: await text(T('batch-cancel-hint')) };
  ok(bd2.orig === '1.00 KG' && bd2.cur === '1.16 KG' && !bd2.cancel && /Only a batch whose records are all Pending/.test(bd2.hint || ''), 'detail: the ORIGINAL total is still 1.00, the current total 1.16, no Cancel Batch button, with an explanation (Pending-only cancellation)', JSON.stringify(bd2));
  await page.$eval(T('batch-back'), (a) => a.click()); await waitFor(() => page.$(T('hist-table')), 15000);

  // a Blue batch: created on its own page, viewed, then cancelled FROM THE HISTORY
  list = await labels(2, { color: 'Blue' });
  await openBulk(); await selectBatch(); for (const b of list) await scanAndWait(page, b); await setTotal(page, '1.01');
  ok(/Blue/.test(await text(T('bulk-colour'))), 'Blue barcodes: the batch colour Blue is shown');
  await saveAndConfirm(); await waitFor(() => page.$(T('bulk-success')));
  const refBlue = await text(T('bulk-result-reference'));
  await page.click(T('bulk-view-batch'));
  ok(await waitFor(async () => (await text(T('batch-reference'))) === refBlue, 15000), 'after saving, "View batch" opens the new batch on its detail page');
  await page.$eval(T('batch-back'), (a) => a.click()); await waitFor(() => page.$(T('hist-table')), 15000); await sleep(1200);
  const blueRow = (await histRows()).find((r) => r.ref === refBlue);
  ok(!!blueRow && blueRow.count === '2' && blueRow.orig === '1.01' && blueRow.hasCancel, 'the Blue batch is in the history (2 barcodes, 1.01) with a Cancel action');
  await clickRowAction(refBlue, 'hist-cancel'); await page.waitForSelector(T('batch-cancel-confirm'));
  const cancelText = await text(T('batch-cancel-confirm'));
  ok(/never/i.test(cancelText) && /cannot be undone/i.test(cancelText), 'cancellation asks for confirmation and explains that the barcodes can never be collected again', cancelText.replace(/\s+/g, ' '));
  m0 = mark();
  await page.click(T('batch-cancel-confirm-btn'));
  await waitFor(async () => (await histRows()).some((r) => r.ref === refBlue && r.status === 'CANCELLED'), 15000); await sleep(600);
  const cancelledRow = (await histRows()).find((r) => r.ref === refBlue);
  ok(!!cancelledRow && cancelledRow.status === 'CANCELLED' && cancelledRow.hasView && !cancelledRow.hasCancel && cancelledRow.cur === '0.00' && cancelledRow.orig === '1.01' && cancelledRow.count === '0 of 2', 'after cancellation the batch STAYS in the history as CANCELLED: original 1.01 and 2 barcodes kept, current 0.00, View but no Cancel action', JSON.stringify(cancelledRow));
  await setNative(T('hist-status'), 'Cancelled'); await sleep(1400);
  ok((await histRows()).some((r) => r.ref === refBlue) && (await histRows()).every((r) => r.status === 'CANCELLED'), 'the status filter "Cancelled" lists cancelled batches (they are findable)');
  await setNative(T('hist-search'), list[0].slice(-9)); await sleep(1500);
  ok((await histRows()).length === 1 && (await histRows())[0].ref === refBlue, 'searching a barcode of a cancelled batch finds it (its records are deleted, the batch is not lost)');
  await page.click(T('hist-clear')); await sleep(1400);
  ok(calls(/POST .*\/cancel$/, m0).length === 1 && calls(/DELETE/, m0).length === 0, 'cancellation uses the cancel API once and never deletes records one by one');
  const cancelledRows = await rowsOf(list);
  ok(cancelledRows.length === 2 && cancelledRows.every((r) => r.is_deleted === true) && (await statusOf(list[0])) === 'Collected', 'in the database the records are soft-deleted and the labels stay Collected');
  const blueBatchId = /BULK:([0-9a-f-]{36})/.exec(cancelledRows[0].notes)[1];
  await navTo(page, BULK + '/' + blueBatchId); await waitFor(() => page.$(T('batch-detail')), 15000); await sleep(1200);
  ok(await has(T('batch-cancelled')) && !(await has(T('batch-cancel'))) && /cancelled/i.test(await text(T('batch-status'))), 'a cancelled batch still opens by its link and shows "Cancelled" (no Cancel button)');
  await openBulk(); await selectBatch(); await scanAndWait(page, list[0]);
  const cancelledMsg = (await rejectedTexts())[0] || '';
  ok(/already been collected and cannot be collected again/i.test(cancelledMsg) && (await countText()) === 'Scanned: 0 / 40', 'a cancelled barcode cannot be reused: it is rejected with the plain "already collected" message and not added', cancelledMsg);
  console.log(`   (info) message shown for a cancelled (label Collected) barcode: "${cancelledMsg}"`);
  await closeModal();

  // permission: VIEW + CREATE but no DELETE -> no Cancel action anywhere, even for an eligible batch
  list = await labels(1);
  const refNoDel = await pendingPage(list, '1.00');
  ST.perms = ['WASTE_COLLECTION_VIEW', 'WASTE_COLLECTION_CREATE']; ST.isSuper = false;
  await spaGo(page, BULK); await waitFor(() => page.$(T('hist-table')), 15000); await sleep(1500);
  const noDelRow = (await histRows()).find((r) => r.ref === refNoDel);
  ok(!!noDelRow && noDelRow.status === 'PENDING' && !noDelRow.hasCancel && noDelRow.hasView, 'without WASTE_COLLECTION_DELETE a Pending batch has View but no Cancel in the history');
  ok(await has(T('bulk-create')), '...while "Create Bulk Collection" is still offered with WASTE_COLLECTION_CREATE');
  await clickRowAction(refNoDel, 'hist-view'); await waitFor(() => page.$(T('batch-detail')), 15000); await sleep(1200);
  ok((await text(T('batch-active-count'))) === '1' && !(await has(T('batch-cancel'))), '...and no Cancel Batch button on its detail page');
  ST.perms = ['*']; ST.isSuper = true;

  // =============================================================================================================== S7 regression
  console.log('\n[S7] existing workflows (regression)');
  await gotoList(); await sleep(500);
  const singleLabel = await newLabel();
  m0 = mark();
  await page.focus('.wc-barcode-input'); await page.keyboard.type(singleLabel); await page.keyboard.press('Enter');
  ok(await waitFor(() => page.$('.wc-collection-form'), 8000) || await waitFor(() => page.$('.wc-collection-btn--submit'), 8000), 'single barcode scan: the existing Record Collection modal opens');
  ok(calls(/GET \/waste-collections\/barcode\//, m0).length === 1 && calls(/POST .*bulk/, m0).length === 0, 'single scan uses the existing lookup only (no bulk API call)');
  const weightInput = await page.evaluateHandle(() => { const g = [...document.querySelectorAll('.wc-collection-form-group')].find((x) => /Weight/.test(x.innerText)); return g ? g.querySelector('input') : null; });
  await weightInput.asElement().focus(); await page.keyboard.type('2.50');
  const qualitySelect = await page.evaluateHandle(() => document.querySelector('.wc-collection-btn--submit').closest('form').querySelector('select'));
  const firstOption = await qualitySelect.evaluate((sel) => [...sel.options].map((o) => o.value).find((v) => v));
  await qualitySelect.asElement().select(firstOption); // the existing form requires a segregation quality
  await page.click('.wc-collection-btn--submit');
  await waitFor(async () => !(await page.$('.wc-collection-btn--submit'))); await sleep(1200);
  if (process.env.DBG) console.log('   DBG single save calls:', JSON.stringify(ST.calls.slice(-3).map((c) => ({ m: c.method, p: c.path, st: c.status, resp: c.resp, body: c.body }))));
  const singleRow = await rowsOf([singleLabel]);
  ok(singleRow.length === 1 && singleRow[0].w === '2.50' && singleRow[0].status === 'Pending' && (await statusOf(singleLabel)) === 'Collected' && !/BULK:/.test(singleRow[0].notes || ''), 'single collection saved (Pending, 2.50 KG), label Collected, no batch marker');
  rows = await listRows();
  const singleListRow = rows.find((r) => r.t.includes(singleLabel));
  ok(singleListRow && singleListRow.chip === null, 'the single record shows no batch chip: non-batch rows look exactly as before');
  const idx = rows.findIndex((r) => r.t.includes(singleLabel));
  await (await page.$$('.wc-table tbody tr'))[idx].$eval('.wc-action-btn--edit', (b) => b.click());
  await page.waitForSelector('.wc-edit-modal');
  ok(!(await has(T('batch-info'))), 'the Edit modal of a non-batch record has no batch block (unchanged)');
  await page.click('.wc-edit-btn--cancel'); await waitFor(async () => !(await page.$('.wc-edit-modal')));
  await (await page.$$('.wc-table tbody tr'))[idx].$eval('.wc-action-btn--delete', (b) => b.click());
  await page.waitForSelector('.wc-delete-btn--delete');
  await page.click('.wc-delete-btn--delete'); await waitFor(async () => !(await page.$('.wc-delete-btn--delete'))); await sleep(1200);
  const deleted = await rowsOf([singleLabel]);
  ok(deleted.length === 1 && deleted[0].is_deleted === true && !(await listRows()).some((r) => r.t.includes(singleLabel)), 'Delete (existing): the record is soft-deleted and leaves the list');
  const reuse = await newLabel(); await controller.create({ barcode: reuse, collectionDate: E2E_DATE, companyId: base.company_id, hcfId: base.hcf_id, wasteColor: 'Yellow', status: 'Pending', weightKg: 1 }, req);
  await sleep(100);
  // search filter and date filter
  await page.focus('.wc-search-input'); await page.keyboard.type(b1[0].slice(-6)); await sleep(400);
  rows = await listRows();
  ok(rows.length >= 1 && rows.every((r) => r.t.includes(b1[0].slice(-6))), 'the existing search filter still narrows the list');
  await page.$eval('.wc-search-input', (e) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Advanced Filter/.test(b.innerText)).click());
  await waitFor(() => page.$('input[type=date]'));
  const filterDateSel = 'input[type=date]';
  await page.$eval(filterDateSel, (e, v) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, OTHER_DATE);
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^Apply/.test(b.innerText.trim())).click());
  await sleep(1500);
  ok(/No collections found|Showing 0 of 0/.test(await page.evaluate(() => document.body.innerText)), 'the existing date filter still works: another day has no collections');
  await openBulk();
  ok((await page.$eval(T('bulk-date'), (e) => e.value)) === E2E_DATE, 'the Create Bulk Collection page starts on today\'s date, independent of the Waste Collection date filter');
  await closeModal();
  await gotoList();

  // Generate Labels / Generate Bag page: HCF request behaviour and the modal
  ST.labelList = [];
  for (let i = 0; i < 30; i++) {
    const hcf = i % 2 ? BASE_HCF : OTHER_HCF;
    ST.labelList.push({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, hcfCode: hcf.hcfCode, hcfId: hcf.id, companyId: BASE_COMPANY.id, sequenceNumber: 1000 + i, barcodeType: 'Barcode', colorBlock: i % 3 === 0 ? 'Blue' : 'Yellow', barcodeValue: String(1000 + i).padStart(13, '0'), status: 'Active', createdOn: new Date().toISOString() });
  }
  m0 = mark();
  await spaGo(page, '/transaction/barcode-generation');
  await sleep(1500);
  const hcfByIdCalls = calls(/GET \/hcfs\/[0-9a-f-]+$/, m0);
  ok(hcfByIdCalls.length <= 2 && /Generate Bag/.test(await page.evaluate(() => document.body.innerText)), 'Generate Labels page: 30 labels over 2 HCFs cause at most 2 HCF-by-id requests (the earlier request-storm fix still holds)', `${hcfByIdCalls.length} requests`);
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Generate Bag/.test(b.innerText)).click());
  ok(await waitFor(() => page.$('.gb-modal, [class*=generate-bag], [class*=gb-]'), 5000) || /Validate Availability/.test(await page.evaluate(() => document.body.innerText)), 'Generate Bag: the modal still opens');
  ok(await page.evaluate(() => /BLUE|Blue/.test(document.body.innerText)), 'Blue is offered / shown on the barcode pages');
  await shot(page, '07-generate-bag');

  // =============================================================================================================== S10 HCF loading performance
  console.log('\n[S10] Waste Collection list: HCF loading');
  const synth = (count, hcfCount, date = E2E_DATE, tag = 'SYN') => {
    const hs = Array.from({ length: hcfCount }, (_, i) => ({ id: `5e5e0000-0000-4000-8000-${String(i).padStart(12, '0')}`, companyId: BASE_COMPANY.id, hcfCode: `${tag}${String(i).padStart(3, '0')}`, hcfName: `Synthetic HCF ${tag} ${i}`, status: 'Active' }));
    hs.forEach((h) => ST.synthHcfs.set(h.id, h));
    const list = Array.from({ length: count }, (_, i) => ({ id: `5e5e1111-0000-4000-8000-${String(i).padStart(12, '0')}`, barcode: `${tag}B${String(i).padStart(5, '0')}`, collectionDate: date, companyId: BASE_COMPANY.id, hcfId: hs[i % hcfCount].id, wasteColor: 'Yellow', weightKg: '1.00', status: 'Pending', createdOn: new Date().toISOString(), modifiedOn: new Date().toISOString() }));
    return { hs, list };
  };
  const hcfReqs = (from) => calls(/GET \/hcfs\/5e5e0000/, from);
  const rowMap = () => page.$$eval('.wc-table tbody tr', (rowsEls) => rowsEls.map((r) => [r.querySelector('.wc-barcode-display') && r.querySelector('.wc-barcode-display').innerText, r.querySelector('.wc-hcf-code') && r.querySelector('.wc-hcf-code').innerText]));
  for (const [count, n] of [[30, 4], [100, 10], [300, 15]]) {
    const { hs, list } = synth(count, n);
    ST.listFor = (d) => (d === E2E_DATE ? list : []);
    m0 = mark();
    await gotoList();
    await sleep(1500);
    const reqs = hcfReqs(m0);
    const perHcf = {}; reqs.forEach((c) => { perHcf[c.path] = (perHcf[c.path] || 0) + 1; });
    ok(reqs.length === n && Object.values(perHcf).every((v) => v === 1), `${count} records over ${n} distinct HCFs: exactly ${n} HCF requests (one per distinct HCF)`, `${reqs.length} requests; ${JSON.stringify(perHcf).slice(0, 200)}`);
    const shown = await rowMap();
    const expected = new Map(list.map((r) => [r.barcode, hs.find((h) => h.id === r.hcfId).hcfCode]));
    ok(shown.length === count && shown.every(([b, h]) => expected.get(b) === h), `${count} records: every row shows its own correct HCF`, `${shown.length} rows`);
    if (count === 100) {
      const before = hcfReqs(0).length; // repeated renders must not call the API again
      await page.focus('.wc-search-input'); await page.keyboard.type('SYNB0001'); await sleep(300);
      await page.$eval('.wc-search-input', (e) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.$eval('.toggle-button', (b) => b.click()); await sleep(150); await page.$eval('.toggle-button', (b) => b.click());
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Advanced Filter/.test(b.innerText)).click());
      await sleep(250);
      await page.evaluate(() => { const c = document.querySelector('.wc-filter-modal-close'); if (c) c.click(); });
      await sleep(400);
      ok(hcfReqs(0).length === before, 'repeated renders (search, sidebar toggle, filter modal) cause no new HCF requests', `${hcfReqs(0).length - before} extra`);
      // a reload inside the same page session (status filter) reuses the loaded HCFs
      m0 = mark();
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Advanced Filter/.test(b.innerText)).click());
      await waitFor(() => page.$('.wc-filter-modal-close'));
      await page.evaluate(() => { const sel = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'Pending')); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(sel, 'Pending'); sel.dispatchEvent(new Event('change', { bubbles: true })); });
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^Apply/.test(b.innerText.trim())).click());
      await sleep(1200);
      ok(calls(/GET \/waste-collections$/, m0).length >= 1 && hcfReqs(m0).length === 0, 'a second list load in the same session makes the list request again but no HCF requests (cached)', `${calls(/GET \/waste-collections$/, m0).length} list loads, ${hcfReqs(m0).length} HCF requests`);
    }
    await shot(page, `10-list-${count}`);
  }

  // one HCF fails: the rest of the list still loads
  {
    const { hs, list } = synth(30, 4, E2E_DATE, 'FLT');
    ST.listFor = (d) => (d === E2E_DATE ? list : []);
    ST.hcfFail = new Set([hs[1].id]);
    m0 = mark();
    await gotoList(); await sleep(1500);
    const shown = await rowMap();
    const blank = shown.filter(([, h]) => !h).length;
    ok(shown.length === 30 && blank === list.filter((r) => r.hcfId === hs[1].id).length && shown.filter(([, h]) => h).every(([, h]) => h !== `FLT001`), 'one HCF failing leaves only its own rows without a name; the list still shows all 30 records', `${shown.length} rows, ${blank} blank`);
    ok(hcfReqs(m0).filter((c) => c.path.endsWith('000000000001')).length === 1 && hcfReqs(m0).length === 4, 'the failing HCF was requested once (not once per record) and the other 3 once each');
    ST.hcfFail = new Set();
    m0 = mark();
    await gotoList(); await sleep(1500);
    const again = await rowMap();
    ok(again.every(([, h]) => !!h) && hcfReqs(m0).length === 4, 'on the next page load the failed HCF is retried and its rows get their name');
  }

  // the most recent load wins when two loads overlap
  {
    const a = synth(10, 2, E2E_DATE, 'OLD');
    const b = synth(6, 2, OTHER_DATE, 'NEW');
    ST.listFor = (d) => (d === E2E_DATE ? a.list : d === OTHER_DATE ? b.list : []);
    ST.listDelays = { [E2E_DATE]: 4000 };
    await spaGo(page, '/transaction/waste-collection'); // the first load (E2E_DATE) is slow
    await sleep(300);
    await page.evaluate(() => [...document.querySelectorAll('button')].find((x) => /Advanced Filter/.test(x.innerText)).click());
    await waitFor(() => page.$('input[type=date]'));
    await page.$eval('input[type=date]', (e, v) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, OTHER_DATE);
    await page.evaluate(() => [...document.querySelectorAll('button')].find((x) => /^Apply/.test(x.innerText.trim())).click());
    await sleep(3200); // both answers have arrived by now; the slow, older one arrived last
    const finalRows = await rowMap();
    ok(finalRows.length === 6 && finalRows.every(([bc2]) => /^NEWB/.test(bc2)), 'overlapping loads: the older, slower answer arrives last but does not overwrite the newer list', JSON.stringify(finalRows.slice(0, 3)));
    ST.listDelays = {};
  }
  ST.listFor = null; ST.hcfFail = new Set();

  // company codes on the other dropdowns of the barcode / collection flow (they live inside the Generate Labels / Generate Bag modals)
  const companySelects = () => page.$$eval('select', (sels) => sels.filter((x) => [...x.options].some((o) => /Select Company/.test(o.innerText))).map((x) => [...x.options].map((o) => o.innerText.trim()).filter((t) => t && !/Select Company/.test(t))));
  await spaGo(page, '/transaction/barcode-generation'); await sleep(1500);
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Generate Labels/.test(b.innerText)).click());
  await sleep(800);
  const genOpts = await companySelects();
  ok(genOpts.length >= 1 && genOpts[0].length > 1 && genOpts[0].every((t) => /\([A-Z0-9]+\)$/.test(t)), 'the Generate Labels company dropdown shows "Name (CODE)"', JSON.stringify(genOpts).slice(0, 200));
  await spaGo(page, '/transaction/barcode-generation'); await sleep(1500);
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Generate Bag/.test(b.innerText)).click());
  await sleep(800);
  const bagOpts = await companySelects();
  ok(bagOpts.length >= 1 && bagOpts[0].length > 1 && bagOpts[0].every((t) => /\([A-Z0-9]+\)$/.test(t)), 'the Generate Bag company dropdown shows "Name (CODE)"', JSON.stringify(bagOpts).slice(0, 200));
  const bagDup = bagOpts[0] ? bagOpts[0].filter((t) => /^Test Company \(/.test(t)) : [];
  ok(bagDup.length < 2 || new Set(bagDup).size === bagDup.length, 'two companies named "Test Company" are told apart by their codes in the dropdown', JSON.stringify(bagDup));

  // =============================================================================================================== S12 history with many batches (server-side pagination)
  console.log('\n[S12] Bulk Collection history: server-side pagination, filters and search (60 batches)');
  {
    const meta = [];
    for (let i = 0; i < 60; i++) {
      const status = i % 7 === 0 ? 'Partly Collected' : i % 11 === 0 ? 'Collected' : i % 13 === 0 ? 'Cancelled' : 'Pending';
      const date = new Date(day.getTime() - (i % 5) * 86400000).toISOString().slice(0, 10);
      meta.push({ batchId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, batchReference: `BWC-${date.replace(/-/g, '')}-${String(i + 1).padStart(6, '0')}`, companyId: BASE_COMPANY.id, companyCode: BASE_COMPANY.companyCode, companyName: BASE_COMPANY.companyName, hcfId: BASE_HCF.id, hcfCode: `HIS${i % 6}`, hcfName: `History HCF ${i % 6}`, wasteColor: 'Yellow', collectionDate: date, originalTotalKg: '1.00', originalBarcodeCount: 2, currentTotalKg: status === 'Cancelled' ? '0.00' : '1.00', activeCount: status === 'Cancelled' ? 0 : 2, pendingCount: status === 'Pending' ? 2 : status === 'Partly Collected' ? 1 : 0, collectedCount: status === 'Collected' ? 2 : status === 'Partly Collected' ? 1 : 0, deletedCount: status === 'Cancelled' ? 2 : 0, status, createdOn: new Date().toISOString() });
    }
    meta.sort((x, y) => (x.collectionDate === y.collectionDate ? x.batchReference.localeCompare(y.batchReference) : x.collectionDate < y.collectionDate ? 1 : -1));
    ST.batchListFor = async (qs) => {
      let rowsF = meta.filter((m) => (!qs.status || m.status === qs.status) && (!qs.search || m.batchReference.toLowerCase().includes(String(qs.search).toLowerCase())));
      const limit = Number(qs.limit || 25), pageNo = Number(qs.page || 1);
      return { items: rowsF.slice((pageNo - 1) * limit, pageNo * limit), total: rowsF.length, page: pageNo, limit, totalPages: Math.max(1, Math.ceil(rowsF.length / limit)) };
    };
    const nOf = (st) => meta.filter((m) => m.status === st).length;
    m0 = mark(); const lists0 = ST.batchListCalls.length;
    await toHistory();
    await sleep(800);
    const histCalls = ST.batchListCalls.slice(lists0);
    ok(histCalls.length >= 1 && histCalls[0].fromDate && histCalls[0].toDate && histCalls[0].page === '1' && histCalls[0].limit === '25', 'the history page asks the new batch-history API (page 1, limit 25, a date range) and nothing else', JSON.stringify(histCalls[0]));
    ok(calls(/GET \/waste-collections$/, m0).length === 0 && hcfReqs(m0).length === 0 && calls(/GET \/hcfs\/[0-9a-f-]{36}$/, m0).length === 0, 'it no longer downloads individual collection records and makes no per-HCF requests (the server returns the names)');
    const p1 = await histRows();
    ok(p1.length === 25 && /Showing 25 of 60 batches/.test(await text(T('hist-count'))) && /Page 1 of 3/.test(await text(T('hist-page'))), 'page 1 shows 25 of the 60 batches the server counted', await text(T('hist-count')));
    ok(p1.every((r) => /\(COMP\d+\)$|\(\w+\)$/.test(r.company)) && p1[0].hcf.startsWith('HIS'), 'rows show company with code and the HCF names the server sent');
    const dates = p1.map((r) => r.date.split('/').reverse().join('-'));
    ok(dates.every((d, i) => i === 0 || dates[i - 1] >= d), 'rows keep the server order (newest collection date first)');
    const before = ST.batchListCalls.length;
    await page.click(T('hist-next')); await sleep(900);
    const p2 = await histRows();
    await page.click(T('hist-next')); await sleep(900);
    const p3 = await histRows();
    const pageCalls = ST.batchListCalls.slice(before).map((c) => c.page);
    ok(p2.length === 25 && p3.length === 10 && JSON.stringify(pageCalls) === JSON.stringify(['2', '3']) && (await page.$eval(T('hist-next'), (b) => b.disabled)), 'Next asks the server for page 2 then 3 (25 / 25 / 10 rows) and is disabled on the last page', JSON.stringify(pageCalls));
    ok(new Set([...p1, ...p2, ...p3].map((r) => r.ref)).size === 60, 'the three pages together show all 60 distinct batches');
    const pageLabel = () => page.$eval(T('hist-page'), (e) => e.textContent || '');
    const prevReady = () => page.$eval(T('hist-prev'), (b) => !b.disabled);
    // Start from a confirmed "Page 3" with Previous enabled, so "Page 2" below can only come from a real transition.
    ok(await waitFor(async () => (await pageLabel()).includes('Page 3 of') && (await prevReady())), 'before going back: the pager shows Page 3 and Previous is enabled');
    await page.click(T('hist-prev'));
    // The first click starts an asynchronous page change (Previous is disabled while it loads): wait for Page 2 AND an enabled Previous.
    ok(await waitFor(async () => (await pageLabel()).includes('Page 2 of') && (await prevReady())), 'the first Previous moves from Page 3 to Page 2 and Previous is enabled again');
    await page.click(T('hist-prev')); await sleep(1200);
    ok((await histRows())[0].ref === p1[0].ref, 'Previous returns to page 1');
    // filters and search are server requests that restart from page 1
    const nCanc = nOf('Cancelled'), nPart = nOf('Partly Collected'), nColl = nOf('Collected'), nPend = nOf('Pending');
    await page.click(T('hist-next')); await sleep(800);
    const b2 = ST.batchListCalls.length;
    await setNative(T('hist-status'), 'Cancelled'); await sleep(1300);
    const canc = await histRows();
    ok(ST.batchListCalls.slice(b2).some((c) => c.status === 'Cancelled' && c.page === '1') && canc.length === nCanc && canc.every((r) => r.status === 'CANCELLED' && !r.hasCancel && r.hasView && r.count === '0 of 2' && r.cur === '0.00' && r.orig === '1.00'), `status "Cancelled": sent to the server, back on page 1, ${nCanc} cancelled batches: CANCELLED badge, View only (no Cancel), count "0 of 2", current 0.00`, JSON.stringify(canc[0]));
    ok(await page.$$eval('[data-testid=hist-row]', (els) => els.every((e) => e.classList.contains('bk-row--cancelled'))), 'cancelled rows are visually marked');
    await setNative(T('hist-status'), 'Partly Collected'); await sleep(1300);
    ok((await histRows()).length === nPart && (await histRows()).every((r) => r.status === 'PARTLY COLLECTED' && !r.hasCancel), `status "Partly Collected": ${nPart} batches, none cancellable`);
    await setNative(T('hist-status'), 'Collected'); await sleep(1300);
    ok((await histRows()).length === nColl && (await histRows()).every((r) => r.status === 'COLLECTED' && !r.hasCancel), `status "Collected": ${nColl} batches, none cancellable`);
    await setNative(T('hist-status'), 'Pending'); await sleep(1300);
    ok((await text(T('hist-count'))).includes(`of ${nPend} batches`) && (await histRows()).every((r) => r.hasCancel), `status "Pending": ${nPend} batches, each with a Cancel action`, await text(T('hist-count')));
    await setNative(T('hist-status'), 'all'); await sleep(1300);
    // search: debounced, then one request that restarts from page 1
    const b3 = ST.batchListCalls.length;
    await page.focus(T('hist-search')); await page.keyboard.type('000007', { delay: 30 });
    await sleep(1500);
    const searchCalls = ST.batchListCalls.slice(b3).filter((c) => c.search);
    ok(searchCalls.length === 1 && searchCalls[0].search === '000007' && searchCalls[0].page === '1', 'typing a search sends ONE request after the pause (not one per keystroke), from page 1', JSON.stringify(searchCalls.map((c) => c.search)));
    ok((await histRows()).length === 1 && (await histRows())[0].ref.endsWith('000007'), 'the search result is what the server returned');
    await page.click(T('hist-clear')); await sleep(1500);
    // an older, slower answer must not overwrite a newer one
    ST.batchListFor = async (qs) => { if (qs.status === 'Collected') await sleep(2500); return ST.batchListFor2(qs); };
    ST.batchListFor2 = async (qs) => { const rowsF = meta.filter((m) => !qs.status || m.status === qs.status); const limit = Number(qs.limit || 25), pageNo = Number(qs.page || 1); return { items: rowsF.slice((pageNo - 1) * limit, pageNo * limit), total: rowsF.length, page: pageNo, limit, totalPages: Math.max(1, Math.ceil(rowsF.length / limit)) }; };
    await setNative(T('hist-status'), 'Collected'); await sleep(200);
    await setNative(T('hist-status'), 'Cancelled'); await sleep(3800);
    ok((await histRows()).length === nCanc && (await histRows()).every((r) => r.status === 'CANCELLED'), 'overlapping requests: the slower, older answer ("Collected") arrives last and does not overwrite the newer one ("Cancelled")');
    ST.batchListFor = null; ST.batchListFor2 = null;
    await shot(page, '12-history-many');
  }

  // =============================================================================================================== S11 React StrictMode (real Vite dev server)
  console.log('\n[S11] React StrictMode (development build: every effect runs twice)');
  const FE_DIR = process.env.FE_DIR;
  if (FE_DIR) {
    const { spawn } = require('child_process');
    const consoleBefore = ST.consoleErrors.length;
    const dev = spawn(process.execPath, [path.join(FE_DIR, 'node_modules/vite/bin/vite.js'), '--port', '5199', '--strictPort', '--host', 'localhost'], { cwd: FE_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let devOut = ''; dev.stdout.on('data', (d) => { devOut += d; }); dev.stderr.on('data', (d) => { devOut += d; });
    const ready = await waitFor(async () => devOut.includes('ready in'), 90000, 300);
    if (!ready) { ok(false, 'the Vite dev server (React StrictMode build) started', devOut.slice(-300)); } else {
      const dpage = await browser.newPage(); await setup(dpage);
      const { hs, list } = synth(100, 10, E2E_DATE, 'STR');
      ST.listFor = (d) => (d === E2E_DATE ? list : []);
      m0 = mark();
      await dpage.goto('http://localhost:5199/dashboard', { waitUntil: 'domcontentloaded', timeout: 180000 });
      await sleep(4000);
      await dpage.evaluate(() => { history.pushState({}, '', '/transaction/waste-collection'); window.dispatchEvent(new PopStateEvent('popstate')); });
      await waitFor(async () => (await dpage.$$eval('.wc-table tbody tr', (r) => r.length)) >= 100, 90000, 300);
      await sleep(2500);
      const strictReqs = hcfReqs(m0);
      const perHcf = {}; strictReqs.forEach((c) => { perHcf[c.path] = (perHcf[c.path] || 0) + 1; });
      const lists = calls(/GET \/waste-collections$/, m0).length;
      ok(strictReqs.length === 10 && Object.values(perHcf).every((v) => v === 1), `StrictMode (effects run twice, ${lists} list requests): still exactly one HCF request per distinct HCF (10 for 100 records)`, `${strictReqs.length} requests; lists ${lists}`);
      const strictRows = await dpage.$$eval('.wc-table tbody tr', (rs) => rs.map((r) => [r.querySelector('.wc-barcode-display').innerText, r.querySelector('.wc-hcf-code').innerText]));
      const exp = new Map(list.map((r) => [r.barcode, hs.find((h) => h.id === r.hcfId).hcfCode]));
      ok(strictRows.length === 100 && strictRows.every(([b, h]) => exp.get(b) === h), 'StrictMode: all 100 rows show the correct HCF');
      await dpage.close();
    }
    dev.kill();
    ST.listFor = null;
    const devNoise = ST.consoleErrors.splice(consoleBefore); // development-build messages are reported, not mixed into the production-build check below
    console.log(`   (info) console errors seen on the development build: ${devNoise.length}${devNoise.length ? ' -> ' + JSON.stringify(devNoise.slice(0, 3)).slice(0, 300) : ''}`);
  } else {
    console.log('   (skipped: FE_DIR not set)');
  }

  // =============================================================================================================== S8 mobile
  console.log('\n[S8] mobile Chrome (390 x 844, touch)');
  const mpage = await browser.newPage();
  await setup(mpage, { mobile: true });
  await gotoList(mpage);
  await toHistory(mpage);
  const hbox = await mpage.evaluate(() => {
    const f = document.querySelector('.bk-filters'), tabs = document.querySelector('.tx-subnav'), fr = f.getBoundingClientRect();
    const spill = [...f.querySelectorAll('input,select,button')].filter((e) => e.getBoundingClientRect().right > fr.right + 1).length;
    const tableBox = document.querySelector('.wc-table-container');
    return { sw: document.documentElement.scrollWidth, vw: innerWidth, create: !!document.querySelector('[data-testid=bulk-create]'), tabs: document.querySelectorAll('[data-testid^=tx-subnav-]').length, filterSpill: spill, tabsClipped: tabs.scrollWidth > tabs.clientWidth + 1, tableScrolls: tableBox.scrollWidth > tableBox.clientWidth, tableOverflowX: getComputedStyle(tableBox).overflowX };
  });
  ok(hbox.sw <= hbox.vw + 1 && hbox.create && hbox.tabs === 2 && hbox.filterSpill === 0 && !hbox.tabsClipped && hbox.tableOverflowX === 'auto', 'mobile: the history fits the screen: no filter control spills out of its card, the tabs are not clipped, the wide table scrolls inside its own container, and the Create button is there', JSON.stringify(hbox));
  await shot(mpage, '08-mobile-history');
  await mpage.$eval(T('bulk-create'), (a) => a.click()); await mpage.waitForSelector(T('bulk-workflow'), { timeout: 15000 });
  const box = await mpage.$eval('.bk-page-card', (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth }; });
  ok(box.l >= 0 && box.r <= box.vw + 1 && box.sw <= box.vw + 1, 'mobile: the modal fits the screen and the page does not scroll sideways', JSON.stringify(box));
  ok((await mpage.$eval(T('bulk-scan-input'), (e) => parseFloat(getComputedStyle(e).fontSize))) >= 16, 'mobile: the scan field uses 16px text (no zoom-in on focus)');
  await selectBatch(mpage);
  const mlist = await labels(2);
  for (const b of mlist) await scanAndWait(mpage, b);
  await setTotal(mpage, '1.01');
  ok(JSON.stringify(await allocs(mpage)) === JSON.stringify(['0.51', '0.50']), 'mobile: scanning and the allocation preview work (1.01 / 2 = 0.51 + 0.50)');
  const saveBox = await mpage.$eval(T('bulk-save'), (e) => { e.scrollIntoView(); const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, vw: innerWidth, vh: innerHeight }; });
  ok(saveBox.l >= 0 && saveBox.r <= saveBox.vw && saveBox.b <= saveBox.vh + 1, 'mobile: the Save button is fully on screen');
  await shot(mpage, '09-mobile-create');
  await mpage.click(T('bulk-save')); await mpage.waitForSelector(T('bulk-confirm')); await mpage.click(T('bulk-confirm-save'));
  ok(await waitFor(() => mpage.$(T('bulk-success')), 15000) && (await rowsOf(mlist)).length === 2, 'mobile: a batch saves end to end');
  await shot(mpage, '10-mobile-success');
  await mpage.$eval(T('bulk-view-batch'), (b) => b.click()); await waitFor(() => mpage.$(T('batch-detail')), 15000); await sleep(1200);
  const dbox = await mpage.evaluate(() => { const card = document.querySelector('.bk-page-card').getBoundingClientRect(); return { sw: document.documentElement.scrollWidth, vw: innerWidth, clipped: [...document.querySelectorAll('.bk-page-card .bk-btn')].filter((b) => b.getBoundingClientRect().right > card.right + 1 || b.getBoundingClientRect().left < card.left - 1).length, buttons: document.querySelectorAll('.bk-page-card .bk-btn').length }; });
  ok(dbox.sw <= dbox.vw + 1 && !!(await mpage.$(T('batch-records'))) && dbox.clipped === 0 && dbox.buttons >= 2, 'mobile: the batch detail page fits the screen and none of its buttons (Close, Cancel Batch) is clipped', JSON.stringify(dbox));
  await shot(mpage, '11-mobile-detail');
  await mpage.close();

  // =============================================================================================================== S9 console and network
  console.log('\n[S9] browser console and network');
  const expectedNoise = /Failed to load resource|net::ERR_|status of (4|5)\d\d/;
  // the harness boots on the Dashboard page, whose full API shape is not emulated: its own messages are not about these screens
  const realConsole = ST.consoleErrors.filter((t) => !expectedNoise.test(t) && !/^\[DashboardPage\]/.test(t) && !/^Error loading HCF: Error: HCF service error/.test(t)); // the last one is the deliberate failing-HCF scenario in S10
  ok(realConsole.length === 0 && ST.pageErrors.length === 0, 'no unexpected console errors and no uncaught page errors', JSON.stringify({ console: realConsole.slice(0, 5), page: ST.pageErrors.slice(0, 3) }));
  const validates = ST.calls.filter((c) => c.method === 'POST' && c.path === '/waste-collections/bulk/validate');
  let dupes = 0;
  for (let i = 1; i < validates.length; i++) if (JSON.stringify(validates[i].body) === JSON.stringify(validates[i - 1].body) && validates[i].t - validates[i - 1].t < 250) dupes++;
  ok(dupes === 0, `no duplicate validate requests (${validates.length} validate calls in this run, none repeated back-to-back)`);
  ok(ST.calls.filter((c) => c.path.startsWith('/waste-collections/bulk')).every((c) => /^(POST|GET)$/.test(c.method) && /^\/waste-collections\/bulk(\/validate|\/[0-9a-f-]{36}(\/cancel)?)?$/.test(c.path)) && ST.calls.every((c) => !c.auth || /^Bearer /.test(c.auth)), 'the screens use only the four bulk endpoints (plus the existing ones) and send the bearer token');
  const wcLoads = ST.calls.filter((c) => c.method === 'GET' && c.path === '/waste-collections').length;
  const hcfById = ST.calls.filter((c) => /^\/hcfs\/[0-9a-f-]+$/.test(c.path)).length;
  console.log(`   (info) the existing Waste Collection list issued ${hcfById} per-record HCF requests over ${wcLoads} list loads in this run`);

  // ----------------------------------------------------------------------------------------------------------------- integrity
  await browser.close(); await ds.destroy(); await masterDs.destroy();
  const marks = await q(`SELECT count(*)::int n FROM waste_collections WHERE notes LIKE '%[[BULK:%'`);
  const ident = (await q(`SELECT (SELECT count(*)::int FROM barcode_labels WHERE barcode_value LIKE 'P4L%') l, (SELECT count(*)::int FROM waste_collections WHERE barcode LIKE 'P4L%') c`))[0];
  console.log(`\ntest data created by this run (identifiable, none removed): labels LIKE 'P4L%' = ${ident.l}; collections with barcode LIKE 'P4L%' = ${ident.c}`);
  await raw.end(); await master.end();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n==== Bulk Collection browser tests: ${results.length - failed.length} passed, ${failed.length} failed of ${results.length} ====`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e.stack || e.message); process.exit(2); });
