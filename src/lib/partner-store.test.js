import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { makePartnerTestDb } from './partner-test-db';
import { PRESETS, PARTNER_ERRORS, addDays, utcDay } from './partner-types';
import { hashKey } from './partner-keys';
import {
  MAX_RATE_PER_MINUTE, MigrationRequiredError, PartnerConflictError, PartnerValidationError, authenticatePartner,
  createKey, createPartner, getPartner, getPartnerBySlug, isEntitledStandard, isStandardLicensed,
  listAudit, listKeys, listPartners, lookupStandardLicence, resetCoverage, resolveLicensedStandards,
  resumePartner, revokeKey, suspendPartner, toAdminPartner, touchKeyLastUsed, updatePartner, writeAudit,
} from './partner-store';

const NOW = 1_800_000_000; // 2027-01-15T08:00:00Z
const STAFF = 'staff@example.org';

const STANDARDS = [
  { id: 'RP-10-20', status: 'Active', collection: 'Applications' },
  { id: 'RP-8-25+E2', status: 'Active', collection: 'Roadway' },
  { id: 'LS-1', status: 'Active', collection: 'Practice · Lighting Science Collection' },
  { id: 'RP-43-22', status: 'Deprecated', superseded_by: 'RP-43-25', collection: 'Applications' },
  { id: 'RP-43-25', status: 'Active', collection: 'Applications' },
  { id: 'ODD-1', status: null, collection: 'Applications' },
];

const makeEnv = (vars = {}, options = {}) => ({ DB: makePartnerTestDb({ standards: STANDARDS, ...options }), ...vars });

const request = (token, { ip = '203.0.113.9', scheme = 'Bearer ' } = {}) =>
  new Request('https://lens.ies.org/api/partner/v1/me', {
    headers: {
      ...(token === null ? {} : { Authorization: `${scheme}${token}` }),
      ...(ip === null ? {} : { 'CF-Connecting-IP': ip }),
    },
  });

async function seeded(vars, input = {}) {
  const env = makeEnv(vars);
  const partner = await createPartner(env, { name: 'Light Co', ...input }, STAFF, NOW);
  const { key, token } = await createKey(env, partner.id, { label: 'prod' }, STAFF, NOW);
  return { env, partner, key, token };
}

