import { describe, it, expect } from 'vitest';
import {
  describeAlert, evaluateInlineAlerts, persistAlerts, runDailyPartnerChecks,
} from './partner-anomaly';
import { createPartner, getPartner, listAudit, resumePartner, suspendPartner } from './partner-store';
import { makePartnerTestDb } from './partner-test-db';

const NOW = Date.parse('2026-12-10T10:00:00Z') / 1000;
const TODAY = '2026-12-10';
const YESTERDAY = '2026-12-09';

async function setup({ send } = {}) {
  const db = makePartnerTestDb();
  const mail = [];
  const env = {
    DB: db,
    PARTNER_API_ALERT_EMAIL: 'staff@ies.org',
    SEND_EMAIL: { send: send ?? (async m => { mail.push(m); }) },
  };
  const make = (name, extra = {}) => createPartner(env, { name, preset: 'standard', ...extra }, 'a@ies.org', NOW - 999999);
  return { db, env, mail, make };
}

const win = (used, cap) => ({ used, cap, remaining: cap === null ? null : Math.max(0, cap - used) });
const kindStatus = ({ daily = 0, d30 = 0, cov = 0, std = [], returned = 0, caps = [40, 250, 400] } = {}) => ({
  daily: win(daily, caps[0]),
  rolling30d: win(d30, caps[1]),
  coverage: win(cov, caps[2]),
  perStandard: std.map(([standardId, used, cap]) => ({ standardId, ...win(used, cap) })),
  returnedToday: returned,
});
const status = (illuminance = {}, passage = {}) => ({
  day: TODAY, illuminance: kindStatus(illuminance), passage: kindStatus(passage),
});
const kinds = drafts => drafts.map(d => d.kind);

const disclose = (db, partnerId, day, units, kind = 'illuminance', tag = '') => db.insert('partner_disclosures', {
  partner_id: partnerId, kind, record_key: `${kind}-${day}-${tag}`, record_id: `rec-${kind}-${day}-${tag}`,
  standard_id: 'RP-1-20', units, first_seen_day: day, last_seen_day: day,
});
const rollup = (db, partnerId, day, endpoint, errors) => db.insert('partner_usage_daily', {
  partner_id: partnerId, day, endpoint, requests: 0, errors, results: 0, new_units: 0, withheld: 0,
});
const request = (db, id, partnerId, ip, day = YESTERDAY) => db.insert('partner_requests', {
  id, ts: NOW, day, partner_id: partnerId, endpoint: 'GET /me', method: 'GET', status: 200, ip,
});
const alertRows = db => db.rows('SELECT * FROM partner_alerts ORDER BY id');

