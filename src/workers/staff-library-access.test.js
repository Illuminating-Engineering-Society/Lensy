import { describe, it, expect } from 'vitest';
import { handleStaffLibraryAccess, purchasesForEmails } from './staff-library-access';

// GET /api/staff/library-access (2026-12): one person's comps AND webstore
// purchases for Light Room's Individuals page. Dan: "all access grants on the
// same page. Individual subscriptions, assigned Sustaining Organization
// subscriptions, Leases, comps." Same read-only bearer as /api/staff/comps.

const TODAY = '2026-12-17';

const CATALOG = [
  { id: 'RP-8-25+E2', full_designation: 'ANSI/IES RP-8-25+E2', title: 'Recommended Practice: Lighting Roadway and Parking Facilities' },
  { id: 'LM-63-19', full_designation: 'ANSI/IES LM-63-19', title: 'LM-63-19' },
];

const purchase = (over = {}) => ({
  id: 10, email: 'student@example.edu', name: 'Dana Ruiz', product_name: 'RP-8-25 3-Year Lease',
  surecart_order_number: '1042', kind: 'lease', standard_id: 'RP-8-25+E2',
  start_date: '2026-11-01', end_date: '2029-10-31', status: 'active', revoked_reason: null,
  authies_applied_at: '2026-11-01 10:00:02', live_mode: 1, created_at: '2026-11-01 10:00:00',
  ...over,
});

const grant = (over = {}) => ({
  id: 1, created_at: '2026-11-09 15:00:00', email: 'student@example.edu', name: 'Dana Ruiz',
  standard_ids: '["RP-8-25+E2"]', start_date: '2026-11-09', end_date: '2027-02-07',
  created_by: 'staff@ies.org', notes: 'Lighting 201, Fall 2026', status: 'active',
  vitrium_applied_at: '2026-11-09 15:00:02', scope: 'documents',
  ...over,
});

function makeEnv({ grants = [], purchases = [], secret = 's3cret', throwOn = null } = {}) {
  const calls = [];
  const route = (sql, bindings) => {
    if (throwOn && sql.includes(`FROM ${throwOn}`)) throw new Error(`no such table: ${throwOn}`);
    if (/FROM comp_access_grants/.test(sql)) return grants.filter(g => bindings.includes(g.email));
    if (/FROM purchases/.test(sql)) {
      // The same filters the SQL applies.
      return purchases.filter(p => bindings.includes(p.email)
        && ['lease', 'subscription'].includes(p.kind)
        && ['active', 'revoked'].includes(p.status));
    }
    if (/FROM standards/.test(sql)) {
      const wanted = bindings.map(b => String(b).toLowerCase());
      return CATALOG.filter(c => wanted.includes(c.id.toLowerCase()));
    }
    throw new Error(`unrouted SQL: ${sql}`);
  };
  return {
    calls,
    STAFF_COMPS_API_SECRET: secret,
    DB: {
      prepare(sql) {
        let bound = [];
        const stmt = {
          bind(...b) { bound = b; calls.push({ sql, bindings: b }); return stmt; },
          async all() { return { results: route(sql, bound) }; },
        };
        return stmt;
      },
    },
  };
}

function req(query = 'email=Student@Example.edu', token = 's3cret') {
  const url = new URL(`https://lens.ies.org/api/staff/library-access?${query}`);
  const headers = token === null ? {} : { Authorization: `Bearer ${token}` };
  return [new Request(url, { headers }), url];
}

describe('GET /api/staff/library-access', () => {
  it('404s while the secret is unset, 401s on a missing or wrong bearer', async () => {
    const [r, u] = req();
    expect((await handleStaffLibraryAccess(r, makeEnv({ secret: '' }), u)).status).toBe(404);
    for (const token of [null, 'nope']) {
      const [r2, u2] = req(undefined, token);
      expect((await handleStaffLibraryAccess(r2, makeEnv(), u2)).status).toBe(401);
    }
  });

  it('takes the same query as /api/staff/comps', async () => {
    for (const query of ['', 'email=not-an-email']) {
      const [r, u] = req(query);
      expect((await handleStaffLibraryAccess(r, makeEnv(), u)).status).toBe(400);
    }
    const many = Array.from({ length: 11 }, (_, i) => `email=p${i}@example.org`).join('&');
    const [r, u] = req(many);
    const res = await handleStaffLibraryAccess(r, makeEnv(), u);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('too_many_emails');
  });

  it('answers comps and purchases together, never cached', async () => {
    const env = makeEnv({
      grants: [grant()],
      purchases: [purchase(), purchase({ id: 11, email: 'dana@firm.com', kind: 'subscription', standard_id: null, product_name: 'Lighting Library Full Access', end_date: '2027-10-31' })],
    });
    const [r, u] = req('email=student@example.edu,dana@firm.com&history=1');
    const res = await handleStaffLibraryAccess(r, env, u);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body.emails).toEqual(['student@example.edu', 'dana@firm.com']);
    expect(body.history).toBe(true);
    expect(body.comps.map(c => c.label)).toEqual([
      'COMP: ANSI/IES RP-8-25+E2 Recommended Practice: Lighting Roadway and Parking Facilities',
    ]);
    expect(body.purchases.map(p => p.label)).toEqual([
      'SUBSCRIPTION: Lighting Library Full Access',
      'LEASE: ANSI/IES RP-8-25+E2 Recommended Practice: Lighting Roadway and Parking Facilities',
    ]);
  });

  it('answers 500, not half a list, when either table cannot be read', async () => {
    for (const table of ['purchases', 'comp_access_grants']) {
      const [r, u] = req();
      const res = await handleStaffLibraryAccess(r, makeEnv({ grants: [grant()], purchases: [purchase()], throwOn: table }), u);
      expect(res.status).toBe(500);
      expect((await res.json()).comps).toBeUndefined();
    }
  });
});

