/**
 * Partner API monitoring (contract §5): what looks like harvesting or misuse,
 * stored as one alert per partner, day and kind, mailed to staff, and — for the
 * one pattern that means the dataset is being walked through, the daily budget
 * nearly used up several days running — answered by suspending the partner.
 * Filling a per-standard cap does not suspend: the cap itself already stops the
 * copying, and at its floor of 10 units ordinary use can reach it.
 *
 * Two entry points feed it. evaluateInlineAlerts looks at one reservation,
 * with no I/O of its own. runDailyPartnerChecks is the cron, for what only
 * shows across requests, partners or days — and, since the inline alerts are
 * written after the response and can be lost, for the budgets once more.
 *
 * Nothing here throws: alerting is deferred work beside an answer that has
 * already been decided. The budgets, not these alerts, are what bound
 * disclosure.
 */

import { describeSendError, isEmailAddress } from './email';
import { getDayBudgets } from './partner-metering';
import { listPartners, suspendPartner } from './partner-store';
import {
  UNKNOWN_PARTNER_ID, addDays, isMissingPartnerTable, utcDay,
} from './partner-types';
import type {
  AlertDraft, AlertKind, AlertSeverity, BudgetReason, BudgetRefusal, BudgetStatus, BudgetWindow, DisclosureKind, Partner,
  PartnerAnomalyModule,
} from './partner-types';

const BUDGET_THRESHOLDS: ReadonlyArray<{ pct: 50 | 80 | 100; severity: AlertSeverity }> = [
  { pct: 50, severity: 'info' },
  { pct: 80, severity: 'warn' },
  { pct: 100, severity: 'critical' },
];
/** High novelty: more than 70 % of at least this many returned records were new. */
const NOVELTY_MIN_RETURNS = 50;
const NOVELTY_PCT = 70;
const AUTH_FAILURE_LIMIT = 50;
const STREAK_DAYS = 3;
const STREAK_PCT = 80;
/** Alert detail is read by people; a long list adds nothing to the first few. */
const DETAIL_LIST_MAX = 10;

const SENDER = { email: 'noreply@lensy.ies.org', name: 'IES Lens' };

const DATA_GROUP: Readonly<Record<DisclosureKind, string>> = {
  illuminance: 'illuminance values',
  passage: 'text passages',
};

