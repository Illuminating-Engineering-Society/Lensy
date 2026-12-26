/**
 * Bookmark collections must not be a way to read the illuminance table.
 *
 * A collection accepts any application code, and saving one stores a copy of the
 * whole row (`snapshot_data`) so the bookmark survives a re-ingest. Until this
 * was fixed every route that echoed a saved item sent that copy back, plus the
 * live lux and footcandle columns: list the codes, save them in bulk, read the
 * collection — the full table in about a dozen requests, none of them metered.
 *
 * Driven through the Worker's own router with real ies_auth cookies over real
 * SQLite with every migration applied, so the SQL that runs is the SQL tested.
 */
import { describe, it, expect } from 'vitest';
import worker from './api';
import { buildAuthCookieValue } from '../lib/sso';
import { makePartnerTestDb } from '../lib/partner-test-db';

const ENC_KEY = 'test-session-encryption-key';
const SIG_KEY = 'test-cookie-signing-secret';
const OWNER = 'dana@firm.com';

// Values no other field could contain, so a leak is found wherever it hides.
const SECRETS = {
  Hor_Lux: 4137.25, Hor_Fc: 413.75, Ver_Lux: 9271.5, Ver_Fc: 927.25, Task_Lux: 8123.5, Task_Fc: 812.25,
  Hor_Cat: 'CAT-SECRET', Hor_Uniformity: 'UNIFORMITY-SECRET', Hor_Notes: 'NOTE-SECRET',
  General_Notes: 'GENERAL-SECRET', App_Notes: 'APPNOTE-SECRET', Lighting_Zone: 'ZONE-SECRET',
  Footnotes: 'FOOTNOTE-SECRET',
};
const applicationRow = (code, over = {}) => ({
  code, Standard: 'RP-9-23', Standard_Full: 'ANSI/IES RP-9-23', Table_Ref: 'Table B-7',
  Sub_Category: 'INTERIOR', App: 'Lobbies', App_s1: 'Reception', App_s2: 'Desk', Indoor_Outdoor: 'Indoor',
  Page_Number: 41, Active: 1, ...SECRETS, ...over,
});

const ITEM_KEYS = [
  'id', 'project_id', 'application_code', 'result_type', 'standard_id', 'resource_title', 'page_number',
  'library_url', 'application_name', 'reference_text', 'custom_notes', 'quantity', 'room_names',
  'overridden', 'override_hor_lux', 'override_ver_lux', 'override_reason', 'sort_order', 'added_at',
  'snapshot_data',
];
const DERIVED_KEYS = [
  'removedFromCorpus', 'reindexed', 'snapshotMissing',
  'cite_as', 'page_label', 'standard_current', 'buy_url', 'lighting_science',
];
const SNAPSHOT_KEYS = ['App', 'App_s1', 'App_s2', 'Standard', 'Standard_Full', 'Sub_Category'];

function makeEnv(extraRows = []) {
  const DB = makePartnerTestDb({
    standards: [
      { id: 'RP-9-23', full_designation: 'ANSI/IES RP-9-23', title: 'Lighting Hospitality Spaces', status: 'Active' },
      { id: 'RP-9-20', full_designation: 'ANSI/IES RP-9-20', title: 'Lighting Hospitality Spaces', status: 'Deprecated' },
    ],
    applications: [
      applicationRow('RP-9-23_1'),
      applicationRow('RP-9-23_2', { App: 'Corridors' }),
      applicationRow('RP-9-23_3', { Active: 0 }),
      applicationRow('RP-9-20_1', { Standard: 'RP-9-20' }),
      ...extraRows,
    ],
  });
  return {
    DB,
    ENVIRONMENT: 'production',
    LUCIUS_API_SECRET: 'staff-bearer-secret',
    SESSION_ENCRYPTION_KEY: ENC_KEY,
    COOKIE_SIGNING_SECRET: SIG_KEY,
    LENSY_LITE: 'on',
    LENSY_SESSION_CAP: 'off',
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
  };
}

async function cookieFor(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return `ies_auth=${await buildAuthCookieValue({
    sub: 'person-uuid-1234', email: OWNER, firstName: 'Dana', lastName: 'Ruiz',
    isMember: true, memberTier: 'Lighting Library Subscriber', roles: ['member'],
    iat: nowSec, exp: nowSec + 3600, sid: 'sid-1', ...overrides,
  }, ENC_KEY, SIG_KEY)}`;
}

async function call(env, method, path, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie !== null) headers.Cookie = cookie || await cookieFor();
  const res = await worker.fetch(new Request(`https://lens.ies.org${path}`, {
    method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }), env, { waitUntil() {} });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, body: parsed, text };
}