describe('createPartner', () => {
  it.each(['evaluation', 'standard', 'enterprise'])('stores every number of the %s preset', async (preset) => {
    const env = makeEnv();
    const partner = await createPartner(env, { name: 'Light Co', preset }, STAFF, NOW);
    expect(partner).toMatchObject({ ...PRESETS[preset], preset, status: 'active', autoSuspend: true, coverageSince: '2027-01-15' });
    expect(await getPartner(env, partner.id)).toEqual(partner);
  });

  it('grants the least there is when little is filled in', async () => {
    const partner = await createPartner(makeEnv(), { name: '  Été & Söhne, Inc. ' }, STAFF, NOW);
    expect(partner).toMatchObject({
      name: 'Été & Söhne, Inc.', preset: 'evaluation', scopes: ['catalog'],
      createdBy: STAFF, createdAt: NOW, suspendedAt: null, standardsAllowlist: null, ipAllowlist: null,
    });
    expect(partner.slug).toMatch(/^[a-z0-9-]+$/);
    expect(partner.idSalt).toHaveLength(64);
  });

  it('becomes custom when a limit departs from the preset, and only then', async () => {
    const env = makeEnv();
    const same = await createPartner(env, { name: 'A', preset: 'standard', ratePerMinute: 60 }, STAFF, NOW);
    expect(same.preset).toBe('standard');
    const other = await createPartner(env, { name: 'B', preset: 'standard', illumCoverageCap: null }, STAFF, NOW);
    expect(other).toMatchObject({ preset: 'custom', illumCoverageCap: null, dailyRequests: 2000 });
  });

  it('refuses a slug already taken', async () => {
    const env = makeEnv();
    const first = await createPartner(env, { name: 'Light Co' }, STAFF, NOW);
    await expect(createPartner(env, { name: 'Light  Co' }, STAFF, NOW)).rejects.toBeInstanceOf(PartnerConflictError);
    expect(await getPartnerBySlug(env, 'light-co')).toEqual(first);
    expect(await listPartners(env)).toHaveLength(1);
  });

  it.each([
    ['name', { name: ' ' }],
    ['name', { name: undefined }],
    ['slug', { name: '???' }],
    ['slug', { slug: 'Has Spaces' }],
    ['preset', { preset: 'gold' }],
    ['scopes', { scopes: [] }],
    ['scopes', { scopes: ['catalog', 'everything'] }],
    ['contactEmail', { contactEmail: 'nobody' }],
    ['ipAllowlist', { ipAllowlist: ['10.0.0.0/33'] }],
    ['standardsAllowlist', { standardsAllowlist: 'RP-10-20' }],
    ['collections', { collections: [''] }],
    ['agreementEnds', { agreementEnds: '2027-02-30' }],
    ['ratePerMinute', { ratePerMinute: null }],
    ['dailyRequests', { dailyRequests: -1 }],
    ['illumDailyNew', { illumDailyNew: '40' }],
    ['illumDailyNew', { illumDailyNew: NaN }],
    ['illumPerStandardPct', { illumPerStandardPct: 101 }],
    ['snippetChars', { snippetChars: 5000 }],
    ['idSalt', { idSalt: 'x' }],
    ['toString', { toString: 'x' }],
  ])('refuses a bad %s and stores nothing: %o', async (field, input) => {
    const env = makeEnv();
    const attempt = createPartner(env, { name: 'Light Co', ...input }, STAFF, NOW);
    await expect(attempt).rejects.toBeInstanceOf(PartnerValidationError);
    await expect(attempt).rejects.toMatchObject({ field });
    expect(await listPartners(env)).toEqual([]);
  });
});

describe('updatePartner', () => {
  it('changes listed fields, turns the preset custom on a limit change, and audits the difference', async () => {
    const { env, partner } = await seeded({}, { preset: 'standard' });
    const renamed = await updatePartner(env, partner.id, { name: 'Lighter Co', scopes: ['passages', 'catalog'] }, 'b@example.org', NOW + 5);
    expect(renamed).toMatchObject({ name: 'Lighter Co', scopes: ['catalog', 'passages'], preset: 'standard', updatedBy: 'b@example.org', updatedAt: NOW + 5 });
    const tuned = await updatePartner(env, partner.id, { illumDailyNew: 55, passageCoverageCap: null }, STAFF, NOW + 6);
    expect(tuned).toMatchObject({ preset: 'custom', illumDailyNew: 55, passageCoverageCap: null });
    const [last] = await listAudit(env, partner.id);
    expect(last).toMatchObject({ action: 'partner.update', actor: STAFF, ts: NOW + 6 });
    expect(last.detail.changes).toEqual({
      preset: { from: 'standard', to: 'custom' },
      illum_daily_new: { from: 40, to: 55 },
      passage_coverage_cap: { from: 1500, to: null },
    });
  });

  it('applies a named preset whole, and an override beside it makes it custom', async () => {
    const { env, partner } = await seeded();
    expect(await updatePartner(env, partner.id, { preset: 'enterprise' }, STAFF, NOW)).toMatchObject({ ...PRESETS.enterprise, preset: 'enterprise' });
    expect(await updatePartner(env, partner.id, { preset: 'standard', dailyRequests: 9 }, STAFF, NOW))
      .toMatchObject({ ...PRESETS.standard, dailyRequests: 9, preset: 'custom' });
  });

  it('writes nothing, not even an audit row, when nothing changes', async () => {
    const { env, partner } = await seeded();
    const before = (await listAudit(env, partner.id)).length;
    expect(await updatePartner(env, partner.id, { name: partner.name, ratePerMinute: partner.ratePerMinute }, STAFF, NOW + 9)).toEqual(partner);
    expect(await listAudit(env, partner.id)).toHaveLength(before);
  });

  it.each(['status', 'coverageSince', 'idSalt', 'id', 'slug', 'status = 1; --', 'constructor'])(
    'refuses the unlisted field %s', async (field) => {
      const { env, partner } = await seeded();
      await expect(updatePartner(env, partner.id, { [field]: 'x' }, STAFF, NOW)).rejects.toBeInstanceOf(PartnerValidationError);
      expect(await getPartner(env, partner.id)).toEqual(partner);
    });

  it('answers null for a partner that does not exist', async () => {
    expect(await updatePartner(makeEnv(), 'ptn_nope', { name: 'x' }, STAFF, NOW)).toBeNull();
  });
});