const WINDOW_NAME: Readonly<Record<string, string>> = {
  daily: 'daily', rolling_30d: '30-day', coverage: 'coverage',
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Integer arithmetic, so 80 % of a cap is not lost to a float. */
const atLeast = (used: number, cap: number, pct: number): boolean => used * 100 >= cap * pct;

const moreThanNovel = (newUnits: number, returned: number): boolean =>
  returned >= NOVELTY_MIN_RETURNS && newUnits * 100 > returned * NOVELTY_PCT;

function noveltyDraft(kind: DisclosureKind, newUnits: number, returned: number): AlertDraft {
  return {
    kind: `high_novelty:${kind}`,
    severity: 'warn',
    detail: {
      data_group: kind,
      new_units: newUnits,
      returned_records: returned,
      new_pct: Math.round((newUnits * 100) / returned),
    },
  };
}

// ─── Inline ───────────────────────────────────────────────────────────────────

/**
 * The alerts one reservation caused. Budget and per-standard alerts fire on the
 * crossing (below before, at or above after), so a partner sitting at a limit
 * does not raise them again with every request.
 *
 * `refusals` covers a cap that is spent without being reached: a limit pair is 2
 * units, so 14 of 15 can be the end. That state has no crossing to see, and is
 * reported whenever it turns a record away; the store keeps one a day.
 */
export function evaluateInlineAlerts(
  _partner: Partner, before: BudgetStatus, after: BudgetStatus, kind: DisclosureKind,
  refusals: readonly BudgetRefusal[] = [],
): AlertDraft[] {
  const was = before[kind];
  const is = after[kind];
  const drafts: AlertDraft[] = [];
  const refused = refusals.filter(r => r.kind === kind);
  const windows: Array<[BudgetReason, BudgetWindow, BudgetWindow]> = [
    ['daily', was.daily, is.daily],
    ['rolling_30d', was.rolling30d, is.rolling30d],
    ['coverage', was.coverage, is.coverage],
  ];

  for (const { pct, severity } of BUDGET_THRESHOLDS) {
    const crossed = windows.flatMap(([window, from, to]) =>
      to.cap !== null && to.cap > 0 && !atLeast(from.used, to.cap, pct)
        && (atLeast(to.used, to.cap, pct) || (pct === 100 && refused.some(r => r.budget === window)))
        ? [{ window, used: to.used, cap: to.cap, pct: Math.round((to.used * 100) / to.cap) }]
        : []);
    if (crossed.length) {
      drafts.push({
        kind: `budget_${pct}:${kind}`,
        severity,
        detail: { data_group: kind, threshold_pct: pct, windows: crossed },
      });
    }
  }

  const usedBefore = new Map(was.perStandard.map(s => [s.standardId, s.used]));
  const outOfRoom = new Set(refused.filter(r => r.budget === 'per_standard').map(r => r.standardId));
  const reached = is.perStandard.flatMap(s =>
    s.cap !== null && (s.used >= s.cap || outOfRoom.has(s.standardId)) && (usedBefore.get(s.standardId) ?? 0) < s.cap
      ? [{ standard_id: s.standardId, used: s.used, cap: s.cap }]
      : []);
  if (reached.length) {
    drafts.push({
      kind: `standard_cap_reached:${kind}`,
      severity: kind === 'illuminance' ? 'critical' : 'warn',
      detail: { data_group: kind, standards: reached.slice(0, DETAIL_LIST_MAX) },
    });
  }

  // Both numbers are taken from BEFORE: the request log is written after the
  // response, so returnedToday does not yet count this request and pairing it
  // with the units just charged would overstate the ratio. The cron sees the
  // whole day.
  if (is.daily.used > was.daily.used && moreThanNovel(was.daily.used, was.returnedToday)) {
    drafts.push(noveltyDraft(kind, was.daily.used, was.returnedToday));
  }
  return drafts;
}

// ─── Plain English ────────────────────────────────────────────────────────────

export interface AlertDescription {
  title: string;
  sentence: string;
  recommendedAction: string;
}

type Loose = Record<string, unknown>;
const items = (v: unknown): Loose[] => (Array.isArray(v) ? v.filter((x): x is Loose => !!x && typeof x === 'object') : []);
const num = (v: unknown): string => (typeof v === 'number' ? v.toLocaleString('en-US') : 'an unknown number of');

/** For the staff console and the alert email. Tolerates a detail that did not survive storage. */
export function describeAlert(alert: { kind: AlertKind | string; detail?: unknown }): AlertDescription {
  const [name, group] = String(alert.kind).split(':');
  const data = DATA_GROUP[group as DisclosureKind] ?? 'data';
  const d = (alert.detail && typeof alert.detail === 'object' ? alert.detail : {}) as Loose;
  const suspension = d.auto_suspended === true
    ? ' The partner was suspended automatically.'
    : d.auto_suspend_failed === true ? ' Automatic suspension FAILED; the partner may still have access.' : '';
  const review = d.auto_suspended === true
    ? 'Review the request log and coverage with the partner before resuming access.'
    : d.auto_suspend_failed === true ? 'Suspend the partner by hand, then review the request log.' : null;

  const budget = /^budget_(50|80|100)$/.exec(name ?? '');
  if (budget) {
    const pct = budget[1];
    const used = items(d.windows)
      .map(w => `${num(w.used)} of ${num(w.cap)} (${WINDOW_NAME[String(w.window)] ?? String(w.window)})`)
      .join(', ');
    return {
      title: `${pct}% of a budget for ${data} used`,
      sentence: pct === '100'
        ? `A budget for new ${data} has no room for further records${used ? `: ${used}` : ''}.`
        : `The partner has used at least ${pct}% of a budget for new ${data}${used ? `: ${used}` : ''}.`,
      recommendedAction: pct === '100'
        ? 'New records are now withheld. Check that the use matches the agreement before raising any limit.'
        : 'No action needed unless this is unexpected for the partner.',
    };
  }

  switch (name) {
    case 'standard_cap_reached': {
      const list = items(d.standards)
        .map(s => `${String(s.standard_id)} (${num(s.used)} of ${num(s.cap)})`).join(', ');
      return {
        title: `Per-standard limit reached for ${data}`,
        sentence: `The partner reached the most ${data} it may receive from one standard${list ? `: ${list}` : ''}. `
          + 'Nothing further from there is given out; access otherwise continues.',
        recommendedAction: 'Check whether the requests look like normal use or like copying the standard. '
          + 'Suspend the partner by hand if it is copying.',
      };
    }
    case 'high_novelty':
      return {
        title: `Mostly new ${data} requested`,
        sentence: `${num(d.new_units)} new units against ${num(d.returned_records)} returned records (${num(d.new_pct)}%): `
          + 'the partner is rarely asking for the same thing twice.',
        recommendedAction: 'Look through the queries in the request log for systematic enumeration.',
      };
    case 'quota_exhausted':
      return {
        title: 'Request quota exhausted',
        sentence: `${num(d.refused_requests)} requests were refused because the daily or monthly quota was used up.`,
        recommendedAction: 'Ask the partner about their expected volume; raise the quota only if the agreement covers it.',
      };
    case 'auth_failures':
      return {
        title: 'Many refused credentials',
        sentence: `${num(d.failures)} requests in one day were refused at sign-in`
          + `${d.unknown_key === true ? ' with no identifiable partner' : ''}.`,
        recommendedAction: d.unknown_key === true
          ? 'Possible key guessing or a scanner. Check the Cloudflare logs for the source.'
          : 'Ask the partner to check their integration; revoke the key if they do not recognise the traffic.',
      };
    case 'shared_ip': {
      const list = items(d.shared)
        .map(s => `${String(s.ip)} with ${Array.isArray(s.other_partners) ? s.other_partners.join(', ') : 'another partner'}`)
        .join('; ');
      return {
        title: 'IP address shared with another partner',
        sentence: `This partner and another one called from the same address${list ? `: ${list}` : ''}.`,
        recommendedAction: 'Confirm the accounts are independent (a shared hosting provider is one innocent cause).',
      };
    }
    case 'daily_budget_streak':
      return {
        title: 'Illuminance budget nearly used up several days running',
        sentence: `The partner took at least ${STREAK_PCT}% of the daily budget for new illuminance values on each of `
          + `${STREAK_DAYS} days running`
          + `${items(d.days).length ? ` (${items(d.days).map(x => `${String(x.day)}: ${num(x.new_units)}`).join(', ')})` : ''}.`
          + suspension,
        recommendedAction: review ?? 'Check the queries for systematic enumeration before the budget fills the coverage cap.',
      };
    default:
      return {
        title: 'Partner API alert',
        sentence: `An alert of type "${String(alert.kind)}" was raised.${suspension}`,
        recommendedAction: review ?? 'Review the partner in the admin console.',
      };
  }
}

// ─── Storing, suspending, mailing ─────────────────────────────────────────────

/** One sentence for partners.suspended_reason; null = this kind never suspends. */
function suspensionReason(draft: AlertDraft): string | null {
  if (draft.kind === 'daily_budget_streak') {
    return `Automatic suspension: ${STREAK_PCT}% or more of the daily illuminance budget used ${STREAK_DAYS} days running.`;
  }
  return null;
}

const SEVERITY_ORDER: readonly AlertSeverity[] = ['critical', 'warn', 'info'];

/** Position in the mail, whose subject is the first: a suspension, then by severity. */
const urgency = (a: AlertDraft): number =>
  (a.detail.auto_suspended || a.detail.auto_suspend_failed ? 0 : 1 + SEVERITY_ORDER.indexOf(a.severity));

async function sendAlertEmail(
  env: Env, partner: Partner | null, day: string, alerts: readonly AlertDraft[],
): Promise<void> {
  const to = (env.PARTNER_API_ALERT_EMAIL || '').trim();
  if (!to || !isEmailAddress(to) || !env.SEND_EMAIL || !alerts.length) return;
  const who = partner ? `${partner.name} (${partner.id})` : 'Unidentified callers';
  const described = [...alerts].sort((a, b) => urgency(a) - urgency(b)).map(a => ({ ...describeAlert(a), severity: a.severity }));
  const body = [
    `Partner: ${who}`,
    `Day (UTC): ${day}`,
    '',
    ...described.flatMap(a => [`[${a.severity}] ${a.title}`, a.sentence, `What to do: ${a.recommendedAction}`, '']),
    'Details are in the Partner API tab of the IES Lens admin console.',
  ].join('\n');
  try {
    await env.SEND_EMAIL.send({
      to,
      from: SENDER,
      subject: `Partner API: ${described[0]!.title} — ${partner ? partner.name : 'unidentified callers'}`
        .replace(/[\r\n]+/g, ' ').slice(0, 200),
      text: body,
    });
  } catch (err) {
    console.error('partner_alert_email_failed', { error: describeSendError(err) });
  }
}

/**
 * May the streak still suspend? Every cron run finds it again, so it acts once,
 * or it would undo a resume. A suspension that FAILED is tried again, unless
 * staff have resumed the partner since.
 */
async function streakMayAct(env: Env, partnerId: string, day: string, kind: AlertKind): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT detail, created_at FROM partner_alerts WHERE partner_id = ? AND day = ? AND kind = ?',
  ).bind(partnerId, day, kind).first<{ detail: string | null; created_at: number }>();
  if (!row) return true;
  if (!/"auto_suspend_failed":true/.test(row.detail ?? '')) return false;
  return !(await env.DB.prepare(
    "SELECT 1 FROM partner_audit WHERE partner_id = ? AND ts >= ? AND action = 'partner.resume' LIMIT 1",
  ).bind(partnerId, row.created_at).first());
}