/** A collection holding one item of every shape that ever carried a row. */
async function filledCollection(env) {
  const created = await call(env, 'POST', '/api/projects', { name: 'Hotel' });
  expect(created.status).toBe(201);
  const id = created.body.project.id;
  const saved = await call(env, 'POST', `/api/projects/${id}/applications`, [
    { application_code: 'RP-9-23_1' },                                                          // legacy, bare code
    { result_type: 'tables', resource_title: 'RP-9, p. 41', application_code: 'RP-9-23_2', standard_id: 'RP-9-23', page_number: 41 },
    { result_type: 'body', resource_title: 'RP-9, p. 12', application_code: 'RP-9-23_9', page_number: 12 },
  ]);
  expect(saved.status).toBe(201);
  // 'body' with a real row code: no snapshot is stored, but the live join matches.
  env.DB.rows("UPDATE project_applications SET application_code = 'RP-9-23_3' WHERE result_type = 'body'");
  return id;
}

function expectNoValues(text, where) {
  for (const [column, value] of Object.entries(SECRETS)) {
    expect(text, `${where}: ${column}`).not.toContain(`${column}"`);
    expect(text, `${where}: ${column} value`).not.toContain(String(value));
  }
}

function expectReaderItem(item, where) {
  const allowed = new Set([...ITEM_KEYS, ...DERIVED_KEYS]);
  expect(Object.keys(item).filter(k => !allowed.has(k)), where).toEqual([]);
  for (const key of ITEM_KEYS) expect(item, where).toHaveProperty(key);
  if (item.snapshot_data !== null) {
    // Still a JSON STRING: bookmarks.html calls JSON.parse on it.
    expect(typeof item.snapshot_data, where).toBe('string');
    expect(Object.keys(JSON.parse(item.snapshot_data)).sort(), where).toEqual(SNAPSHOT_KEYS);
  }
}

describe('reading a collection back never returns illuminance data', () => {
  it('on GET, both exports, the collection PATCH and the item PATCH', async () => {
    const env = makeEnv();
    const id = await filledCollection(env);
    for (const [method, path, body] of [
      ['GET', `/api/projects/${id}`],
      ['GET', `/api/projects/${id}/export?format=json`],
      ['GET', `/api/projects/${id}/export?format=xlsx`],
      ['PATCH', `/api/projects/${id}`, { notes: 'n' }],
    ]) {
      const res = await call(env, method, path, body);
      expect(res.status, path).toBe(200);
      expect(res.body.applications, path).toHaveLength(3);
      res.body.applications.forEach(item => expectReaderItem(item, path));
      expectNoValues(res.text, path);
      expect(res.body.applications.map(a => a.snapshot_data === null), path).toEqual([false, false, true]);
    }
    for (const { id: itemId } of env.DB.rows('SELECT id FROM project_applications')) {
      const res = await call(env, 'PATCH', `/api/projects/${id}/applications/${itemId}`, { custom_notes: 'mine' });
      expect(res.status).toBe(200);
      expect(res.body.application.custom_notes).toBe('mine');
      expectReaderItem(res.body.application, 'item PATCH');
      expectNoValues(res.text, 'item PATCH');
    }
  });

  it('on the CSV, the public share link, its CSV, a claimed copy and saved-status', async () => {
    const env = makeEnv();
    const id = await filledCollection(env);
    const token = (await call(env, 'POST', `/api/projects/${id}/share`)).body.share_token;
    const claimed = await call(env, 'POST', `/api/projects/shared/${token}/claim`, {});
    expect(claimed.status).toBe(201);
    for (const [path, cookie] of [
      [`/api/projects/${id}/csv`],
      [`/api/projects/shared/${token}`, null],
      [`/api/projects/shared/${token}/csv`, null],
      [`/api/projects/${claimed.body.collection_id}`],
    ]) {
      const res = await call(env, 'GET', path, undefined, cookie);
      expect(res.status, path).toBe(200);
      expectNoValues(res.text, path);
    }
    const status = await call(env, 'POST', '/api/projects/saved-status', {
      items: [{ result_type: 'tables', resource_title: 'x', application_code: 'RP-9-23_1' }],
    });
    expect(status.body).toEqual({ saved: [true] });
  });

  it('in the email Lens sends, and to a stranger or a re-tiered reader by any other route', async () => {
    const env = makeEnv();
    const mails = [];
    env.SEND_EMAIL = { send: async m => { mails.push(m); } };
    const id = await filledCollection(env);
    const sent = await call(env, 'POST', `/api/projects/${id}/email`, { to: 'lee@firm.com' });
    expect(sent.body.sent).toBe(true);
    expect(mails).toHaveLength(1);
    expectNoValues(JSON.stringify(mails), 'email');
    const stranger = await cookieFor({ email: 'lee@firm.com', sub: 'other' });
    for (const path of [`/api/projects/${id}`, `/api/projects/${id}/export`, `/api/projects/${id}/csv`]) {
      expect((await call(env, 'GET', path, undefined, stranger)).status, path).toBe(404);
    }
    expectNoValues((await call(env, 'GET', '/api/projects')).text, 'list');
  });

  it('and a share link does not name its owner to a visitor without an account', async () => {
    const env = makeEnv();
    const id = (await call(env, 'POST', '/api/projects', { name: 'Hotel', client_name: 'Acme', notes: 'n', location: 'Oslo' })).body.project.id;
    const token = (await call(env, 'POST', `/api/projects/${id}/share`)).body.share_token;
    const res = await call(env, 'GET', `/api/projects/shared/${token}`, undefined, null);
    expect(res.body.collection).toMatchObject({ id, name: 'Hotel', client_name: 'Acme', notes: 'n', location: 'Oslo' });
    expect(res.body.collection.created_at).toBeTruthy();
    expect(res.text).not.toContain(OWNER);
    expect(res.body.collection).not.toHaveProperty('owner_email');
    expect(res.body.collection).not.toHaveProperty('user_id');
  });

  it('for a former subscriber, who may still open what they saved', async () => {
    const env = makeEnv();
    const id = await filledCollection(env);
    const lapsed = await cookieFor({ memberTier: 'Individual' });
    const res = await call(env, 'GET', `/api/projects/${id}`, undefined, lapsed);
    expect(res.status).toBe(200);
    expect(res.body.applications).toHaveLength(3);
    expectNoValues(res.text, 'lapsed');
    expect((await call(env, 'POST', `/api/projects/${id}/applications`, [], lapsed)).status).toBe(403);
  });
});