describe('suspend, resume, coverage reset', () => {
  it('suspends once, keeping the first reason, and resumes', async () => {
    const { env, partner } = await seeded();
    const suspended = await suspendPartner(env, partner.id, 'standard cap reached', 'system', NOW + 1);
    expect(suspended).toMatchObject({ status: 'suspended', suspendedAt: NOW + 1, suspendedBy: 'system', suspendedReason: 'standard cap reached' });
    expect(await suspendPartner(env, partner.id, 'again', STAFF, NOW + 2)).toEqual(suspended);
    expect(await resumePartner(env, partner.id, STAFF, NOW + 3)).toMatchObject({ status: 'active', suspendedAt: null, suspendedReason: null });
    await resumePartner(env, partner.id, STAFF, NOW + 4);
    expect((await listAudit(env, partner.id)).map(a => a.action))
      .toEqual(['partner.resume', 'partner.suspend', 'key.create', 'partner.create']);
    expect(await suspendPartner(env, 'ptn_nope', 'x', STAFF, NOW)).toBeNull();
  });

  it('moves the coverage day but keeps the ledger, and insists on a reason', async () => {
    const { env, partner } = await seeded();
    env.DB.insert('partner_disclosures', {
      partner_id: partner.id, kind: 'passage', record_key: 'k', record_id: 'rec_1', standard_id: 'LS-1',
      first_seen_day: '2027-01-15', last_seen_day: '2027-01-15',
    });
    await expect(resetCoverage(env, partner.id, ' ', STAFF, NOW)).rejects.toBeInstanceOf(PartnerValidationError);
    const reset = await resetCoverage(env, partner.id, 'renewed', STAFF, NOW + 86400);
    expect(reset.coverageSince).toBe('2027-01-16');
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM partner_disclosures')).toEqual([{ n: 1 }]);
    expect((await listAudit(env, partner.id))[0].detail).toEqual({ reason: 'renewed', from: '2027-01-15', to: '2027-01-16' });
  });
});

