/**
 * Partners, their keys and their audit trail in D1 (migration 0034), and the
 * two decisions made from them: who is calling (authenticatePartner) and which
 * standards they are licensed for.
 *
 * Unlike the rest of Lens, nothing here fails open. The search cap and the
 * session cap let people through on a storage hiccup because a reader is
 * waiting; a partner key stands between a script and the dataset, so a read
 * that fails is a refusal.
 *
 * Every administrative write puts its audit row in the same db.batch() (one
 * transaction), so a change without a record of who made it cannot exist.
 */

import {
  constantTimeEqualHex, generateKey, hashKey, ipInCidrList, isValidCidr, newIdSalt, newPartnerId,
  parseKey,
} from './partner-keys';
import {
  ALL_SCOPES, MigrationRequiredError, PARTNER_ERRORS, PRESETS, isMissingPartnerTable, utcDay,
  withPartnerTables,
} from './partner-types';
import type {
  AdminPartner, Partner, PartnerAuditEntry, PartnerContext, PartnerErrorCode, PartnerKey,
  PartnerLimits, PartnerPreset, PartnerScope, StandardLicence,
} from './partner-types';

export { MigrationRequiredError, isMissingPartnerTable };

/** A field staff supplied is unusable. `message` is written to be shown to them. */
export class PartnerValidationError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'PartnerValidationError';
  }
}

/** The change collides with what is stored (a slug already taken). */
export class PartnerConflictError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'PartnerConflictError';
  }
}

// ─── Row mapping ──────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

const LIMIT_COLUMNS: Readonly<Record<keyof PartnerLimits, string>> = {
  ratePerMinute: 'rate_per_minute',
  dailyRequests: 'daily_requests',
  monthlyRequests: 'monthly_requests',
  illumDailyNew: 'illum_daily_new',
  illum30dNew: 'illum_30d_new',
  illumCoverageCap: 'illum_coverage_cap',
  illumPerStandardPct: 'illum_per_standard_pct',
  passageDailyNew: 'passage_daily_new',
  passage30dNew: 'passage_30d_new',
  passageCoverageCap: 'passage_coverage_cap',
  passagePerStandard: 'passage_per_standard',
  snippetChars: 'snippet_chars',
};
const LIMIT_FIELDS = Object.keys(LIMIT_COLUMNS) as (keyof PartnerLimits)[];

const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const time = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** An unreadable limit is 0 — nothing — rather than NaN, which no comparison stops. */
function count(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}
/** NULL is the one spelling of "unlimited". */
const budget = (v: unknown): number | null => (v === null ? null : count(v));

/**
 * A stored JSON list. NULL means "no restriction", so a value that will not
 * parse must not turn into null: it becomes a list whose one entry matches no
 * standard, no collection and no address.
 */
const UNREADABLE = '(unreadable)';
function list(v: unknown): string[] | null {
  if (v === null || v === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(String(v));
    if (Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) return parsed as string[];
  } catch { /* fall through */ }
  return [UNREADABLE];
}

function rowToPartner(r: Row): Partner {
  return {
    id: String(r.id),
    name: String(r.name),
    slug: String(r.slug),
    contactName: text(r.contact_name),
    contactEmail: text(r.contact_email),
    status: r.status === 'active' ? 'active' : 'suspended',
    preset: r.preset as PartnerPreset,
    scopes: String(r.scopes ?? '').split(',').map(s => s.trim())
      .filter((s): s is PartnerScope => (ALL_SCOPES as readonly string[]).includes(s)),
    standardsAllowlist: list(r.standards_allowlist),
    collections: list(r.collections),
    ipAllowlist: list(r.ip_allowlist),
    idSalt: String(r.id_salt ?? ''),
    snippetChars: count(r.snippet_chars),
    cacheTtlHours: count(r.cache_ttl_hours),
    termsVersion: text(r.terms_version),
    ratePerMinute: count(r.rate_per_minute),
    dailyRequests: count(r.daily_requests),
    monthlyRequests: count(r.monthly_requests),
    illumDailyNew: budget(r.illum_daily_new),
    illum30dNew: budget(r.illum_30d_new),
    illumCoverageCap: budget(r.illum_coverage_cap),
    illumPerStandardPct: budget(r.illum_per_standard_pct),
    passageDailyNew: budget(r.passage_daily_new),
    passage30dNew: budget(r.passage_30d_new),
    passageCoverageCap: budget(r.passage_coverage_cap),
    passagePerStandard: budget(r.passage_per_standard),
    coverageSince: String(r.coverage_since),
    autoSuspend: Number(r.auto_suspend) !== 0,
    agreementRef: text(r.agreement_ref),
    agreementEnds: text(r.agreement_ends),
    notes: text(r.notes),
    createdAt: Number(r.created_at),
    createdBy: text(r.created_by),
    updatedAt: Number(r.updated_at),
    updatedBy: text(r.updated_by),
    suspendedAt: time(r.suspended_at),
    suspendedBy: text(r.suspended_by),
    suspendedReason: text(r.suspended_reason),
  };
}