describe('purchasesForEmails', () => {
  const list = (purchases, opts = {}) =>
    purchasesForEmails(makeEnv({ purchases }).DB, ['student@example.edu'], { today: TODAY, ...opts });

  it('prints a lease with its standard, dates and order number', async () => {
    const [p] = await list([purchase()]);
    expect(p).toEqual({
      purchaseId: 10,
      kind: 'lease',
      label: 'LEASE: ANSI/IES RP-8-25+E2 Recommended Practice: Lighting Roadway and Parking Facilities',
      email: 'student@example.edu',
      name: 'Dana Ruiz',
      standardId: 'RP-8-25+E2',
      designation: 'ANSI/IES RP-8-25+E2',
      title: 'Recommended Practice: Lighting Roadway and Parking Facilities',
      productName: 'RP-8-25 3-Year Lease',
      orderNumber: '1042',
      startsAt: '2026-11-01',
      expiresAt: '2029-10-31',
      state: 'active',
      applied: true,
      revokedReason: null,
      createdAt: '2026-11-01 10:00:00',
    });
  });

  it('prints a subscription by its product, ahead of the leases', async () => {
    const out = await list([
      purchase(),
      purchase({ id: 11, kind: 'subscription', standard_id: null, product_name: 'Lighting Library Full Access' }),
      purchase({ id: 12, kind: 'subscription', standard_id: null, product_name: null, end_date: '2027-06-30' }),
    ]);
    expect(out.map(p => p.label)).toEqual([
      'SUBSCRIPTION: Lighting Library Full Access',
      'SUBSCRIPTION: Lighting Library',
      'LEASE: ANSI/IES RP-8-25+E2 Recommended Practice: Lighting Roadway and Parking Facilities',
    ]);
    expect(out[0]).toMatchObject({ standardId: null, designation: null, title: null });
  });

  it('shows a purchase that has not reached the Library instead of hiding it', async () => {
    const [p] = await list([purchase({ authies_applied_at: null })]);
    expect(p).toMatchObject({ applied: false, state: 'active' });
  });

  it('keeps current and scheduled by default; history adds expired and revoked with the reason', async () => {
    const rows = [
      purchase({ id: 1 }),
      purchase({ id: 2, start_date: '2027-01-01', end_date: '2029-12-31' }),          // scheduled
      purchase({ id: 3, start_date: '2023-01-01', end_date: '2025-12-31' }),          // expired
      purchase({ id: 4, status: 'revoked', revoked_reason: 'surecart' }),             // refunded
      purchase({ id: 5, start_date: '2023-12-18', end_date: TODAY }),                 // last day, inclusive
    ];
    expect((await list(rows)).map(p => [p.purchaseId, p.state])).toEqual([
      [1, 'active'], [5, 'active'], [2, 'scheduled'],
    ]);
    const all = await list(rows, { history: true });
    expect(all.map(p => [p.purchaseId, p.state])).toEqual([
      [1, 'active'], [5, 'active'], [2, 'scheduled'], [3, 'expired'], [4, 'revoked'],
    ]);
    expect(all.find(p => p.purchaseId === 4).revokedReason).toBe('surecart');
    expect(all.find(p => p.purchaseId === 3).revokedReason).toBeNull();
  });

  it('lists no unmapped or ignored purchase: they grant nothing', async () => {
    expect(await list([
      purchase({ id: 1, kind: 'unmapped', standard_id: null }),
      purchase({ id: 2, status: 'ignored', revoked_reason: 'test_mode' }),
    ], { history: true })).toEqual([]);
  });

  it('still prints a leased standard the catalogue no longer holds', async () => {
    const [p] = await list([purchase({ standard_id: 'RP-99-01' })]);
    expect(p).toMatchObject({ label: 'LEASE: RP-99-01', standardId: 'RP-99-01', designation: 'RP-99-01', title: null });
    const [q] = await list([purchase({ standard_id: 'lm-63-19' })]);
    expect(q).toMatchObject({ label: 'LEASE: ANSI/IES LM-63-19', standardId: 'LM-63-19', title: null });
  });

  it('asks nothing of the database for an empty list of addresses', async () => {
    const env = makeEnv({ purchases: [purchase()] });
    expect(await purchasesForEmails(env.DB, [], { today: TODAY })).toEqual([]);
    expect(env.calls.length).toBe(0);
  });
});