describe('what the Bookmarks page needs still arrives', () => {
  it('names a legacy item from its snapshot, and cites the table the full snapshot records', async () => {
    const env = makeEnv();
    const id = await filledCollection(env);
    const [legacy] = (await call(env, 'GET', `/api/projects/${id}`)).body.applications;
    expect(JSON.parse(legacy.snapshot_data)).toEqual({
      Standard: 'RP-9-23', Standard_Full: 'ANSI/IES RP-9-23', Sub_Category: 'INTERIOR',
      App: 'Lobbies', App_s1: 'Reception', App_s2: 'Desk',
    });
    // Table_Ref is not sent, but "Cite as" was built from it before the cut.
    expect(legacy.cite_as.text).toContain('Table B-7');
    expect(legacy).toMatchObject({ removedFromCorpus: false, reindexed: false, standard_id: 'RP-9-23', standard_current: true });
  });

  it('still flags a re-numbered and a removed row, from the full snapshot', async () => {
    const env = makeEnv();
    const id = await filledCollection(env);
    env.DB.rows("UPDATE applications SET App_s1 = 'Elsewhere' WHERE code = 'RP-9-23_1'");
    env.DB.rows("DELETE FROM applications WHERE code = 'RP-9-23_2'");
    const items = (await call(env, 'GET', `/api/projects/${id}`)).body.applications;
    expect(items[0]).toMatchObject({ removedFromCorpus: false, reindexed: true });
    expect(items[1]).toMatchObject({ removedFromCorpus: true, reindexed: false });
    expect(JSON.parse(items[0].snapshot_data).App_s1).toBe('Reception');
  });

  it('keeps the stored snapshot whole', async () => {
    const env = makeEnv();
    await filledCollection(env);
    const [row] = env.DB.rows("SELECT snapshot_data FROM project_applications WHERE application_code = 'RP-9-23_1'");
    expect(JSON.parse(row.snapshot_data)).toMatchObject(SECRETS);
  });
});