describe('keys', () => {
  it('returns the token once and keeps only its hash', async () => {
    const { env, partner, key, token } = await seeded();
    expect(await listKeys(env, partner.id)).toEqual([key]);
    expect(key.last4).toBe(token.slice(-4));
    const stored = env.DB.rows('SELECT * FROM partner_keys')[0];
    expect(stored.key_hash).toBe(await hashKey(token));
    const everything = JSON.stringify(['partner_keys', 'partner_audit', 'partners'].map(t => env.DB.rows(`SELECT * FROM ${t}`)));
    expect(everything).not.toContain(token.split('_')[4]);
    expect(JSON.stringify(await listKeys(env, partner.id))).not.toContain(stored.key_hash);
  });

  it('revokes under the right partner only, and once', async () => {
    const { env, partner, key } = await seeded();
    expect(await revokeKey(env, 'ptn_other', key.id, STAFF, NOW)).toBeNull();
    expect((await listKeys(env, partner.id))[0].status).toBe('active');
    expect(await revokeKey(env, partner.id, key.id, STAFF, NOW + 1)).toMatchObject({ status: 'revoked', revokedAt: NOW + 1, revokedBy: STAFF });
    expect(await revokeKey(env, partner.id, key.id, 'other', NOW + 2)).toMatchObject({ revokedAt: NOW + 1, revokedBy: STAFF });
    expect((await listAudit(env, partner.id)).filter(a => a.action === 'key.revoke')).toHaveLength(1);
  });

  it('refuses an expiry in the past and an unknown partner', async () => {
    const { env, partner } = await seeded();
    for (const expiresAt of [NOW, NOW - 1, NaN, NOW + 0.5]) {
      await expect(createKey(env, partner.id, { expiresAt }, STAFF, NOW)).rejects.toBeInstanceOf(PartnerValidationError);
    }
    expect(await createKey(env, 'ptn_nope', {}, STAFF, NOW)).toBeNull();
  });

  it('records use at most every five minutes and never throws', async () => {
    const { env, partner, key } = await seeded();
    await touchKeyLastUsed(env, key, '203.0.113.9', NOW);
    const [used] = await listKeys(env, partner.id);
    expect(used).toMatchObject({ lastUsedAt: NOW, lastUsedIp: '203.0.113.9' });
    const writes = env.DB.queries.length;
    await touchKeyLastUsed(env, used, '198.51.100.1', NOW + 299);
    expect(env.DB.queries).toHaveLength(writes);
    // A stale copy of the key does not get past the condition in the UPDATE.
    await touchKeyLastUsed(env, key, '198.51.100.1', NOW + 299);
    expect((await listKeys(env, partner.id))[0].lastUsedAt).toBe(NOW);
    await touchKeyLastUsed(env, used, '198.51.100.1', NOW + 300);
    expect((await listKeys(env, partner.id))[0].lastUsedAt).toBe(NOW + 300);
    env.DB.failWith('down');
    await expect(touchKeyLastUsed(env, key, null, NOW + 9999)).resolves.toBeUndefined();
  });
});

describe('what staff chose', () => {
  it('audits every setting of a new partner, and never the salt', async () => {
    const env = makeEnv();
    const partner = await createPartner(env, {
      name: 'P', ipAllowlist: ['198.51.100.0/24'], standardsAllowlist: ['RP-10-20'], collections: ['Roadway'], autoSuspend: false,
      agreementRef: 'C-1', agreementEnds: '2027-12-31', cacheTtlHours: 12, termsVersion: 'v2', contactEmail: 'x@example.org', notes: 'n',
    }, STAFF, NOW);
    const [{ detail }] = await listAudit(env, partner.id);
    expect(detail).toMatchObject({
      name: 'P', ip_allowlist: '["198.51.100.0/24"]', standards_allowlist: '["RP-10-20"]', collections: '["Roadway"]', auto_suspend: 0,
      agreement_ref: 'C-1', agreement_ends: '2027-12-31', cache_ttl_hours: 12, terms_version: 'v2', contact_email: 'x@example.org', notes: 'n',
    });
    const [stored] = env.DB.rows('SELECT detail FROM partner_audit');
    expect(stored.detail).not.toContain(partner.idSalt);
    expect(stored.detail).not.toMatch(/salt/);
    const plain = await createPartner(env, { name: 'Q' }, STAFF, NOW);
    expect((await listAudit(env, plain.id))[0].detail.auto_suspend).toBe(1);
  });

  it('accepts no per-minute quota above what the burst shield lets through', async () => {
    const env = makeEnv();
    const shield = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8')
      .match(/name = "PARTNER_RATE_LIMITER"[\s\S]*?limit = (\d+)/)[1];
    expect(MAX_RATE_PER_MINUTE).toBe(Number(shield));
    expect((await createPartner(env, { name: 'P', ratePerMinute: MAX_RATE_PER_MINUTE }, STAFF, NOW)).ratePerMinute).toBe(600);
    await expect(createPartner(env, { name: 'Q', ratePerMinute: MAX_RATE_PER_MINUTE + 1 }, STAFF, NOW))
      .rejects.toBeInstanceOf(PartnerValidationError);
  });
});