/** `prefix` is 'k_' when the key columns arrive in a join beside the partner's. */
function rowToKey(r: Row, prefix = ''): PartnerKey {
  const get = (column: string) => r[prefix + column];
  return {
    id: String(get('id')),
    partnerId: String(get('partner_id')),
    label: text(get('label')),
    last4: String(get('last4')),
    status: get('status') === 'active' ? 'active' : 'revoked',
    createdAt: Number(get('created_at')),
    createdBy: text(get('created_by')),
    expiresAt: time(get('expires_at')),
    revokedAt: time(get('revoked_at')),
    revokedBy: text(get('revoked_by')),
    lastUsedAt: time(get('last_used_at')),
    lastUsedIp: text(get('last_used_ip')),
  };
}

// key_hash is not listed: only the authentication join reads it.
const KEY_COLUMNS = [
  'id', 'partner_id', 'label', 'last4', 'status', 'created_at', 'created_by', 'expires_at',
  'revoked_at', 'revoked_by', 'last_used_at', 'last_used_ip',
];

/** The partner without its salt, for the admin API to serialize. */
export function toAdminPartner(partner: Partner): AdminPartner {
  const { idSalt: _idSalt, ...rest } = partner;
  return rest;
}

// ─── Validation of what staff enter ───────────────────────────────────────────

/** What staff may set. Status, coverage and identity have their own functions. */
export interface PartnerPatch extends Partial<PartnerLimits> {
  name?: string;
  contactName?: string | null;
  contactEmail?: string | null;
  /** Applies all of the preset's numbers; limits given alongside it override them. */
  preset?: PartnerPreset;
  scopes?: PartnerScope[];
  standardsAllowlist?: string[] | null;
  collections?: string[] | null;
  ipAllowlist?: string[] | null;
  cacheTtlHours?: number;
  termsVersion?: string | null;
  autoSuspend?: boolean;
  agreementRef?: string | null;
  agreementEnds?: string | null;
  notes?: string | null;
}

export interface CreatePartnerInput extends PartnerPatch {
  name: string;
  /** Unset → derived from the name. */
  slug?: string;
}

type FieldRule = { column: string; toColumn: (value: unknown, field: string) => string | number | null };

function invalid(field: string, message: string): never {
  throw new PartnerValidationError(field, message);
}

const optionalText = (max: number) => (value: unknown, field: string): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string') return invalid(field, `${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max) return invalid(field, `${field} must be at most ${max} characters.`);
  return trimmed || null;
};

const requiredText = (max: number) => (value: unknown, field: string): string =>
  optionalText(max)(value, field) ?? invalid(field, `${field} is required.`);

const integer = (min: number, max: number) => (value: unknown, field: string): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : invalid(field, `${field} must be a whole number from ${min} to ${max}.`);

/** Unlimited has to be said as null; it is never what a blank or a typo becomes. */
const integerOrUnlimited = (min: number, max: number) => (value: unknown, field: string): number | null =>
  value === null ? null : integer(min, max)(value, field);

const stringList = (max: number, check?: (entry: string) => boolean, what = 'entry') =>
  (value: unknown, field: string): string | null => {
    if (value === null) return null;
    if (!Array.isArray(value)) return invalid(field, `${field} must be a list.`);
    if (value.length > max) return invalid(field, `${field} can hold at most ${max} entries.`);
    const entries = value.map(entry => {
      const trimmed = typeof entry === 'string' ? entry.trim() : '';
      if (!trimmed || trimmed.length > 200 || (check && !check(trimmed))) {
        return invalid(field, `"${String(entry).slice(0, 60)}" is not a valid ${what}.`);
      }
      return trimmed;
    });
    return JSON.stringify([...new Set(entries)]);
  };

const calendarDay = (value: unknown, field: string): string | null => {
  const day = optionalText(10)(value, field);
  if (day === null) return null;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  // The round trip refuses 2027-02-30, which Date.parse may roll into March.
  return Number.isFinite(ms) && utcDay(ms / 1000) === day
    ? day : invalid(field, `${field} must be a date as YYYY-MM-DD.`);
};