describe('evaluateInlineAlerts', () => {
  it('emits a threshold only when it is crossed', () => {
    expect(evaluateInlineAlerts({}, status({ daily: 19 }), status({ daily: 20 }), 'illuminance'))
      .toEqual([{
        kind: 'budget_50:illuminance', severity: 'info',
        detail: { data_group: 'illuminance', threshold_pct: 50, windows: [{ window: 'daily', used: 20, cap: 40, pct: 50 }] },
      }]);
    expect(evaluateInlineAlerts({}, status({ daily: 20 }), status({ daily: 21 }), 'illuminance')).toEqual([]);
  });

  it('emits every threshold passed, over any window, for the named group only', () => {
    const drafts = evaluateInlineAlerts({}, status(), status({ cov: 400 }, { daily: 40 }), 'illuminance');
    expect(kinds(drafts)).toEqual(['budget_50:illuminance', 'budget_80:illuminance', 'budget_100:illuminance']);
    expect(drafts[2].detail.windows).toEqual([{ window: 'coverage', used: 400, cap: 400, pct: 100 }]);
  });

  it('ignores unlimited and zero caps', () => {
    const caps = [null, 0, null];
    expect(evaluateInlineAlerts({}, status({ caps }), status({ caps, daily: 9999, d30: 5, cov: 9999 }), 'illuminance'))
      .toEqual([]);
  });

  it('reports a per-standard cap once, when it is reached', () => {
    const before = status({ std: [['A', 9, 10], ['B', 10, 10]] });
    const after = status({ std: [['A', 10, 10], ['B', 10, 10], ['C', 1, null]] });
    const [draft, ...rest] = evaluateInlineAlerts({}, before, after, 'illuminance');
    expect(rest).toEqual([]);
    expect(draft).toMatchObject({ kind: 'standard_cap_reached:illuminance', severity: 'critical' });
    expect(draft.detail.standards).toEqual([{ standard_id: 'A', used: 10, cap: 10 }]);
    const passage = evaluateInlineAlerts({}, status(), status({}, { std: [['A', 25, 25]] }), 'passage');
    expect(passage[0]).toMatchObject({ kind: 'standard_cap_reached:passage', severity: 'warn' });
  });

  it('reports a cap that is spent without being reached: a pair needs two units', () => {
    const at = status({ daily: 14, caps: [15, null, null], std: [['A', 9, 10], ['B', 10, 10]] });
    const refusals = [
      { kind: 'illuminance', budget: 'per_standard', standardId: 'A' }, { kind: 'illuminance', budget: 'daily', standardId: 'A' },
      { kind: 'illuminance', budget: 'per_standard', standardId: 'B' }, { kind: 'passage', budget: 'coverage', standardId: 'A' },
    ];
    expect(evaluateInlineAlerts({}, at, at, 'illuminance')).toEqual([]);
    const drafts = evaluateInlineAlerts({}, at, at, 'illuminance', refusals);
    expect(kinds(drafts)).toEqual(['budget_100:illuminance', 'standard_cap_reached:illuminance']);
    expect(drafts[0].detail.windows).toEqual([{ window: 'daily', used: 14, cap: 15, pct: 93 }]);
    expect(drafts[1].detail.standards).toEqual([{ standard_id: 'A', used: 9, cap: 10 }]);
    expect(describeAlert(drafts[0]).sentence).toContain('no room for further records: 14 of 15 (daily)');
  });

  it('flags high novelty only above 70 % with 50 records, on a request that added units', () => {
    const run = (daily, returned, added = 1) => kinds(evaluateInlineAlerts(
      {},
      status({ daily, returned, caps: [null, null, null] }),
      status({ daily: daily + added, returned, caps: [null, null, null] }),
      'illuminance',
    ));
    expect(run(36, 50)).toEqual(['high_novelty:illuminance']);
    expect(run(35, 50)).toEqual([]);
    expect(run(49, 49)).toEqual([]);
    expect(run(50, 50, 0)).toEqual([]);
  });
});

describe('persistAlerts', () => {
  const warn = { kind: 'budget_80:passage', severity: 'warn', detail: { windows: [{ window: 'daily', used: 48, cap: 60 }] } };
  const info = { kind: 'budget_50:passage', severity: 'info', detail: {} };
  const cap = { kind: 'standard_cap_reached:illuminance', severity: 'critical', detail: { standards: [{ standard_id: 'RP-1-20', used: 10, cap: 10 }] } };

  const streak = { kind: 'daily_budget_streak', severity: 'critical', detail: { daily_budget: 40, days: [] } };

  it('stores each kind once a day and mails only new warn/critical ones', async () => {
    const { db, env, mail, make } = await setup();
    const partner = await make('Acme');
    expect(kinds(await persistAlerts(env, partner, [info], NOW))).toEqual(['budget_50:passage']);
    expect(mail).toHaveLength(0);
    expect(kinds(await persistAlerts(env, partner, [info, warn], NOW))).toEqual(['budget_80:passage']);
    expect(await persistAlerts(env, partner, [warn], NOW + 60)).toEqual([]);
    expect(await persistAlerts(env, partner, [warn], NOW + 86400)).toHaveLength(1);
    expect(alertRows(db)).toHaveLength(3);
    expect(mail).toHaveLength(2);
    expect(mail[0]).toMatchObject({ to: 'staff@ies.org' });
    expect(mail[0].text).toContain('Acme');
    expect(mail[0].text).toContain('48 of 60 (daily)');
    expect((await getPartner(env, partner.id)).status).toBe('active');
  });

  it('never suspends for a per-standard cap, and says that access continues', async () => {
    const { db, env, mail, make } = await setup();
    const partner = await make('Acme');
    const [stored] = await persistAlerts(env, partner, [cap, { ...cap, kind: 'standard_cap_reached:passage' }], NOW);
    expect(stored).toEqual(cap);
    expect((await getPartner(env, partner.id)).status).toBe('active');
    expect((await listAudit(env, partner.id)).map(a => a.action)).not.toContain('partner.suspend');
    expect(alertRows(db)[0]).toMatchObject({ severity: 'critical', detail: JSON.stringify(cap.detail) });
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toContain('access otherwise continues');
    expect(mail[0].text).not.toContain('suspended automatically');
  });

  it('suspends for a budget streak, as system, and says so, unless the partner opted out', async () => {
    const { db, env, mail, make } = await setup();
    const partner = await make('Acme');
    const [stored] = await persistAlerts(env, partner, [streak], NOW);
    expect(stored.detail.auto_suspended).toBe(true);
    const after = await getPartner(env, partner.id);
    expect(after).toMatchObject({ status: 'suspended', suspendedBy: 'system' });
    expect(after.suspendedReason).toContain('3 days running');
    expect((await listAudit(env, partner.id))[0]).toMatchObject({ actor: 'system', action: 'partner.suspend' });
    expect(JSON.parse(alertRows(db)[0].detail).auto_suspended).toBe(true);
    expect(mail[0].text).toContain('suspended automatically');

    const manual = await make('Manual', { autoSuspend: false });
    await persistAlerts(env, manual, [streak], NOW);
    expect((await getPartner(env, manual.id)).status).toBe('active');
  });

  it('puts the most urgent alert in the subject', async () => {
    const { env, mail, make } = await setup();
    await persistAlerts(env, await make('Acme'), [warn, cap], NOW);
    expect(mail[0].subject).toContain('Per-standard limit reached');
    await persistAlerts(env, await make('Beta'), [warn, cap, streak], NOW);
    expect(mail[1].subject).toContain('several days running');
  });

  it('still mails an alert it could not store', async () => {
    const { db, env, mail, make } = await setup();
    const partner = await make('Acme');
    db.rows('DROP TABLE partner_alerts');
    expect(await persistAlerts(env, partner, [info, warn], NOW)).toEqual([]);
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toContain('48 of 60 (daily)');
  });

  it('fails soft on a broken mailer and a broken database', async () => {
    const { db, env, make } = await setup({ send: async () => { throw new Error('E_SENDER_NOT_VERIFIED'); } });
    const partner = await make('Acme');
    expect(await persistAlerts(env, partner, [warn], NOW)).toHaveLength(1);
    db.failWith('boom');
    expect(await persistAlerts(env, partner, [cap], NOW)).toEqual([]);
  });
});