describe('authenticatePartner', () => {
  it('admits a genuine key with the partner, the key and the licence', async () => {
    const { env, partner, key, token } = await seeded({ PARTNER_API_EXCLUDED_STANDARDS: ' LS-1 ,' });
    for (const scheme of ['Bearer ', 'bearer ']) {
      const result = await authenticatePartner(env, request(token, { scheme }), NOW);
      expect(result).toEqual({ ok: true, ctx: { partner, key, licensed: 'all', excluded: new Set(['ls-1']) } });
    }
  });

  it('refuses a malformed credential without touching D1', async () => {
    const { env, token } = await seeded();
    env.DB.queries.length = 0;
    env.DB.failWith('must not be reached');
    for (const [t, scheme] of [[null], [''], ['nope'], [`${token}x`], [token, ''], [token, 'Basic '], [`${token} x`]]) {
      expect(await authenticatePartner(env, request(t, { scheme: scheme ?? 'Bearer ' }), NOW))
        .toEqual({ ok: false, status: 401, code: 'invalid_key' });
    }
    expect(env.DB.queries).toEqual([]);
  });

  it('gives unknown, wrong-secret, revoked and expired keys the same answer', async () => {
    const { env, partner, key, token } = await seeded();
    const refused = { ok: false, status: 401, code: 'invalid_key' };
    const unknown = token.replace(key.id, 'aaaaaaaaaa');
    expect(await authenticatePartner(env, request(unknown), NOW)).toEqual(refused);
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    expect(await authenticatePartner(env, request(wrong), NOW)).toEqual({ ...refused, partnerId: partner.id });

    const short = await createKey(env, partner.id, { expiresAt: NOW + 10 }, STAFF, NOW);
    expect((await authenticatePartner(env, request(short.token), NOW + 9)).ok).toBe(true);
    expect(await authenticatePartner(env, request(short.token), NOW + 10)).toEqual({ ...refused, partnerId: partner.id });

    await revokeKey(env, partner.id, key.id, STAFF, NOW);
    expect(await authenticatePartner(env, request(token), NOW)).toEqual({ ...refused, partnerId: partner.id });
  });

  it('checks the key before the suspension, and the suspension before the address', async () => {
    const { env, partner, key, token } = await seeded({}, { ipAllowlist: ['198.51.100.0/24', '2001:db8::/32'] });
    expect((await authenticatePartner(env, request(token, { ip: '198.51.100.7' }), NOW)).ok).toBe(true);
    expect((await authenticatePartner(env, request(token, { ip: '2001:db8::5' }), NOW)).ok).toBe(true);
    for (const ip of ['203.0.113.9', null]) {
      expect(await authenticatePartner(env, request(token, { ip }), NOW)).toMatchObject({ status: 403, code: 'ip_not_allowed', partnerId: partner.id });
    }
    await suspendPartner(env, partner.id, 'x', STAFF, NOW);
    expect(await authenticatePartner(env, request(token), NOW)).toMatchObject({ status: 403, code: 'partner_suspended' });
    await revokeKey(env, partner.id, key.id, STAFF, NOW);
    expect(await authenticatePartner(env, request(token), NOW)).toMatchObject({ status: 401, code: 'invalid_key' });
  });

  it('refuses from the day after the agreement ends, in UTC', async () => {
    const midnight = Date.UTC(2027, 0, 16) / 1000; // NOW is within a day or two of any date used here
    const { env, partner, token } = await seeded();
    env.DB.rows("UPDATE partners SET agreement_ends = '2027-01-15' WHERE id = ?", partner.id);
    expect((await authenticatePartner(env, request(token), midnight - 1)).ok).toBe(true);
    expect(await authenticatePartner(env, request(token), midnight)).toEqual({
      ok: false, status: 403, code: 'partner_suspended', partnerId: partner.id, message: expect.stringMatching(/agreement .*ended/),
    });
    env.DB.rows("UPDATE partners SET agreement_ends = 'soon' WHERE id = ?", partner.id);
    expect(await authenticatePartner(env, request(token), NOW)).toMatchObject({ code: 'partner_suspended' });
  });

  it('fails closed with 503 when D1 is down or the migration is missing', async () => {
    const { env, token } = await seeded();
    const refused = { ok: false, status: 503, code: 'service_unavailable' };
    env.DB.failWith('network connection lost');
    expect(await authenticatePartner(env, request(token), NOW)).toEqual(refused);
    expect(await authenticatePartner(makeEnv({}, { migrated: false }), request(token), NOW)).toEqual(refused);
  });

  it('fails closed when only the licence cannot be read', async () => {
    const { env, token } = await seeded({}, { collections: ['Roadway'] });
    env.DB.rows('DROP TABLE standards');
    expect(await authenticatePartner(env, request(token), NOW)).toMatchObject({ ok: false, status: 503 });
  });

  it('locks everyone out rather than in when a stored list is corrupt', async () => {
    const { env, partner, token } = await seeded();
    env.DB.rows("UPDATE partners SET ip_allowlist = '[oops' WHERE id = ?", partner.id);
    expect(await authenticatePartner(env, request(token), NOW)).toMatchObject({ code: 'ip_not_allowed' });
    env.DB.rows("UPDATE partners SET ip_allowlist = NULL, standards_allowlist = '{}' WHERE id = ?", partner.id);
    const result = await authenticatePartner(env, request(token), NOW);
    expect(result.ctx.licensed).toEqual(new Set());
  });
});