const MAX_COUNT = 100_000_000;
const quota = integer(0, MAX_COUNT);
/**
 * The limit of PARTNER_RATE_LIMITER in wrangler.toml, which sheds a key's
 * traffic before the quota is looked at: a higher number here would be promised
 * to the partner in /me and never honoured.
 */
export const MAX_RATE_PER_MINUTE = 600;
const units = integerOrUnlimited(0, MAX_COUNT);

const FIELD_RULES: Readonly<Record<Exclude<keyof PartnerPatch, 'preset'>, FieldRule>> = {
  name: { column: 'name', toColumn: requiredText(120) },
  contactName: { column: 'contact_name', toColumn: optionalText(120) },
  contactEmail: {
    column: 'contact_email',
    toColumn: (value, field) => {
      const email = optionalText(254)(value, field)?.toLowerCase() ?? null;
      return email === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        ? email : invalid(field, `${field} is not an email address.`);
    },
  },
  scopes: {
    column: 'scopes',
    toColumn: (value, field) => {
      if (!Array.isArray(value) || value.length === 0) return invalid(field, 'Choose at least one scope.');
      const unknown = value.find(s => !(ALL_SCOPES as readonly unknown[]).includes(s));
      if (unknown !== undefined) return invalid(field, `"${String(unknown).slice(0, 60)}" is not a scope.`);
      // Stored in one order, so an audit diff shows changes and not reshuffles.
      return ALL_SCOPES.filter(s => value.includes(s)).join(',');
    },
  },
  standardsAllowlist: { column: 'standards_allowlist', toColumn: stringList(500, undefined, 'standard id') },
  collections: { column: 'collections', toColumn: stringList(50, undefined, 'collection') },
  ipAllowlist: { column: 'ip_allowlist', toColumn: stringList(100, isValidCidr, 'IP address or CIDR range') },
  cacheTtlHours: { column: 'cache_ttl_hours', toColumn: integer(0, 720) },
  termsVersion: { column: 'terms_version', toColumn: optionalText(40) },
  autoSuspend: {
    column: 'auto_suspend',
    toColumn: (value, field) =>
      typeof value === 'boolean' ? Number(value) : invalid(field, `${field} must be true or false.`),
  },
  agreementRef: { column: 'agreement_ref', toColumn: optionalText(200) },
  agreementEnds: { column: 'agreement_ends', toColumn: calendarDay },
  notes: { column: 'notes', toColumn: optionalText(4000) },
  ratePerMinute: { column: LIMIT_COLUMNS.ratePerMinute, toColumn: integer(0, MAX_RATE_PER_MINUTE) },
  dailyRequests: { column: LIMIT_COLUMNS.dailyRequests, toColumn: quota },
  monthlyRequests: { column: LIMIT_COLUMNS.monthlyRequests, toColumn: quota },
  illumDailyNew: { column: LIMIT_COLUMNS.illumDailyNew, toColumn: units },
  illum30dNew: { column: LIMIT_COLUMNS.illum30dNew, toColumn: units },
  illumCoverageCap: { column: LIMIT_COLUMNS.illumCoverageCap, toColumn: units },
  illumPerStandardPct: { column: LIMIT_COLUMNS.illumPerStandardPct, toColumn: integerOrUnlimited(0, 100) },
  passageDailyNew: { column: LIMIT_COLUMNS.passageDailyNew, toColumn: units },
  passage30dNew: { column: LIMIT_COLUMNS.passage30dNew, toColumn: units },
  passageCoverageCap: { column: LIMIT_COLUMNS.passageCoverageCap, toColumn: units },
  passagePerStandard: { column: LIMIT_COLUMNS.passagePerStandard, toColumn: units },
  // Stored excerpts are 500 characters; the ceiling keeps a snippet a snippet.
  snippetChars: { column: LIMIT_COLUMNS.snippetChars, toColumn: integer(40, 500) },
};

const isLimitField = (field: string): field is keyof PartnerLimits => field in LIMIT_COLUMNS;

/** Validate a patch into column values. An unlisted field is an error, not a no-op. */
function patchColumns(patch: PartnerPatch): Map<string, string | number | null> {
  const columns = new Map<string, string | number | null>();
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined || field === 'preset') continue;
    if (!Object.hasOwn(FIELD_RULES, field)) invalid(field, `${field.slice(0, 60)} cannot be changed.`);
    const rule = FIELD_RULES[field as keyof typeof FIELD_RULES];
    columns.set(rule.column, rule.toColumn(value, field));
  }
  return columns;
}

