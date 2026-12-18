/**
 * One person's Lighting Library grants recorded in Lens — comps AND webstore
 * purchases — for the staff tools (Light Room's Individuals page).
 *
 * Dan, 2026-12, answering "do you also want leases and paid subscriptions on
 * the same screen?": "yes, we would want to be able to see all access grants on
 * the same page. Individual subscriptions, assigned Sustaining Organization
 * subscriptions, Leases, comps." Sustaining assignments and Wicket-held
 * subscriptions are Wicket's, and Light Room reads them there. Comps and
 * SureCart purchases are recorded only here, so this route returns both:
 *
 *   GET /api/staff/library-access?email=<address>[&email=<address>…][&history=1]
 *   Authorization: Bearer STAFF_COMPS_API_SECRET
 *
 *   → { emails, history, comps: StaffComp[], purchases: StaffPurchase[] }
 *
 * `comps` is exactly what GET /api/staff/comps returns (that route is kept, so
 * a caller built against it keeps working). `purchases` is the `purchases`
 * table (migration 0024): one entry per SureCart purchase that maps to a grant
 * (a 3-year lease of one standard, or a Library subscription), with the same
 * state model and `applied` flag as a comp: a purchase whose AuthIES push
 * failed is listed with `applied: false` rather than hidden, because staff
 * most need to see that one.
 *
 * Same bearer as /api/staff/comps: the same reader (a staff tool), and nothing
 * here is more sensitive than the staff notes that route already discloses.
 * READ-ONLY: it cannot create, change or revoke anything. Unset secret → 404.
 *
 * Not listed: 'unmapped' purchases (the product matched no standard and no
 * subscription product, so they grant nothing) and 'ignored' ones (SureCart
 * test mode, or unmapped). Both are store records, not access.
 */

import { bearerMatches } from '../lib/auth';
import {
  catalogFor, clean, compsForEmails, json, parseStaffQuery,
  type StaffCompState,
} from './staff-comps';

/** A view of one person, not an export. */
const MAX_PURCHASES = 500;

export type StaffPurchaseState = StaffCompState;

export interface StaffPurchase {
  /** purchases.id */
  purchaseId: number;
  kind: 'lease' | 'subscription';
  /** Ready to print: "LEASE: ANSI/IES RP-8-25+E2 Recommended Practice: …" / "SUBSCRIPTION: <product>". */
  label: string;
  email: string;
  name: string | null;
  /** Leases only. */
  standardId: string | null;
  designation: string | null;
  title: string | null;
  /** The SureCart product name, as bought. */
  productName: string | null;
  /** SureCart's order number, for a support lookup in the store. */
  orderNumber: string | null;
  /** Inclusive dates, 'YYYY-MM-DD'. A subscription's end moves on each renewal. */
  startsAt: string;
  expiresAt: string;
  state: StaffPurchaseState;
  /** Whether the grant reached the Library (AuthIES → Vitrium). False = recorded, opens nothing yet. */
  applied: boolean;
  /** 'surecart' (refund, period end) | 'staff' (revoked in /admin); null unless revoked. */
  revokedReason: string | null;
  createdAt: string;
}

interface PurchaseRow {
  id: number;
  email: string;
  name: string | null;
  product_name: string | null;
  surecart_order_number: string | null;
  kind: string;
  standard_id: string | null;
  start_date: string;
  end_date: string;
  status: string;
  revoked_reason: string | null;
  authies_applied_at: string | null;
  created_at: string;
}