describe('licence', () => {
  const licensedTo = async (input, vars) => {
    const env = makeEnv(vars);
    return { env, partner: await createPartner(env, { name: 'P', ...input }, STAFF, NOW) };
  };
  const ids = async ({ env, partner }) => [...await resolveLicensedStandards(env, partner)].sort();

  it('is everything when neither list is set', async () => {
    const { env, partner } = await licensedTo({});
    expect(await resolveLicensedStandards(env, partner)).toBe('all');
  });

  it('is the union of the allowlist and the collections, Active only', async () => {
    expect(await ids(await licensedTo({ standardsAllowlist: ['rp-10-20', 'RP-43-22', 'NOPE'] }))).toEqual(['RP-10-20']);
    expect(await ids(await licensedTo({ collections: ['applications'] }))).toEqual(['RP-10-20', 'RP-43-25']);
    expect(await ids(await licensedTo({ collections: ['Roadway'], standardsAllowlist: ['LS-1'] }))).toEqual(['LS-1', 'RP-8-25+E2']);
  });

  it('matches either name of a tagged collection', async () => {
    for (const name of ['Practice', 'Lighting Science Collection', 'Practice · Lighting Science Collection']) {
      expect(await ids(await licensedTo({ collections: [name] }))).toEqual(['LS-1']);
    }
    expect(await ids(await licensedTo({ collections: ['Lighting'] }))).toEqual([]);
  });

  it('is nothing for an empty list', async () => {
    expect(await ids(await licensedTo({ standardsAllowlist: [] }))).toEqual([]);
    expect(await ids(await licensedTo({ collections: [] }))).toEqual([]);
  });

  it('says why a named standard is refused', async () => {
    const { env, partner } = await licensedTo({}, { PARTNER_API_EXCLUDED_STANDARDS: 'rp-8-25+e2' });
    const ask = id => isStandardLicensed(env, partner, id);
    expect(await ask('RP-10-20')).toBe('ok');
    expect(await ask('RP-8-25+E2')).toBe('not_licensed');
    expect(await ask('RP-43-22')).toBe('superseded');
    expect(await ask('ODD-1')).toBe('unknown');
    expect(await ask('RP-99-99')).toBe('unknown');
    expect(await lookupStandardLicence(env, partner, 'RP-43-22')).toEqual({ licence: 'superseded', supersededBy: 'RP-43-25' });

    const narrow = await licensedTo({ collections: ['Roadway'] });
    expect(await isStandardLicensed(narrow.env, narrow.partner, 'RP-10-20')).toBe('not_licensed');
    expect(await isStandardLicensed(narrow.env, narrow.partner, 'RP-8-25+E2')).toBe('ok');
  });

  it('throws rather than answer when D1 fails', async () => {
    const { env, partner } = await licensedTo({});
    env.DB.failWith('down');
    await expect(isStandardLicensed(env, partner, 'RP-10-20')).rejects.toThrow();
  });

  it('keeps deprecated and excluded rows out of a licence to everything', () => {
    const ctx = { licensed: 'all', excluded: new Set(['ls-1']) };
    expect(isEntitledStandard(ctx, { id: 'RP-10-20', status: 'Active' })).toBe(true);
    expect(isEntitledStandard(ctx, { id: 'LS-1', status: 'Active' })).toBe(false);
    for (const row of [{ id: 'X', status: 'Deprecated' }, { id: 'X', status: null }, null, undefined]) {
      expect(isEntitledStandard(ctx, row)).toBe(false);
    }
    expect(isEntitledStandard({ ...ctx, licensed: new Set(['A']) }, { id: 'B', status: 'Active' })).toBe(false);
  });
});