const PRESET_NAMES: readonly PartnerPreset[] = ['evaluation', 'standard', 'enterprise', 'custom'];

function checkPreset(value: unknown): PartnerPreset {
  return PRESET_NAMES.includes(value as PartnerPreset)
    ? value as PartnerPreset : invalid('preset', `"${String(value).slice(0, 60)}" is not a preset.`);
}

function slugify(name: string): string {
  return name.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
}

// ─── Audit ────────────────────────────────────────────────────────────────────

function auditStatement(
  env: Env, partnerId: string, action: string, actor: string, detail: unknown, now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    'INSERT INTO partner_audit (ts, actor, partner_id, action, detail) VALUES (?, ?, ?, ?, ?)',
  ).bind(now, actor, partnerId, action, JSON.stringify(detail ?? {}));
}

/** For an action that lives outside this module (acknowledging an alert, an export). */
export async function writeAudit(
  env: Env, partnerId: string, action: string, actor: string, detail: unknown, now: number,
): Promise<void> {
  await withPartnerTables(() => auditStatement(env, partnerId, action, actor, detail, now).run());
}

/** Newest first. */
export async function listAudit(env: Env, partnerId: string, limit = 100): Promise<PartnerAuditEntry[]> {
  const { results } = await withPartnerTables(() => env.DB.prepare(
    'SELECT id, ts, actor, partner_id, action, detail FROM partner_audit WHERE partner_id = ? ORDER BY id DESC LIMIT ?',
  ).bind(partnerId, limit).all<Row>());
  return results.map(r => {
    let detail: unknown = null;
    try { detail = JSON.parse(String(r.detail)); } catch { /* shown as null */ }
    return {
      id: Number(r.id), ts: Number(r.ts), actor: String(r.actor),
      partnerId: String(r.partner_id), action: String(r.action), detail,
    };
  });
}

// ─── Partners ─────────────────────────────────────────────────────────────────

async function readPartner(env: Env, column: 'id' | 'slug', value: string): Promise<Partner | null> {
  const row = await withPartnerTables(() =>
    env.DB.prepare(`SELECT * FROM partners WHERE ${column} = ?`).bind(value).first<Row>());
  return row ? rowToPartner(row) : null;
}

export const getPartner = (env: Env, id: string): Promise<Partner | null> => readPartner(env, 'id', id);
export const getPartnerBySlug = (env: Env, slug: string): Promise<Partner | null> => readPartner(env, 'slug', slug);

export async function listPartners(env: Env): Promise<Partner[]> {
  const { results } = await withPartnerTables(() =>
    env.DB.prepare('SELECT * FROM partners ORDER BY name COLLATE NOCASE, id').all<Row>());
  return results.map(rowToPartner);
}

/** The partner a write just touched; gone is impossible, since partners are never deleted. */
async function reread(env: Env, id: string): Promise<Partner> {
  const partner = await getPartner(env, id);
  if (!partner) throw new Error('partner row missing after write');
  return partner;
}

/**
 * Create a partner from a preset, with any field overridden.
 *
 * The defaults are the cautious ones: the evaluation numbers and the catalog
 * scope, so a form submitted half-filled grants the least there is. Preset
 * 'custom' starts from evaluation too.
 */