interface StoreOutcome {
  stored: AlertDraft[];
  suspended: boolean;
}

/** partner null = the '-' rollup, which has nobody to suspend. */
async function storeAlerts(
  env: Env, partner: Partner | null, drafts: readonly AlertDraft[], day: string, now: number,
): Promise<StoreOutcome> {
  const partnerId = partner?.id ?? UNKNOWN_PARTNER_ID;
  const stored: AlertDraft[] = [];
  const mail: AlertDraft[] = [];
  let suspended = false;

  for (const draft of drafts) {
    try {
      const detail: Record<string, unknown> = { ...draft.detail };
      let suspendedByThis = false;
      const reason = partner?.autoSuspend ? suspensionReason(draft) : null;

      // Suspension comes before the insert: stopping access matters more than
      // the record of why, and the record can then say what happened.
      let acted = false;
      if (reason !== null) {
        try {
          acted = await streakMayAct(env, partnerId, day, draft.kind);
          if (acted) {
            const after = await suspendPartner(env, partnerId, reason, 'system', now);
            suspendedByThis = after?.suspendedBy === 'system' && after.suspendedAt === now;
          }
          if (suspendedByThis) detail.auto_suspended = true;
        } catch (err) {
          detail.auto_suspend_failed = true;
          console.error('partner auto-suspend failed:', partnerId, errorText(err));
        }
      }
      suspended ||= suspendedByThis;

      const final: AlertDraft = { kind: draft.kind, severity: draft.severity, detail };
      let isNew = false;
      let unrecorded = false;
      try {
        isNew = (await env.DB.prepare(
          `INSERT OR IGNORE INTO partner_alerts (partner_id, day, kind, severity, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        ).bind(partnerId, day, draft.kind, draft.severity, JSON.stringify(detail), now).first()) !== null;
        // Today's row is from the run whose suspension failed: it must not go on
        // saying so.
        if (!isNew && acted && !detail.auto_suspend_failed) {
          await env.DB.prepare('UPDATE partner_alerts SET detail = ? WHERE partner_id = ? AND day = ? AND kind = ?')
            .bind(JSON.stringify(detail), partnerId, day, draft.kind).run();
        }
      } catch (err) {
        // The mail is then the only trace there will be.
        unrecorded = true;
        console.error('partner alert write failed:', draft.kind, errorText(err));
      }
      if (isNew) stored.push(final);
      if (((isNew || unrecorded) && draft.severity !== 'info') || suspendedByThis) mail.push(final);
    } catch (err) {
      console.error('partner alert failed:', draft.kind, errorText(err));
    }
  }

  try {
    await sendAlertEmail(env, partner, day, mail);
  } catch (err) {
    console.error('partner alert email failed (non-fatal):', errorText(err));
  }
  return { stored, suspended };
}

export async function persistAlerts(
  env: Env, partner: Partner, drafts: readonly AlertDraft[], now: number,
): Promise<AlertDraft[]> {
  try {
    return (await storeAlerts(env, partner, drafts, utcDay(now), now)).stored;
  } catch (err) {
    console.error('partner alerts failed (non-fatal):', errorText(err));
    return [];
  }
}

// ─── Daily checks ─────────────────────────────────────────────────────────────

interface Finding {
  partnerId: string;
  draft: AlertDraft;
}

type Check = (env: Env, day: string, partners: ReadonlyMap<string, Partner>) => Promise<Finding[]>;

/** Over the whole day, from the ledger (new units) and the per-standard rollup (returns). */
const highNovelty: Check = async (env, day) => {
  const { results } = await env.DB.prepare(
    `SELECT r.partner_id, r.kind, r.returned, COALESCE(n.units, 0) AS units
     FROM (SELECT partner_id, kind, SUM(returns) AS returned FROM partner_usage_standard_daily
           WHERE day = ?1 GROUP BY partner_id, kind) r
     LEFT JOIN (SELECT partner_id, kind, SUM(units) AS units FROM partner_disclosures
                WHERE first_seen_day = ?1 GROUP BY partner_id, kind) n
       ON n.partner_id = r.partner_id AND n.kind = r.kind
     WHERE r.returned >= ?2`,
  ).bind(day, NOVELTY_MIN_RETURNS)
    .all<{ partner_id: string; kind: DisclosureKind; returned: number; units: number }>();
  return results.filter(r => moreThanNovel(r.units, r.returned))
    .map(r => ({ partnerId: r.partner_id, draft: noveltyDraft(r.kind, r.units, r.returned) }));
};

const quotaExhausted: Check = async (env, day) => {
  const { results } = await env.DB.prepare(
    `SELECT partner_id, SUM(errors) AS refused FROM partner_usage_daily
     WHERE day = ? AND endpoint IN ('rejected:daily_quota_exceeded', 'rejected:monthly_quota_exceeded')
     GROUP BY partner_id HAVING SUM(errors) > 0`,
  ).bind(day).all<{ partner_id: string; refused: number }>();
  return results.map(r => ({
    partnerId: r.partner_id,
    draft: { kind: 'quota_exhausted', severity: 'warn', detail: { refused_requests: r.refused } },
  }));
};

const authFailures: Check = async (env, day) => {
  // 'rate_limited' counts only under '-': there it can only be the limiter on
  // failed sign-ins, while for a known partner it is their ordinary rate limit.
  const { results } = await env.DB.prepare(
    `SELECT partner_id, SUM(errors) AS failures FROM partner_usage_daily
     WHERE day = ?1 AND (endpoint IN ('rejected:invalid_key', 'rejected:ip_not_allowed')
                         OR (partner_id = ?2 AND endpoint = 'rejected:rate_limited'))
     GROUP BY partner_id HAVING SUM(errors) >= ?3`,
  ).bind(day, UNKNOWN_PARTNER_ID, AUTH_FAILURE_LIMIT).all<{ partner_id: string; failures: number }>();
  return results.map(r => ({
    partnerId: r.partner_id,
    draft: {
      kind: 'auth_failures',
      severity: 'warn',
      detail: { failures: r.failures, unknown_key: r.partner_id === UNKNOWN_PARTNER_ID },
    },
  }));
};

const sharedIp: Check = async (env, day, partners) => {
  const { results } = await env.DB.prepare(
    `WITH seen AS (SELECT DISTINCT ip, partner_id FROM partner_requests WHERE day = ?1 AND ip IS NOT NULL AND ip <> '')
     SELECT ip, partner_id FROM seen
     WHERE ip IN (SELECT ip FROM seen GROUP BY ip HAVING COUNT(*) > 1)
     ORDER BY ip, partner_id`,
  ).bind(day).all<{ ip: string; partner_id: string }>();

  const byIp = new Map<string, string[]>();
  for (const { ip, partner_id } of results) byIp.set(ip, [...(byIp.get(ip) ?? []), partner_id]);
  const byPartner = new Map<string, Array<{ ip: string; other_partners: string[] }>>();
  for (const [ip, ids] of byIp) {
    for (const id of ids) {
      const others = ids.filter(other => other !== id).map(other => partners.get(other)?.name ?? other);
      byPartner.set(id, [...(byPartner.get(id) ?? []), { ip, other_partners: others }]);
    }
  }
  return [...byPartner].map(([partnerId, shared]) => ({
    partnerId,
    draft: {
      kind: 'shared_ip',
      severity: 'warn',
      detail: { address_count: shared.length, shared: shared.slice(0, DETAIL_LIST_MAX) },
    },
  }));
};

/** The ledger, not the rollups: it is what the budget itself is counted from. */
const budgetStreak: Check = async (env, day, partners) => {
  const first = addDays(day, 1 - STREAK_DAYS);
  const { results } = await env.DB.prepare(
    `SELECT partner_id, first_seen_day AS day, SUM(units) AS units FROM partner_disclosures
     WHERE kind = 'illuminance' AND first_seen_day >= ? AND first_seen_day <= ?
     GROUP BY partner_id, first_seen_day ORDER BY partner_id, first_seen_day`,
  ).bind(first, day).all<{ partner_id: string; day: string; units: number }>();

  const byPartner = new Map<string, Array<{ day: string; new_units: number }>>();
  for (const r of results) {
    byPartner.set(r.partner_id, [...(byPartner.get(r.partner_id) ?? []), { day: r.day, new_units: r.units }]);
  }
  const findings: Finding[] = [];
  for (const [partnerId, days] of byPartner) {
    const cap = partners.get(partnerId)?.illumDailyNew;
    // An unlimited or zero budget has no 80 %.
    if (!cap || days.length < STREAK_DAYS || !days.every(d => atLeast(d.new_units, cap, STREAK_PCT))) continue;
    findings.push({
      partnerId,
      draft: { kind: 'daily_budget_streak', severity: 'critical', detail: { daily_budget: cap, days } },
    });
  }
  return findings;
};

/**
 * The budget crossings of that day once more: persistAlerts runs after the
 * response, and a Worker that is stopped or a write that fails loses it. What
 * was stored inline is kept as it is.
 */
const budgetCrossings: Check = async (env, day, partners) => {
  const { results } = await env.DB.prepare(
    'SELECT DISTINCT partner_id, kind FROM partner_disclosures WHERE first_seen_day = ?',
  ).bind(day).all<{ partner_id: string; kind: DisclosureKind }>();
  const findings: Finding[] = [];
  for (const { partner_id: partnerId, kind } of results) {
    const partner = partners.get(partnerId);
    if (!partner) continue;
    const { before, after } = await getDayBudgets(env, partner, day);
    findings.push(...evaluateInlineAlerts(partner, before, after, kind).map(draft => ({ partnerId, draft })));
  }
  return findings;
};

const CHECKS: ReadonlyArray<[string, Check]> = [
  ['budget_crossings', budgetCrossings],
  ['high_novelty', highNovelty],
  ['quota_exhausted', quotaExhausted],
  ['auth_failures', authFailures],
  ['shared_ip', sharedIp],
  ['daily_budget_streak', budgetStreak],
];

/**
 * The cron, over yesterday and today. `purge` is the metering module's
 * purgeOldRequests; it runs last, after the checks have read what they need.
 */
export async function runDailyPartnerChecks(
  env: Env, now: number, purge?: (env: Env, now: number) => Promise<unknown>,
): Promise<{ alerts: number; suspended: string[] }> {
  let alerts = 0;
  const suspended = new Set<string>();
  try {
    const partners = new Map((await listPartners(env)).map(p => [p.id, p]));
    const today = utcDay(now);
    for (const day of [addDays(today, -1), today]) {
      for (const [name, check] of CHECKS) {
        try {
          for (const { partnerId, draft } of await check(env, day, partners)) {
            const partner = partners.get(partnerId) ?? null;
            if (!partner && partnerId !== UNKNOWN_PARTNER_ID) continue;
            const outcome = await storeAlerts(env, partner, [draft], day, now);
            alerts += outcome.stored.length;
            if (outcome.suspended) suspended.add(partnerId);
          }
        } catch (err) {
          console.error(`partner daily check ${name} failed:`, errorText(err));
        }
      }
    }
  } catch (err) {
    // Before migration 0034 there is nothing to check, which is not a fault.
    if (!isMissingPartnerTable(err)) console.error('partner daily checks failed:', errorText(err));
  }
  if (purge) {
    try {
      await purge(env, now);
    } catch (err) {
      if (!isMissingPartnerTable(err)) console.error('partner purge failed:', errorText(err));
    }
  }
  return { alerts, suspended: [...suspended] };
}

const _contract: PartnerAnomalyModule = { evaluateInlineAlerts, persistAlerts, runDailyPartnerChecks };
void _contract;