describe('migration 0034', () => {
  it('surfaces as MigrationRequiredError when it has not been applied', async () => {
    const env = makeEnv({}, { migrated: false });
    for (const attempt of [
      () => listPartners(env), () => getPartner(env, 'x'), () => createPartner(env, { name: 'x' }, STAFF, NOW),
      () => updatePartner(env, 'x', {}, STAFF, NOW), () => suspendPartner(env, 'x', 'y', STAFF, NOW),
      () => listKeys(env, 'x'), () => revokeKey(env, 'x', 'y', STAFF, NOW), () => listAudit(env, 'x'),
      () => writeAudit(env, 'x', 'a', STAFF, {}, NOW),
    ]) await expect(attempt()).rejects.toBeInstanceOf(MigrationRequiredError);
  });

  it('passes any other failure through unchanged', async () => {
    const env = makeEnv();
    env.DB.failWith('network connection lost');
    await expect(listPartners(env)).rejects.toThrow('network connection lost');
  });

  it('can be applied twice, and rejects values outside its enums', async () => {
    const { env, partner } = await seeded();
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../migrations/0034_partner_api.sql', import.meta.url), 'utf8');
    await env.DB.exec(sql);
    expect(await getPartner(env, partner.id)).toEqual(partner);
    expect(() => env.DB.rows("UPDATE partners SET status = 'gone'")).toThrow(/CHECK/);
    expect(() => env.DB.rows('DELETE FROM partners')).toThrow(/FOREIGN KEY/);
  });

  it('defaults to the standard preset numbers', async () => {
    const env = makeEnv();
    env.DB.insert('partners', { id: 'p', name: 'n', slug: 's', id_salt: 'x', coverage_since: '2027-01-01', created_at: NOW, updated_at: NOW });
    expect(await getPartner(env, 'p')).toMatchObject(PRESETS.standard);
  });
});

