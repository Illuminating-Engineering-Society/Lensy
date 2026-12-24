import { describe, it, expect, vi } from 'vitest';
import { handlePartnersAdmin } from './partners-admin';
import { makePartnerTestDb } from '../lib/partner-test-db.js';

// The staff console of the Partner API, on real SQLite. The admin gate is the
// real one: like the other admin tests it is passed with a bearer while no
// secret is configured. Only the cookie identity is stubbed, for the audit actor.

const sso = vi.hoisted(() => ({ state: { state: 'anonymous' } }));
vi.mock('../lib/sso', async importOriginal => ({
  ...(await importOriginal()),
  getSsoState: async () => sso.state,
}));

const NOW = Date.parse('2026-12-15T12:00:00Z') / 1000;
const TODAY = '2026-12-15';

const STANDARDS = [
  { id: 'RP-1-20', status: 'Active', collection: 'Practice · Lighting Science Collection' },
  { id: 'RP-8-25', status: 'Active', collection: 'Roadway' },
  { id: 'RP-8-18', status: 'Deprecated', collection: 'Roadway' },
];

function makeEnv(opts = {}, over = {}) {
  return { DB: makePartnerTestDb({ standards: STANDARDS, ...opts }), ...over };
}

async function call(env, path, { method = 'GET', body, headers = { Authorization: 'Bearer test' }, raw, now = NOW } = {}) {
  const request = new Request(`http://localhost/api/admin/partners${path}`, {
    method, headers,
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handlePartnersAdmin(request, env, new URL(request.url), now);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, data, text, res };
}

async function create(env, body = {}) {
  const r = await call(env, '', { method: 'POST', body: { name: 'Acme Lighting', ...body } });
  expect(r.status).toBe(201);
  return r.data.partner;
}

function disclose(env, partnerId, over = {}) {
  env.DB.insert('partner_disclosures', {
    partner_id: partnerId, kind: 'illuminance', record_key: 'k1', record_id: `rec_${over.record_key ?? 'k1'}`,
    standard_id: 'RP-1-20', units: 1, first_seen_day: TODAY, last_seen_day: TODAY, ...over,
  });
}

describe('gate', () => {
  it('refuses a wrong bearer and a request with neither bearer nor session', async () => {
    const env = makeEnv({}, { LUCIUS_API_SECRET: 'right' });
    expect((await call(env, '', { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await call(env, '', { headers: {} })).status).toBe(401);
    expect(env.DB.queries).toHaveLength(0);
  });
});

describe('create, get, patch', () => {
  it('creates from a preset without leaking the salt', async () => {
    const env = makeEnv();
    const p = await create(env, { preset: 'standard', scopes: ['illuminance', 'catalog'] });
    expect(p).toMatchObject({ preset: 'standard', illumDailyNew: 40, scopes: ['catalog', 'illuminance'], createdBy: 'staff-bearer' });
    expect(p).not.toHaveProperty('idSalt');
    const got = await call(env, `/${p.id}`);
    expect(got.data.partner.id).toBe(p.id);
    expect(got.data.keys).toEqual([]);
    expect(got.data.budgets.illuminance.daily).toEqual({ used: 0, cap: 40, remaining: 40 });
    expect(got.text).not.toContain('idSalt');
  });

  it('answers 422 / 409 / 400 for bad input, never 403', async () => {
    const env = makeEnv();
    const post = body => call(env, '', { method: 'POST', body });
    expect((await post({})).status).toBe(422);
    expect((await post({ name: 'A', scopes: ['everything'] })).data.field).toBe('scopes');
    expect((await post({ name: 'A', status: 'active' })).status).toBe(422);
    expect((await post({ name: 'A', standardsAllowlist: ['NOPE-1'] })).data.field).toBe('standardsAllowlist');
    expect((await post({ name: 'A', collections: ['Nothing'] })).data.field).toBe('collections');
    expect((await call(env, '', { method: 'POST', raw: '{' })).status).toBe(400);
    await create(env);
    expect((await post({ name: 'Acme Lighting' })).status).toBe(409);
    expect(env.DB.rows('SELECT * FROM partners')).toHaveLength(1);
  });

  it('stores the catalogue spelling of a licence and warns about what will not be served', async () => {
    const env = makeEnv();
    const r = await call(env, '', {
      method: 'POST',
      body: { name: 'A', standardsAllowlist: ['rp-1-20', 'RP-8-18'], collections: ['lighting science collection'] },
    });
    expect(r.data.partner.standardsAllowlist).toEqual(['RP-1-20', 'RP-8-18']);
    expect(r.data.partner.collections).toEqual(['Lighting Science Collection']);
    expect(r.data.warnings.join(' ')).toContain('RP-8-18 is not a current standard');
  });

  it('warns when another partner shares the contact-email domain', async () => {
    const env = makeEnv();
    await create(env, { contactEmail: 'a@acme.example' });
    const r = await call(env, '', { method: 'POST', body: { name: 'Acme Two', contactEmail: 'b@ACME.example' } });
    expect(r.status).toBe(201);
    expect(r.data.warnings[0]).toContain('Acme Lighting');
  });

  it('patches limits and audits before and after', async () => {
    const env = makeEnv();
    const p = await create(env);
    const r = await call(env, `/${p.id}`, { method: 'PATCH', body: { illumDailyNew: 99 } });
    expect(r.data.partner).toMatchObject({ illumDailyNew: 99, preset: 'custom' });
    const audit = (await call(env, `/${p.id}/audit`)).data.audit;
    expect(audit[0]).toMatchObject({ action: 'partner.update', actor: 'staff-bearer' });
    expect(audit[0].detail.changes.illum_daily_new).toEqual({ from: 15, to: 99 });
    expect((await call(env, `/${p.id}`, { method: 'PATCH', body: { slug: 'x' } })).status).toBe(422);
    expect((await call(env, `/${p.id}`, { method: 'PATCH', body: { ipAllowlist: ['300.1.1.1'] } })).status).toBe(422);
    expect((await call(env, '/ptn_missing')).status).toBe(404);
  });

  it('records the signed-in admin as the actor for a cookie write', async () => {
    const env = makeEnv();
    const p = await create(env);
    sso.state = { state: 'ok', user: { email: 'admin@ies.example' } };
    // The dashboard sends no Authorization header; stub the gate so that the
    // request reaches the actor lookup the way a cookie-carrying one would.
    const session = await import('./session');
    const gate = vi.spyOn(session, 'requireAdminAccess').mockResolvedValue(null);
    try {
      await call(env, `/${p.id}/suspend`, { method: 'POST', body: { reason: 'review' }, headers: {} });
    } finally {
      gate.mockRestore();
      sso.state = { state: 'anonymous' };
    }
    expect(env.DB.rows('SELECT suspended_by FROM partners')[0].suspended_by).toBe('admin@ies.example');
  });
});

describe('access', () => {
  it('suspends with a reason, keeps the first one, and resumes', async () => {
    const env = makeEnv();
    const p = await create(env);
    const post = (action, body) => call(env, `/${p.id}/${action}`, { method: 'POST', body });
    expect((await post('suspend', {})).status).toBe(422);
    expect((await post('suspend', { reason: 'unpaid' })).data).toMatchObject({ changed: true, partner: { status: 'suspended' } });
    expect((await post('suspend', { reason: 'again' })).data).toMatchObject({ changed: false, partner: { suspendedReason: 'unpaid' } });
    expect((await post('resume')).data.partner.status).toBe('active');
  });

  it('shows a token once and never stores it', async () => {
    const env = makeEnv();
    const p = await create(env);
    const r = await call(env, `/${p.id}/keys`, { method: 'POST', body: { label: 'prod', expires_in_days: 30 } });
    expect(r.status).toBe(201);
    expect(r.res.headers.get('cache-control')).toBe('no-store');
    expect(r.data.token).toMatch(/^lens_sk_live_/);
    expect(r.data.key.expiresAt).toBe(NOW + 30 * 86400);
    const stored = JSON.stringify([env.DB.rows('SELECT * FROM partner_keys'), env.DB.rows('SELECT * FROM partner_audit')]);
    expect(stored).not.toContain(r.data.token);
    const later = await call(env, `/${p.id}`);
    expect(later.text).not.toContain(r.data.token);
    expect(later.text).not.toContain('key_hash');

    const revoke = keyId => call(env, `/${p.id}/keys/${keyId}/revoke`, { method: 'POST' });
    expect((await revoke(r.data.key.id)).data.key.status).toBe('revoked');
    expect((await revoke('aaaaaaaaaa')).status).toBe(404);
    expect((await call(env, `/${p.id}/keys`, { method: 'POST', body: { expires_in_days: 0 } })).status).toBe(422);
    expect((await call(env, `/${p.id}/keys`, { method: 'POST', body: { expiry: 1 } })).status).toBe(400);
  });

  it('resets coverage only with a reason', async () => {
    const env = makeEnv();
    const p = await create(env);
    const reset = body => call(env, `/${p.id}/coverage-reset`, { method: 'POST', body, now: NOW + 86400 });
    expect((await reset({})).status).toBe(422);
    expect((await reset({ reason: 'renewal' })).data.partner.coverageSince).toBe('2026-12-16');
    expect(env.DB.rows("SELECT * FROM partner_audit WHERE action = 'partner.coverage_reset'")).toHaveLength(1);
  });
});

describe('monitoring', () => {
  async function seeded() {
    const env = makeEnv({
      applications: Array.from({ length: 4 }, (_, i) => ({ code: `A${i}`, Standard: 'RP-1-20', Active: 1 })),
    });
    const p = await create(env, { agreementRef: 'AG-7' });
    env.DB.insert('partner_usage_daily', {
      partner_id: p.id, day: TODAY, endpoint: 'POST /illuminance/search', requests: 5, errors: 1, results: 6, new_records: 2, new_units: 3, withheld: 2,
    });
    env.DB.insert('partner_usage_daily', { partner_id: p.id, day: '2026-12-01', endpoint: 'GET /me', requests: 2 });
    env.DB.insert('partner_usage_standard_daily', {
      partner_id: p.id, day: TODAY, standard_id: 'RP-1-20', kind: 'illuminance', returns: 6, new_records: 2, new_units: 3,
    });
    disclose(env, p.id, { record_key: 'k1', units: 2 }); // a limit pair: 2 records, 3 units in all
    disclose(env, p.id, { record_key: 'k2' });
    env.DB.insert('partner_requests', {
      id: 'req_1', ts: NOW - 60, day: TODAY, partner_id: p.id, key_id: 'k', endpoint: 'GET /me', method: 'GET',
      status: 200, filters: '{"standard_id":"RP-1-20"}',
    });
    env.DB.insert('partner_alerts', {
      partner_id: p.id, day: TODAY, kind: 'budget_80:illuminance', severity: 'warn', detail: '{}', created_at: NOW,
    });
    return { env, p };
  }

  it('lists partners with traffic, budget percentages and open alerts', async () => {
    const { env } = await seeded();
    const r = await call(env, '');
    expect(r.data.partners[0]).toMatchObject({
      requestsToday: 5, requestsMonth: 7, activeKeys: 0, lastCallAt: NOW - 60, openAlerts: 1,
      budgetPct: { illuminance: { daily: 20, rolling30d: 5, coverage: 3 } },
    });
  });

  it('finds each last call by index, not by reading the request log', async () => {
    const { env } = await seeded();
    env.DB.queries.length = 0;
    await call(env, '');
    const { sql, params } = env.DB.queries.find(q => /MAX\(ts\)/.test(q.sql));
    const plan = env.DB.rows(`EXPLAIN QUERY PLAN ${sql}`, ...params).map(p => p.detail).join('\n');
    expect(plan).toMatch(/idx_partner_requests_partner_ts \(partner_id=\?\)/);
  });

  it('returns usage, the request log and coverage', async () => {
    const { env, p } = await seeded();
    const usage = (await call(env, `/${p.id}/usage?days=7`)).data;
    expect(usage.days).toHaveLength(1);
    expect(usage.by_standard).toEqual([{ standard_id: 'RP-1-20', kind: 'illuminance', returns: 6, new_records: 2 }]);
    const requests = (await call(env, `/${p.id}/requests?limit=9999`)).data.requests;
    expect(requests[0].filters).toEqual({ standard_id: 'RP-1-20' });
    expect(env.DB.queries.at(-1).params.at(-1)).toBe(200);
    const coverage = (await call(env, `/${p.id}/coverage`)).data;
    expect(coverage.illuminance.standards).toEqual([
      { standardId: 'RP-1-20', used: 3, cap: 10, remaining: 7, activeRows: 4 },
    ]);
  });

  it('describes alerts in words and acknowledges once', async () => {
    const { env } = await seeded();
    const [alert] = (await call(env, '/alerts?status=open')).data.alerts;
    expect(alert).toMatchObject({ partnerName: 'Acme Lighting', title: '80% of a budget for illuminance values used' });
    const ack = () => call(env, `/alerts/${alert.id}/ack`, { method: 'POST', now: NOW + 5 });
    expect((await ack()).data.alert.acknowledgedBy).toBe('staff-bearer');
    expect((await ack()).status).toBe(200);
    expect(env.DB.rows("SELECT * FROM partner_audit WHERE action = 'alert.ack'")).toHaveLength(1);
    expect((await call(env, '/alerts?status=open')).data.alerts).toHaveLength(0);
    expect((await call(env, '/alerts/999/ack', { method: 'POST' })).status).toBe(404);
  });

  it('bills one formula-safe row per partner for a month', async () => {
    const { env, p } = await seeded();
    await create(env, { name: '=HYPERLINK("x")', slug: 'sneaky' });
    await call(env, `/${p.id}/suspend`, { method: 'POST', body: { reason: '+audit' } });
    // A reset in January must not empty December's coverage figure.
    await call(env, `/${p.id}/coverage-reset`, {
      method: 'POST', body: { reason: 'renewal' }, now: Date.parse('2027-01-05T00:00:00Z') / 1000,
    });
    const r = await call(env, '/statement.csv?month=2026-12');
    expect(r.res.headers.get('content-type')).toContain('text/csv');
    const [header, ...lines] = r.text.split('\r\n');
    expect(lines).toHaveLength(2);
    expect(r.text).toContain('"\'=HYPERLINK(""x"")"');
    const columns = header.split(',');
    const cells = lines.find(l => l.includes('Acme')).slice(1, -1).split('","');
    const row = Object.fromEntries(columns.map((c, i) => [c, cells[i]]));
    expect(row).toMatchObject({
      agreement_ref: 'AG-7', period: '2026-12', requests: '7', errors: '1', withheld: '2',
      requests_by_endpoint: 'GET /me: 2; POST /illuminance/search: 5',
      illuminance_new_records: '2', illuminance_new_units: '3', illuminance_repeat_records: '4',
      illuminance_coverage_units: '3', illuminance_coverage_pct: '3', suspensions: '1',
      suspension_detail: '2026-12-15 by staff-bearer: +audit',
    });
    expect((await call(env, '/statement.csv?month=2026-13')).status).toBe(400);
    expect((await call(env, '/statement.csv')).status).toBe(400);
  });
});

describe('the public switch', () => {
  it.each([['on', true], ['off', false], [undefined, false]])('reports PARTNER_API=%j', async (value, enabled) => {
    expect((await call(makeEnv({}, { PARTNER_API: value }), '')).data.apiEnabled).toBe(enabled);
  });
});

describe('failures', () => {
  it('degrades before migration 0034', async () => {
    const env = makeEnv({ migrated: false });
    expect((await call(env, '')).data).toEqual({ migration_required: true, apiEnabled: false, partners: [] });
    expect((await call(env, '/alerts')).data).toEqual({ migration_required: true, alerts: [] });
    const write = await call(env, '', { method: 'POST', body: { name: 'A' } });
    expect(write.status).toBe(409);
    expect(write.data.migration_required).toBe(true);
    expect((await call(env, '/ptn_x/suspend', { method: 'POST', body: { reason: 'r' } })).status).toBe(409);
  });

  it('never returns a database error message', async () => {
    const env = makeEnv();
    env.DB.failWith('secret table detail');
    const r = await call(env, '');
    expect(r.status).toBe(500);
    expect(r.text).not.toContain('secret');
  });
});