describe('runDailyPartnerChecks', () => {
  it('finds quota, auth-failure, shared-IP and novelty alerts', async () => {
    const { db, env, mail, make } = await setup();
    const a = await make('Alpha');
    const b = await make('Beta');
    rollup(db, a.id, YESTERDAY, 'rejected:daily_quota_exceeded', 3);
    rollup(db, b.id, YESTERDAY, 'rejected:rate_limited', 500);
    rollup(db, '-', TODAY, 'rejected:invalid_key', 30);
    rollup(db, '-', TODAY, 'rejected:rate_limited', 20);
    rollup(db, a.id, TODAY, 'rejected:invalid_key', 49);
    request(db, 'r1', a.id, '203.0.113.7');
    request(db, 'r2', a.id, '203.0.113.7');
    request(db, 'r3', b.id, '203.0.113.7');
    request(db, 'r4', a.id, '198.51.100.1', TODAY);
    db.insert('partner_usage_standard_daily', {
      partner_id: b.id, day: YESTERDAY, standard_id: 'RP-1-20', kind: 'passage', returns: 50, new_units: 36,
    });
    disclose(db, b.id, YESTERDAY, 36, 'passage');

    const outcome = await runDailyPartnerChecks(env, NOW);
    expect(outcome).toEqual({ alerts: 7, suspended: [] });
    expect(alertRows(db).map(r => [r.partner_id, r.day, r.kind]).sort()).toEqual([
      ['-', TODAY, 'auth_failures'],
      [a.id, YESTERDAY, 'quota_exhausted'],
      [a.id, YESTERDAY, 'shared_ip'],
      // 36 of the 60 new passages a day, all from one standard whose cap is 25.
      [b.id, YESTERDAY, 'budget_50:passage'],
      [b.id, YESTERDAY, 'standard_cap_reached:passage'],
      [b.id, YESTERDAY, 'high_novelty:passage'],
      [b.id, YESTERDAY, 'shared_ip'],
    ].sort());
    const shared = alertRows(db).find(r => r.partner_id === a.id && r.kind === 'shared_ip');
    expect(JSON.parse(shared.detail).shared).toEqual([{ ip: '203.0.113.7', other_partners: ['Beta'] }]);
    expect(mail).toHaveLength(6);
    expect((await runDailyPartnerChecks(env, NOW)).alerts).toBe(0);
    expect(mail).toHaveLength(6);
  });

  it('suspends for a three-day illuminance streak once, and leaves a resume alone', async () => {
    const { db, env, make } = await setup();
    const a = await make('Alpha');
    const b = await make('Beta');
    for (const [day, units] of [['2026-12-07', 32], ['2026-12-08', 40], [YESTERDAY, 33]]) disclose(db, a.id, day, units);
    for (const [day, units] of [['2026-12-07', 40], ['2026-12-08', 31], [YESTERDAY, 40]]) disclose(db, b.id, day, units);

    expect((await runDailyPartnerChecks(env, NOW)).suspended).toEqual([a.id]);
    expect(alertRows(db).filter(r => r.kind === 'daily_budget_streak').map(r => r.partner_id)).toEqual([a.id]);
    expect((await getPartner(env, a.id)).status).toBe('suspended');
    expect((await getPartner(env, b.id)).status).toBe('active');

    await resumePartner(env, a.id, 'a@ies.org', NOW + 10);
    expect(await runDailyPartnerChecks(env, NOW + 20)).toEqual({ alerts: 0, suspended: [] });
    expect((await getPartner(env, a.id)).status).toBe('active');
  });

  it('finds the budget crossings of that day which the inline alerts lost, once', async () => {
    const { db, env, make } = await setup();
    const a = await make('Alpha');
    disclose(db, a.id, '2026-12-08', 9);
    disclose(db, a.id, YESTERDAY, 1);
    expect((await runDailyPartnerChecks(env, NOW)).alerts).toBe(1);
    expect(alertRows(db)).toMatchObject([{ partner_id: a.id, day: YESTERDAY, kind: 'standard_cap_reached:illuminance', severity: 'critical' }]);
    expect((await getPartner(env, a.id)).status).toBe('active');
    // Full since yesterday is not news today.
    disclose(db, a.id, TODAY, 1);
    expect((await runDailyPartnerChecks(env, NOW)).alerts).toBe(0);
  });

  it.each([[false, 'suspended'], [true, 'active']])(
    'tries a failed suspension again and corrects the alert (staff resumed since: %j)', async (resumed, expected) => {
      const { db, env, mail, make } = await setup();
      const a = await make('Alpha');
      for (const day of ['2026-12-07', '2026-12-08', YESTERDAY]) disclose(db, a.id, day, 40);
      db.rows('ALTER TABLE partner_audit RENAME TO away'); // suspendPartner writes both or neither
      const streak = () => JSON.parse(alertRows(db).find(r => r.kind === 'daily_budget_streak').detail);
      expect((await runDailyPartnerChecks(env, NOW)).suspended).toEqual([]);
      expect(streak().auto_suspend_failed).toBe(true);
      expect(mail.at(-1).text).toContain('FAILED');

      db.rows('ALTER TABLE away RENAME TO partner_audit');
      if (resumed) {
        await suspendPartner(env, a.id, 'by hand', 'a@ies.org', NOW + 5);
        await resumePartner(env, a.id, 'a@ies.org', NOW + 10);
      }
      await runDailyPartnerChecks(env, NOW + 20);
      expect((await getPartner(env, a.id)).status).toBe(expected);
      if (!resumed) {
        expect(streak()).toMatchObject({ auto_suspended: true });
        expect(streak()).not.toHaveProperty('auto_suspend_failed');
      }
    });

  it('runs the injected purge, and never throws', async () => {
    const { db, env } = await setup();
    const calls = [];
    await runDailyPartnerChecks(env, NOW, async (_e, now) => { calls.push(now); });
    expect(calls).toEqual([NOW]);
    db.failWith('boom');
    await expect(runDailyPartnerChecks(env, NOW, async () => { throw new Error('x'); }))
      .resolves.toEqual({ alerts: 0, suspended: [] });
    await expect(runDailyPartnerChecks({ DB: makePartnerTestDb({ migrated: false }) }, NOW))
      .resolves.toEqual({ alerts: 0, suspended: [] });
  });

  it('keeps going when one check fails', async () => {
    const { db, env, make } = await setup();
    const a = await make('Alpha');
    rollup(db, a.id, TODAY, 'rejected:monthly_quota_exceeded', 1);
    db.rows('DROP TABLE partner_usage_standard_daily');
    expect((await runDailyPartnerChecks(env, NOW)).alerts).toBe(1);
  });
});

describe('describeAlert', () => {
  it('gives three plain strings for every kind, with or without detail', () => {
    const all = [
      'budget_50:illuminance', 'budget_80:passage', 'budget_100:passage', 'standard_cap_reached:illuminance',
      'high_novelty:passage', 'quota_exhausted', 'auth_failures', 'shared_ip', 'daily_budget_streak',
    ];
    for (const kind of all) {
      const d = describeAlert({ kind, detail: null });
      for (const s of [d.title, d.sentence, d.recommendedAction]) {
        expect(s.length).toBeGreaterThan(5);
        expect(s).not.toMatch(/undefined|\[object/);
      }
      expect(d.title).not.toBe('Partner API alert');
    }
  });
});