describe('saving is bounded', () => {
  const many = (n, from = 0) => Array.from({ length: n }, (_, i) => ({
    result_type: 'tables', resource_title: `Row ${from + i}`, application_code: `BULK_${from + i}`,
  }));
  const newCollection = async env => (await call(env, 'POST', '/api/projects', { name: 'Bulk' })).body.project.id;

  it('takes a whole page of search results at once, in a handful of reads', async () => {
    const env = makeEnv(Array.from({ length: 200 }, (_, i) => applicationRow(`BULK_${i}`)));
    const id = await newCollection(env);
    env.DB.queries.length = 0;
    const res = await call(env, 'POST', `/api/projects/${id}/applications`, many(200));
    expect(res.status).toBe(201);
    expect(new Set(res.body.inserted_ids).size).toBe(200);
    const writes = env.DB.queries.filter(q => /INSERT INTO project_applications/.test(q.sql));
    expect(writes).toHaveLength(200);
    expect(env.DB.queries.length - writes.length).toBeLessThan(12);
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM project_applications WHERE snapshot_data IS NOT NULL')[0].n).toBe(200);
  });

  it('refuses more than that in one request, writing nothing', async () => {
    const env = makeEnv();
    const id = await newCollection(env);
    const res = await call(env, 'POST', `/api/projects/${id}/applications`, many(251));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('too_many_items');
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM project_applications')[0].n).toBe(0);
  });

  it('refuses to grow a full collection, by saving or by merging, but still answers a duplicate', async () => {
    const env = makeEnv();
    const id = await newCollection(env);
    for (let from = 0; from < 1000; from += 200) {
      expect((await call(env, 'POST', `/api/projects/${id}/applications`, many(200, from))).status).toBe(201);
    }
    const full = await call(env, 'POST', `/api/projects/${id}/applications`, many(1, 1000));
    expect(full.status).toBe(409);
    expect(full.body.code).toBe('collection_full');
    expect((await call(env, 'POST', `/api/projects/${id}/applications`, many(1))).body.skipped).toHaveLength(1);

    const source = await newCollection(env);
    await call(env, 'POST', `/api/projects/${source}/applications`, many(1, 5000));
    const token = (await call(env, 'POST', `/api/projects/${source}/share`)).body.share_token;
    const merged = await call(env, 'POST', `/api/projects/shared/${token}/claim`, { mode: 'merge', target_id: id });
    expect(merged.status).toBe(409);
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM project_applications WHERE project_id = ?', id)[0].n).toBe(1000);
  });

  it('refuses a 501st collection, created or claimed, for that account only', async () => {
    const env = makeEnv();
    const id = await newCollection(env);
    const token = (await call(env, 'POST', `/api/projects/${id}/share`)).body.share_token;
    for (let i = 1; i < 500; i++) env.DB.insert('projects', { user_id: 1, owner_email: OWNER, name: `C${i}` });
    const created = await call(env, 'POST', '/api/projects', { name: 'One more' });
    expect(created.status).toBe(409);
    expect(created.body.code).toBe('collection_limit_reached');
    expect((await call(env, 'POST', `/api/projects/shared/${token}/claim`, {})).status).toBe(409);
    const other = await cookieFor({ email: 'lee@firm.com', sub: 'other' });
    expect((await call(env, 'POST', '/api/projects', { name: 'Theirs' }, other)).status).toBe(201);
  });

  it('copies no row that is not current: a bare code is rejected, a citation is kept without a snapshot', async () => {
    const env = makeEnv();
    const id = await newCollection(env);
    const bare = await call(env, 'POST', `/api/projects/${id}/applications`, [
      { application_code: 'RP-9-23_3' }, { application_code: 'RP-9-20_1' }, { application_code: 'NOPE_1' }, {}, null,
    ]);
    expect(bare.status).toBe(200);
    expect(bare.body.inserted_ids).toEqual([]);
    expect(bare.body.rejected).toHaveLength(5);

    const cited = await call(env, 'POST', `/api/projects/${id}/applications`, [
      { result_type: 'tables', resource_title: 'RP-9-20, p. 3', application_code: 'RP-9-20_1' },
    ]);
    expect(cited.status).toBe(201);
    expect(env.DB.rows('SELECT snapshot_data FROM project_applications')).toEqual([{ snapshot_data: null }]);
  });

  it('saves the same item once within a request, and answers bad JSON with 400', async () => {
    const env = makeEnv();
    const id = await newCollection(env);
    const res = await call(env, 'POST', `/api/projects/${id}/applications`, [
      { application_code: 'RP-9-23_1' }, { application_code: 'RP-9-23_1' },
    ]);
    expect(res.body.inserted_ids).toHaveLength(1);
    expect(res.body.skipped).toMatchObject([{ application_code: 'RP-9-23_1', id: res.body.inserted_ids[0] }]);
    expect((await call(env, 'POST', `/api/projects/${id}/applications`, '{oops')).status).toBe(400);
  });
});

describe('removing a saved item', () => {
  it('works by the application code the Bookmarks page sends, and by item id, in that collection only', async () => {
    const env = makeEnv();
    const id = await filledCollection(env);
    const other = await filledCollection(env);
    const count = p => env.DB.rows('SELECT COUNT(*) AS n FROM project_applications WHERE project_id = ?', p)[0].n;
    await call(env, 'POST', `/api/projects/${id}/applications`, [{ result_type: 'body', resource_title: 'RP-8, p. 3', standard_id: 'RP-8-25', page_number: 3 }]);
    const items = env.DB.rows('SELECT id, application_code FROM project_applications WHERE project_id = ? ORDER BY id', id);
    expect(items).toHaveLength(4);
    // A real code, and a synthetic one that needs URL encoding.
    for (const item of [items[0], items[3]]) {
      await call(env, 'DELETE', `/api/projects/${id}/applications/${encodeURIComponent(item.application_code)}`);
    }
    expect(count(id)).toBe(2);
    await call(env, 'DELETE', `/api/projects/${id}/applications/${items[1].id}`);
    expect(count(id)).toBe(1);
    expect(count(other)).toBe(3);
  });
});