export async function createPartner(
  env: Env, input: CreatePartnerInput, actor: string, now: number,
): Promise<Partner> {
  const { slug: givenSlug, ...patch } = input;
  if (patch.name === undefined) invalid('name', 'name is required.');
  const asked = checkPreset(patch.preset ?? 'evaluation');
  const limits = PRESETS[asked === 'custom' ? 'evaluation' : asked];

  const columns = new Map<string, string | number | null>(
    LIMIT_FIELDS.map(field => [LIMIT_COLUMNS[field], limits[field]]),
  );
  columns.set('scopes', 'catalog');
  const overrides = patchColumns(patch);
  const departs = LIMIT_FIELDS.some(field => {
    const column = LIMIT_COLUMNS[field];
    return overrides.has(column) && overrides.get(column) !== limits[field];
  });
  for (const [column, value] of overrides) columns.set(column, value);

  const slug = givenSlug === undefined ? slugify(String(columns.get('name'))) : givenSlug;
  if (typeof slug !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 60) {
    invalid('slug', 'slug must be lowercase letters, digits and single hyphens (at most 60).');
  }
  if (await getPartnerBySlug(env, slug)) {
    throw new PartnerConflictError('slug', `A partner with the slug "${slug}" already exists.`);
  }

  const id = newPartnerId();
  const preset: PartnerPreset = departs ? 'custom' : asked;
  for (const [column, value] of Object.entries({
    id, slug, preset, status: 'active', id_salt: newIdSalt(), coverage_since: utcDay(now),
    created_at: now, created_by: actor, updated_at: now, updated_by: actor,
  })) columns.set(column, value);

  // Everything the creator chose, under the column names an update's diff uses.
  // From the validated overrides, so the salt cannot be among them.
  const limitColumns = new Set(Object.values(LIMIT_COLUMNS));
  const chosen = Object.fromEntries([...overrides]
    .filter(([column, value]) => value !== null && !limitColumns.has(column)));

  const names = [...columns.keys()];
  try {
    await withPartnerTables(() => env.DB.batch([
      env.DB.prepare(
        `INSERT INTO partners (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      ).bind(...columns.values()),
      auditStatement(env, id, 'partner.create', actor, {
        name: columns.get('name'), slug, preset, scopes: columns.get('scopes'),
        // 1 is the column's default when the creator did not say.
        auto_suspend: 1,
        ...chosen,
        limits: Object.fromEntries(LIMIT_FIELDS.map(f => [f, columns.get(LIMIT_COLUMNS[f])])),
      }, now),
    ]));
  } catch (err) {
    // Two people creating the same partner at once both pass the check above.
    if (/UNIQUE constraint failed: partners\.slug/i.test(String(err))) {
      throw new PartnerConflictError('slug', `A partner with the slug "${slug}" already exists.`);
    }
    throw err;
  }
  return reread(env, id);
}

/**
 * Change a partner. Only the fields of PartnerPatch exist here; anything else is
 * a PartnerValidationError. Changing a limit makes the preset 'custom' — unless
 * the same call names the preset those limits came from. null = no such partner.
 */
export async function updatePartner(
  env: Env, id: string, patch: PartnerPatch, actor: string, now: number,
): Promise<Partner | null> {
  const current = await withPartnerTables(() =>
    env.DB.prepare('SELECT * FROM partners WHERE id = ?').bind(id).first<Row>());
  if (!current) return null;

  const columns = new Map<string, string | number | null>();
  let preset = current.preset as PartnerPreset;
  if (patch.preset !== undefined) {
    preset = checkPreset(patch.preset);
    if (preset !== 'custom') {
      for (const field of LIMIT_FIELDS) columns.set(LIMIT_COLUMNS[field], PRESETS[preset][field]);
    }
  }
  for (const [column, value] of patchColumns(patch)) {
    const before = columns.has(column) ? columns.get(column) : current[column];
    if (Object.keys(patch).some(f => isLimitField(f) && LIMIT_COLUMNS[f] === column) && value !== before) {
      preset = 'custom';
    }
    columns.set(column, value);
  }
  columns.set('preset', preset);

  const changed = [...columns].filter(([column, value]) => value !== current[column]);
  if (changed.length === 0) return rowToPartner(current);

  await withPartnerTables(() => env.DB.batch([
    env.DB.prepare(
      `UPDATE partners SET ${changed.map(([column]) => `${column} = ?`).join(', ')}, updated_at = ?, updated_by = ? WHERE id = ?`,
    ).bind(...changed.map(([, value]) => value), now, actor, id),
    auditStatement(env, id, 'partner.update', actor, {
      changes: Object.fromEntries(changed.map(([column, value]) => [column, { from: current[column], to: value }])),
    }, now),
  ]));
  return reread(env, id);
}

/**
 * Audit row and change together, both conditional on `state`. The audit goes
 * first because the update is what makes the condition stop holding; repeating
 * the call therefore changes nothing and records nothing.
 */
async function transition(
  env: Env, id: string, state: string, set: string, setValues: (string | number)[],
  action: string, actor: string, detail: unknown, now: number,
): Promise<Partner | null> {
  await withPartnerTables(() => env.DB.batch([
    env.DB.prepare(
      `INSERT INTO partner_audit (ts, actor, partner_id, action, detail)
       SELECT ?, ?, id, ?, ? FROM partners WHERE id = ? AND status = ?`,
    ).bind(now, actor, action, JSON.stringify(detail), id, state),
    env.DB.prepare(
      `UPDATE partners SET ${set}, updated_at = ?, updated_by = ? WHERE id = ? AND status = ?`,
    ).bind(...setValues, now, actor, id, state),
  ]));
  return getPartner(env, id);
}

/**
 * Stop a partner's access from the next request on. Already suspended: left as
 * it is, so the first reason stands. null = no such partner.
 */
export async function suspendPartner(
  env: Env, id: string, reason: string, actor: string, now: number,
): Promise<Partner | null> {
  const why = requiredText(500)(reason, 'reason');
  return transition(
    env, id, 'active',
    "status = 'suspended', suspended_at = ?, suspended_by = ?, suspended_reason = ?", [now, actor, why],
    'partner.suspend', actor, { reason: why }, now,
  );
}

/** Restore access. The ledger, budgets and quotas are untouched. null = no such partner. */
export async function resumePartner(
  env: Env, id: string, actor: string, now: number,
): Promise<Partner | null> {
  return transition(
    env, id, 'suspended',
    "status = 'active', suspended_at = NULL, suspended_by = NULL, suspended_reason = NULL", [],
    'partner.resume', actor, {}, now,
  );
}

/**
 * Start the coverage and per-standard caps over from today (a renewed
 * agreement). The ledger stays: what the partner already holds remains free to
 * repeat, and today's disclosures still count, since coverageSince is a day.
 */
export async function resetCoverage(
  env: Env, id: string, reason: string, actor: string, now: number,
): Promise<Partner | null> {
  const why = requiredText(500)(reason, 'reason');
  const partner = await getPartner(env, id);
  if (!partner) return null;
  const today = utcDay(now);
  await withPartnerTables(() => env.DB.batch([
    env.DB.prepare('UPDATE partners SET coverage_since = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .bind(today, now, actor, id),
    auditStatement(env, id, 'partner.coverage_reset', actor, {
      reason: why, from: partner.coverageSince, to: today,
    }, now),
  ]));
  return reread(env, id);
}

// ─── Keys ─────────────────────────────────────────────────────────────────────

/**
 * Issue a key. `token` is in the return value and nowhere else: it is not
 * stored, audited or logged, so it cannot be shown a second time.
 * null = no such partner.
 */
export async function createKey(
  env: Env, partnerId: string, input: { label?: string | null; expiresAt?: number | null },
  actor: string, now: number,
): Promise<{ key: PartnerKey; token: string } | null> {
  const label = optionalText(80)(input.label ?? null, 'label');
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null && !(Number.isInteger(expiresAt) && expiresAt > now)) {
    invalid('expiresAt', 'expiresAt must be a time in the future.');
  }
  if (!(await getPartner(env, partnerId))) return null;

  const { keyId, token } = generateKey();
  const last4 = token.slice(-4);
  await withPartnerTables(async () => env.DB.batch([
    env.DB.prepare(
      `INSERT INTO partner_keys (id, partner_id, label, key_hash, last4, status, created_at, created_by, expires_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).bind(keyId, partnerId, label, await hashKey(token), last4, now, actor, expiresAt),
    auditStatement(env, partnerId, 'key.create', actor, { key_id: keyId, label, expires_at: expiresAt }, now),
  ]));
  return {
    token,
    key: {
      id: keyId, partnerId, label, last4, status: 'active', createdAt: now, createdBy: actor,
      expiresAt, revokedAt: null, revokedBy: null, lastUsedAt: null, lastUsedIp: null,
    },
  };
}

/** Newest first, revoked ones included. */
export async function listKeys(env: Env, partnerId: string): Promise<PartnerKey[]> {
  const { results } = await withPartnerTables(() => env.DB.prepare(
    `SELECT ${KEY_COLUMNS.join(', ')} FROM partner_keys WHERE partner_id = ? ORDER BY created_at DESC, id`,
  ).bind(partnerId).all<Row>());
  return results.map(r => rowToKey(r));
}

/**
 * Revoke a key, for good. The partner id has to match too, so a key id pasted
 * under the wrong partner does nothing. Revoking twice keeps the first record.
 * null = this partner has no such key.
 */
export async function revokeKey(
  env: Env, partnerId: string, keyId: string, actor: string, now: number,
): Promise<PartnerKey | null> {
  await withPartnerTables(() => env.DB.batch([
    env.DB.prepare(
      `INSERT INTO partner_audit (ts, actor, partner_id, action, detail)
       SELECT ?, ?, partner_id, 'key.revoke', ? FROM partner_keys WHERE id = ? AND partner_id = ? AND status = 'active'`,
    ).bind(now, actor, JSON.stringify({ key_id: keyId }), keyId, partnerId),
    env.DB.prepare(
      "UPDATE partner_keys SET status = 'revoked', revoked_at = ?, revoked_by = ? WHERE id = ? AND partner_id = ? AND status = 'active'",
    ).bind(now, actor, keyId, partnerId),
  ]));
  return (await listKeys(env, partnerId)).find(k => k.id === keyId) ?? null;
}

const LAST_USED_THROTTLE_SECONDS = 5 * 60;

/**
 * Note that a key was used. At most one write per key every five minutes: staff
 * need "is this key still in use", not a write per request. Runs deferred
 * (ctx.waitUntil), so it swallows its own failure.
 */
export async function touchKeyLastUsed(
  env: Env, key: PartnerKey, ip: string | null, now: number,
): Promise<void> {
  if (key.lastUsedAt !== null && key.lastUsedAt > now - LAST_USED_THROTTLE_SECONDS) return;
  try {
    await env.DB.prepare(
      'UPDATE partner_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)',
    ).bind(now, ip, key.id, now - LAST_USED_THROTTLE_SECONDS).run();
  } catch (err) {
    console.error('partner key last_used write failed (non-fatal):', err instanceof Error ? err.message : String(err));
  }
}

// ─── Licence ──────────────────────────────────────────────────────────────────

/** PARTNER_API_EXCLUDED_STANDARDS as a lower-cased set: withheld from every partner. */
export function excludedStandards(env: Env): Set<string> {
  return new Set(
    String(env.PARTNER_API_EXCLUDED_STANDARDS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  );
}

/**
 * The names in a stored `standards.collection`. It can hold two joined by ' · '
 * ("Practice · Lighting Science Collection"): sync-metadata.js appends the
 * Vitrium tag to the folder name. A licence for either covers the document.
 */
export function collectionNames(stored: string | null | undefined): string[] {
  return String(stored ?? '').split(' · ').map(s => s.trim()).filter(Boolean);
}

/**
 * 'all' for a partner with no allowlist and no collections, otherwise the ids of
 * the Active standards they are licensed for (allowlist ∪ collections, minus the
 * global exclusions).
 *
 * 'all' still leaves out deprecated and excluded standards — see
 * PartnerContext.licensed for how to test one.
 */
export async function resolveLicensedStandards(
  env: Env, partner: Partner,
): Promise<'all' | Set<string>> {
  if (partner.standardsAllowlist === null && partner.collections === null) return 'all';
  const ids = new Set((partner.standardsAllowlist ?? []).map(id => id.toLowerCase()));
  const names = new Set((partner.collections ?? []).map(name => name.toLowerCase()));
  const excluded = excludedStandards(env);

  // The whole Active catalogue is ~130 rows, and matching here rather than in
  // SQL keeps one rule for collection names and stays under D1's 100 parameters.
  const { results } = await env.DB.prepare(
    "SELECT id, collection FROM standards WHERE status = 'Active'",
  ).all<{ id: string; collection: string | null }>();
  return new Set(results.filter(({ id, collection }) =>
    !excluded.has(id.toLowerCase()) && (
      ids.has(id.toLowerCase())
      || names.has(String(collection ?? '').trim().toLowerCase())
      || collectionNames(collection).some(name => names.has(name.toLowerCase()))
    )).map(r => r.id));
}

/**
 * May this partner be shown content of this standards row? The check every
 * record goes through. Pass the row as read from D1; a missing row, a status
 * other than exactly 'Active', and an excluded id are all "no".
 */
export function isEntitledStandard(
  ctx: Pick<PartnerContext, 'licensed' | 'excluded'>,
  row: { id: string; status: string | null } | null | undefined,
): boolean {
  if (!row || row.status !== 'Active') return false;
  if (ctx.excluded.has(row.id.toLowerCase())) return false;
  return ctx.licensed === 'all' || ctx.licensed.has(row.id);
}

/**
 * The same question for a standard the partner NAMED, with the reason — and the
 * replacement, for a superseded one. A D1 failure throws; it is never 'ok'.
 */
export async function lookupStandardLicence(
  env: Env, partner: Partner, standardId: string,
): Promise<{ licence: StandardLicence; supersededBy: string | null }> {
  const row = await env.DB.prepare('SELECT id, status, superseded_by FROM standards WHERE id = ?')
    .bind(standardId).first<{ id: string; status: string | null; superseded_by: string | null }>();
  const answer = (licence: StandardLicence) => ({
    licence, supersededBy: licence === 'superseded' ? row?.superseded_by || null : null,
  });
  if (!row) return answer('unknown');
  const excluded = excludedStandards(env);
  if (excluded.has(row.id.toLowerCase())) return answer('not_licensed');
  if (row.status === 'Deprecated') return answer('superseded');
  if (row.status !== 'Active') return answer('unknown');
  const licensed = await resolveLicensedStandards(env, partner);
  return answer(isEntitledStandard({ licensed, excluded }, row) ? 'ok' : 'not_licensed');
}

export async function isStandardLicensed(
  env: Env, partner: Partner, standardId: string,
): Promise<StandardLicence> {
  return (await lookupStandardLicence(env, partner, standardId)).licence;
}

// ─── Authentication ───────────────────────────────────────────────────────────

export type AuthFailureCode = Extract<
  PartnerErrorCode, 'invalid_key' | 'partner_suspended' | 'ip_not_allowed' | 'service_unavailable'
>;

export type PartnerAuthResult =
  | { ok: true; ctx: PartnerContext }
  | {
      ok: false;
      status: number;
      code: AuthFailureCode;
      /** Whose key id was presented, for the rollup. Internal — not for the response. */
      partnerId?: string;
      /** For the response, in place of the code's general message. */
      message?: string;
    };

function refuse(code: AuthFailureCode, partnerId?: string, message?: string): PartnerAuthResult {
  return {
    ok: false, status: PARTNER_ERRORS[code].status, code,
    ...(partnerId ? { partnerId } : {}), ...(message ? { message } : {}),
  };
}

/** Good through the last day named, in UTC. A date that cannot be read has passed. */
function agreementEnded({ agreementEnds }: Partner, now: number): boolean {
  if (agreementEnds === null) return false;
  return !/^\d{4}-\d{2}-\d{2}$/.test(agreementEnds) || utcDay(now) > agreementEnds;
}

/** Compared against when the key id is unknown, so that path does the same work. */
const NO_HASH = '0'.repeat(64);

/**
 * Contract §2, in order: shape → key exists and hash matches → key active → not
 * expired → partner active → address allowed.
 *
 * The first four are one answer (401 invalid_key) so that a caller cannot learn
 * which key ids exist or which were revoked; the last two are only reachable
 * with a genuine key. Any D1 failure is 503.
 */
export async function authenticatePartner(
  env: Env, request: Request, now: number,
): Promise<PartnerAuthResult> {
  const header = /^Bearer +(\S+)$/i.exec(request.headers.get('authorization') ?? '');
  const token = header?.[1] ?? '';
  const parsed = parseKey(token);
  if (!parsed) return refuse('invalid_key');

  try {
    const [presented, row] = await Promise.all([
      hashKey(token),
      env.DB.prepare(
        `SELECT p.*, k.key_hash AS k_key_hash, ${KEY_COLUMNS.map(c => `k.${c} AS k_${c}`).join(', ')}
         FROM partner_keys k JOIN partners p ON p.id = k.partner_id WHERE k.id = ?`,
      ).bind(parsed.keyId).first<Row>(),
    ]);
    const matches = constantTimeEqualHex(presented, String(row?.k_key_hash ?? NO_HASH));
    if (!row) return refuse('invalid_key');

    const partner = rowToPartner(row);
    const key = rowToKey(row, 'k_');
    if (!matches) return refuse('invalid_key', partner.id);
    if (key.status !== 'active') return refuse('invalid_key', partner.id);
    // `!(now < …)` rather than `now >= …`: an unreadable expiry counts as expired.
    if (key.expiresAt !== null && !(now < key.expiresAt)) return refuse('invalid_key', partner.id);
    if (partner.status !== 'active') return refuse('partner_suspended', partner.id);
    if (agreementEnded(partner, now)) {
      return refuse('partner_suspended', partner.id, 'The agreement for this account has ended. Contact IES.');
    }
    // With an allowlist, a request without CF-Connecting-IP is refused too.
    if (!ipInCidrList(request.headers.get('cf-connecting-ip'), partner.ipAllowlist)) {
      return refuse('ip_not_allowed', partner.id);
    }

    const licensed = await resolveLicensedStandards(env, partner);
    return { ok: true, ctx: { partner, key, licensed, excluded: excludedStandards(env) } };
  } catch (err) {
    console.error('partner authentication unavailable:', err instanceof Error ? err.message : String(err));
    return refuse('service_unavailable');
  }
}