export async function handleStaffLibraryAccess(request: Request, env: Env, url: URL): Promise<Response> {
  if (!String(env.STAFF_COMPS_API_SECRET || '').trim()) return json({ error: 'Not found' }, 404);
  if (!(await bearerMatches(request, env.STAFF_COMPS_API_SECRET))) return json({ error: 'Unauthorized' }, 401);

  const parsed = parseStaffQuery(url);
  if (!parsed.ok) return json(parsed.error, 400);
  const { emails, history } = parsed;
  try {
    const [comps, purchases] = await Promise.all([
      compsForEmails(env.DB, emails, { history }),
      purchasesForEmails(env.DB, emails, { history }),
    ]);
    return json({ emails, history, comps, purchases }, 200);
  } catch (err) {
    // One error for both lists: half an answer would read as "has no purchases".
    return json({ error: `library access unavailable: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
}

/**
 * The lease and subscription purchases of these addresses, current first.
 *
 * Without `history`: active and scheduled purchases. With it: expired and
 * revoked ones too.
 *
 * @param opts.today 'YYYY-MM-DD' (UTC), for tests; dates are inclusive and
 *   compared as strings, as the comps and /api/entitlements do.
 */
export async function purchasesForEmails(
  db: D1Database,
  emails: string[],
  opts: { history?: boolean; today?: string } = {},
): Promise<StaffPurchase[]> {
  if (emails.length === 0) return [];
  const today = opts.today || new Date().toISOString().slice(0, 10);

  const rows = await db.prepare(`
    SELECT id, email, name, product_name, surecart_order_number, kind, standard_id,
           start_date, end_date, status, revoked_reason, authies_applied_at, created_at
    FROM purchases
    WHERE email IN (${emails.map(() => '?').join(', ')})
      AND kind IN ('lease', 'subscription')
      AND status IN ('active', 'revoked')
    ORDER BY start_date DESC, id DESC
    LIMIT ${MAX_PURCHASES}
  `).bind(...emails).all<PurchaseRow>();

  const kept: Array<{ row: PurchaseRow; state: StaffPurchaseState }> = [];
  for (const row of rows.results || []) {
    const state = purchaseStateOf(row, today);
    if (!opts.history && (state === 'expired' || state === 'revoked')) continue;
    kept.push({ row, state });
  }
  if (kept.length === 0) return [];

  const ids = [...new Set(kept.filter(k => k.row.kind === 'lease' && k.row.standard_id).map(k => String(k.row.standard_id)))];
  const catalog = await catalogFor(db, ids);

  const out: StaffPurchase[] = kept.map(({ row, state }) => {
    const productName = clean(row.product_name);
    const base = {
      purchaseId: row.id,
      email: row.email,
      name: clean(row.name),
      productName,
      orderNumber: clean(row.surecart_order_number),
      startsAt: row.start_date,
      expiresAt: row.end_date,
      state,
      applied: !!row.authies_applied_at,
      revokedReason: state === 'revoked' ? clean(row.revoked_reason) : null,
      createdAt: row.created_at,
    };
    if (row.kind === 'subscription') {
      return {
        ...base, kind: 'subscription' as const,
        label: `SUBSCRIPTION: ${productName || 'Lighting Library'}`,
        standardId: null, designation: null, title: null,
      };
    }
    const sid = clean(row.standard_id);
    const entry = sid ? catalog.get(sid.toLowerCase()) : undefined;
    const standardId = entry ? entry.id : sid;
    // A standard the catalogue no longer holds is still printed: it was bought.
    const designation = entry?.designation || standardId || productName;
    const title = entry?.title || null;
    return {
      ...base, kind: 'lease' as const,
      label: `LEASE: ${title ? `${designation} ${title}` : designation || 'Standard'}`,
      standardId, designation, title,
    };
  });

  const stateRank: Record<StaffPurchaseState, number> = { active: 0, scheduled: 1, expired: 2, revoked: 3 };
  out.sort((a, b) =>
    (stateRank[a.state] - stateRank[b.state])
    // A subscription opens everything, so it leads its group, as the subscription comp does.
    || (a.kind === b.kind ? 0 : a.kind === 'subscription' ? -1 : 1)
    || (a.designation || '').localeCompare(b.designation || '', undefined, { numeric: true })
    || b.expiresAt.localeCompare(a.expiresAt)
    || (b.purchaseId - a.purchaseId));
  return out;
}

/** The stored status holds 'active' or 'revoked' here; 'expired' comes from the window. */
function purchaseStateOf(row: PurchaseRow, today: string): StaffPurchaseState {
  if (String(row.status || '').toLowerCase() === 'revoked') return 'revoked';
  if (row.end_date < today) return 'expired';
  if (row.start_date > today) return 'scheduled';
  return 'active';
}