describe('shared helpers', () => {
  it('never hands the salt to the admin view', async () => {
    const { partner } = await seeded();
    const view = toAdminPartner(partner);
    expect(view).not.toHaveProperty('idSalt');
    expect(view.name).toBe(partner.name);
  });

  it('counts days in UTC across month ends', () => {
    expect(utcDay(NOW)).toBe('2027-01-15');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('has a status and a message for every error code', () => {
    expect(Object.keys(PARTNER_ERRORS)).toHaveLength(22);
    for (const { status, message } of Object.values(PARTNER_ERRORS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(message).toMatch(/\.$/);
    }
  });
});

// The SQL features the metering module is built on, run against the same engine.
describe('the SQLite shim', () => {
  const QUOTA = `WITH lim(bucket,cap,exp) AS (VALUES (?2,?3,?4),(?5,?6,?7),(?8,?9,?10))
    INSERT INTO partner_counters(partner_id,bucket,count,expires_at)
    SELECT ?1,bucket,1,exp FROM lim
    WHERE NOT EXISTS (SELECT 1 FROM lim l JOIN partner_counters p ON p.partner_id=?1 AND p.bucket=l.bucket WHERE p.count>=l.cap)
    ON CONFLICT(partner_id,bucket) DO UPDATE SET count=count+1
    RETURNING bucket,count`;

  it('runs the contract §4 quota statement: all three buckets or none', async () => {
    const db = makePartnerTestDb();
    const spend = () => db.prepare(QUOTA).bind('p', 'm:1', 2, 9, 'd:1', 5, 9, 'M:1', 50, 9).all();
    expect((await spend()).results).toEqual([
      { bucket: 'm:1', count: 1 }, { bucket: 'd:1', count: 1 }, { bucket: 'M:1', count: 1 },
    ]);
    const second = await spend();
    expect(second.results.map(r => r.count)).toEqual([2, 2, 2]);
    expect(second.meta.changes).toBe(3);
    const third = await spend();
    expect(third.results).toEqual([]);
    expect(third.meta.changes).toBe(0);
    expect(db.rows('SELECT count FROM partner_counters')).toEqual([{ count: 2 }, { count: 2 }, { count: 2 }]);
  });

  it('runs a conditional ledger upsert in a batch where each statement sees the last', async () => {
    const db = makePartnerTestDb();
    const charge = key => db.prepare(
      `INSERT INTO partner_disclosures (partner_id, kind, record_key, record_id, standard_id, units, first_seen_day, last_seen_day)
       SELECT ?1, 'illuminance', ?2, ?2, 'RP-1', 1, ?3, ?3
       WHERE EXISTS (SELECT 1 FROM partner_disclosures WHERE partner_id = ?1 AND kind = 'illuminance' AND record_key = ?2)
          OR (SELECT COALESCE(SUM(units), 0) + 1 FROM partner_disclosures WHERE partner_id = ?1 AND kind = 'illuminance') <= ?4
       ON CONFLICT(partner_id, kind, record_key) DO UPDATE SET hits = hits + 1, last_seen_day = excluded.last_seen_day
       RETURNING record_key, hits`,
    ).bind('p', key, '2027-01-15', 2);
    const results = await db.batch(['a', 'b', 'c', 'a'].map(charge));
    expect(results.map(r => r.results)).toEqual([
      [{ record_key: 'a', hits: 1 }], [{ record_key: 'b', hits: 1 }], [], [{ record_key: 'a', hits: 2 }],
    ]);
  });

  it('rolls a failed batch back whole', async () => {
    const db = makePartnerTestDb();
    const add = id => db.prepare('INSERT INTO standards (id, title) VALUES (?, ?)').bind(id, 't');
    await expect(db.batch([add('A'), add('A')])).rejects.toThrow(/D1_ERROR.*UNIQUE/);
    expect(db.rows('SELECT * FROM standards')).toEqual([]);
  });

  it('behaves like D1 on json_each, raw, first and bad bindings', async () => {
    const db = makePartnerTestDb({
      standards: [{ id: 'A' }, { id: 'B' }], applications: [{ code: 'A_1', Standard: 'A', Hor_Lux: 300 }],
      definitions: [{ slug: 'lumen', text: 'unit' }],
    });
    const some = db.prepare('SELECT id FROM standards WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id');
    expect((await some.bind('["B","Z"]').all()).results).toEqual([{ id: 'B' }]);
    expect(await some.bind('["A","B"]').raw({ columnNames: true })).toEqual([['id'], ['A'], ['B']]);
    expect(await some.bind('["B"]').first('id')).toBe('B');
    expect(await some.bind('[]').first()).toBeNull();
    expect(await db.prepare('SELECT Hor_Lux, Active, Page_Number FROM applications').first()).toEqual({ Hor_Lux: 300, Active: 1, Page_Number: null });
    expect(await db.prepare('SELECT text FROM definitions').first('text')).toBe('unit');
    expect(() => some.bind(undefined)).toThrow(/D1_TYPE_ERROR/);
    await expect(some.all()).rejects.toThrow(/Wrong number/);
    await expect(db.prepare(`SELECT ${Array(101).fill('?').join(',')}`).bind(...Array(101).fill(1)).all()).rejects.toThrow(/too many/);
  });
});
