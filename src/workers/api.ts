/**
 * Lensy API — Main Router
 * Cloudflare Worker entry point. Routes all /api/* requests.
 *
 * Endpoints:
 *   POST /api/search
 *   POST /api/events
 *   GET  /api/preferences
 *   PUT  /api/preferences
 *   GET  /api/applications/names   (hierarchy names for the search auto-suggest)
 *   GET  /api/applications         (STAFF ONLY — the raw illuminance rows)
 *   GET  /api/applications/:code   (STAFF ONLY)
 *   GET  /api/standards            (public catalogue list)
 *   GET  /api/standards/:id        (catalogue fields; the stored row for staff only)
 *   GET  /api/standards/:id/outline
 *
 *   POST   /api/projects
 *   GET    /api/projects
 *   GET    /api/projects/:id
 *   PATCH  /api/projects/:id
 *   DELETE /api/projects/:id
 *
 *   POST   /api/projects/:id/applications
 *   PATCH  /api/projects/:id/applications/:appId
 *   DELETE /api/projects/:id/applications/:appId
 *   POST   /api/projects/saved-status
 *
 *   GET    /api/projects/:id/export
 *
 *   /api/partner/v1/*              (Partner API — workers/partner-api.ts)
 *   /api/admin/partners*           (its staff side — workers/partners-admin.ts)
 */

import { handleSearch, liteAllowedStandards } from './search';
import { handleIngest } from './ingest';
import { handleAdminAccessMode, handleAdminScanOrphans, handleAdminEnumerateIds, handleAdminDeleteOrphans, handleAdminFlushCache, handleAdminSearchLog, handleAdminSearchEvents, handleAdminSearchUsage, handleAdminR2Multipart, handleAdminIndexStatus, handleAdminAnalytics, handleAdminRefreshTopics,handleAdminDeviceResets, handleAdminDeviceResetsList, handleAdminDeviceResetUpdate } from './admin';
import { handleLibraryDocumentLookup, handleDeviceResetRequest } from './library-support';
import { handleAdminCompAccess, handleAdminCompAccessCsv } from './comp-access';
import { handleIngestJobs, serveCover, handleAdminStandards } from './staff-ingest';
import {
  serveTutorialMedia, handleTutorialManifest, handleAdminTutorialDelete, tutorialPageSlug,
  handleAdminTutorialUpdate, serveGuideAsset,
} from './tutorials';
import { handleEvent } from './events';
import { handlePreferences } from './preferences';
import { handleAdminUsers } from './users';
import { handleAuthMe, handleDevLogin, requireReadAccess, requireCorpusAccess, requireAdminAccess, resolveRequestTier } from './session';
import { buildLoginUrl, buildLogoutUrl, getSsoState, isStagingRequest } from '../lib/sso';
import {
  normalizeSavedItem, savedItemCodes, newShareToken, CSV_COLUMNS, csvCell, csvRowFor,
} from '../lib/collections.js';
import { resolveCommittee } from '../lib/committees.js';
import { cleanOutline, outlineFromSectionMap } from '../lib/section-titles.js';
import { pageLabelFor, parsePageLabels } from '../lib/page-labels.js';
import { parseIlluminanceTables, presentIlluminanceTable } from '../lib/illuminance-tables.js';
import type { OutlineEntry } from '../types';
import { buildApplicationNames, type ApplicationNameRow } from '../lib/application-names';
import { toLibraryUrlOrNull } from '../lib/library-url.js';
import { buildCiteAs, catalogueIdFor, type CiteStandard } from '../lib/cite-as';
import { sendCollectionShareEmail, isEmailAddress, resolveAppUrl } from '../lib/email';
import { handleSurecartWebhook } from './surecart';
import { handleEntitlements } from './entitlements';
import { handleStaffComps } from './staff-comps';
import { handleStaffLibraryAccess } from './staff-library-access';
import { handleAdminPurchases, handleAdminPurchasesCsv } from './purchases-admin';
import { sendLeaseExpiryReminders } from './lease-reminders';
import { refreshTrendingTopics } from '../lib/trending-topics';
import { handleAdminHelpPages, runHelpIndexRefresh } from './help';
import { handlePartnerApi } from './partner-api';
import { handlePartnersAdmin } from './partners-admin';
import { runDailyPartnerChecks } from '../lib/partner-anomaly';
import { purgeOldRequests } from '../lib/partner-metering';
import { runDailyUsageCheck } from '../lib/search-usage';
import { purgeOldPins } from '../lib/search-pins';

// Where lens.ies.org/feedback sends the reader. The `FEEDBACK_FORM_URL` var
// overrides it, so moving the form to another platform is a config change.
// Every Lens page links /feedback, never this URL directly.
const DEFAULT_FEEDBACK_FORM_URL = 'https://forms.cloud.microsoft/r/TCRkdRe2Tx';

// CORS: `*` with no Allow-Credentials, so a cross-origin page can never make a
// cookie-authenticated call — every session-gated route is effectively
// same-origin only, and cross-origin callers must present the bearer secret.
// /api/projects* (bookmark collections) are owned by the email on the ies_auth
// cookie since client 10/09/26 #1E (migration 0021); the staff bearer has no
// account and so has no bookmarks.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  // Defense in depth: JSON responses must never be sniffed into HTML.
  'X-Content-Type-Options': 'nosniff',
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // ── Partner API (2026-12) ─────────────────────────────────────────────
    // Before everything else, and terminal. Before the preflight, because it is
    // server-to-server and must never answer a browser with CORS headers; before
    // the canonical redirect, because a redirect would have the client send its
    // key again. 404 unless PARTNER_API is "on".
    if (path === '/api/partner' || path.startsWith('/api/partner/')) {
      return handlePartnerApi(request, env, ctx, url);
    }

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // ── Canonical hostname (client 9/25/26 DO#1: lensy.ies.org → lens.ies.org) ──
    // Once LENSY_CANONICAL_HOST is set, the old hostname redirects to the new
    // one with path and query intact, so every share link, portal snippet and
    // Vitrium error-page URL minted with the old host keeps working. Staging
    // and local hosts are exempt; a GET/HEAD gets the 301, anything else a 308
    // so a POST is replayed as a POST. Nothing happens while the var is unset.
    const canonical = canonicalRedirect(url, request.method, env);
    if (canonical) return canonical;

    try {
      // ── Auth (SSO against auth.ies.org — lib/sso.ts) ─────────────────────
      if (path === '/api/auth/me' && request.method === 'GET') {
        return withCors(await handleAuthMe(request, env));
      }
      if (path === '/api/auth/dev-login' && request.method === 'POST') {
        return withCors(await handleDevLogin(request, env));
      }
      if (path === '/login' && request.method === 'GET') {
        return Response.redirect(buildLoginUrl(env, request.url), 302);
      }
      if (path === '/logout' && request.method === 'GET') {
        return Response.redirect(buildLogoutUrl(env, request.url), 302);
      }

      // ── Search (an SSO session or the staff bearer, AND a tier above
      //    'none' — the door itself no longer turns anyone away) ────────────
      if (path === '/api/search' && request.method === 'POST') {
        const denied = await requireCorpusAccess(request, env);
        if (denied) return withCors(denied);
        return withCors(await handleSearch(request, env, ctx));
      }

      // ── Per-account UI preferences (client DO080) ─────────────────────────
      // The AI Guide toggle is saved to the account, not the browser. Same
      // session gate as search; fails soft when there is no session.
      if (path === '/api/preferences' && (request.method === 'GET' || request.method === 'PUT')) {
        const denied = await requireReadAccess(request, env);
        if (denied) return withCors(denied);
        return withCors(await handlePreferences(request, env));
      }

      // ── Anonymous interaction log (client DO078) ──────────────────────────
      // Which card a reader opened first, and what they narrowed to afterwards.
      // Carries no user identity by design — see migrations/0013.
      if (path === '/api/events' && request.method === 'POST') {
        return withCors(await handleEvent(request, env));
      }

      // ── Lighting Library error page (Vitrium redirect, 2026-09-04) ───────
      // BOTH PUBLIC by design: the caller is a reader Vitrium just refused, who
      // has no Lensy session to present. The lookup discloses only what the
      // store already publishes; the reset request is narrow, capped and
      // rate-limited (see workers/library-support.ts).
      if (path === '/api/library/document' && request.method === 'GET') {
        return withCors(await handleLibraryDocumentLookup(request, env, url));
      }
      if (path === '/api/library/device-reset' && request.method === 'POST') {
        return withCors(await handleDeviceResetRequest(request, env));
      }

      // ── A reader's standards, for ies.org's "My Standards" (2026-10-29) ──
      // Server-to-server: its own read-only bearer, 404 while unset (see
      // workers/entitlements.ts).
      if (path === '/api/entitlements' && request.method === 'GET') {
        return withCors(await handleEntitlements(request, env, url));
      }

      // ── One person's comps, for the staff tools (Light Room) ─────────────
      // Server-to-server: its own read-only bearer, 404 while unset (see
      // workers/staff-comps.ts).
      if (path === '/api/staff/comps' && request.method === 'GET') {
        return withCors(await handleStaffComps(request, env, url));
      }
      // Comps AND webstore purchases (leases, subscriptions) of one person, for
      // Light Room's Individuals page; same bearer (workers/staff-library-access.ts).
      if (path === '/api/staff/library-access' && request.method === 'GET') {
        return withCors(await handleStaffLibraryAccess(request, env, url));
      }

      // ── SureCart webhook (2026-10-26) ────────────────────────────────────
      // PUBLIC by design: SureCart has no Lens session. The gate is the HMAC
      // signature on every delivery (workers/surecart.ts), and the body is only
      // a trigger — the purchase is re-read from the SureCart API before
      // anything is recorded or granted.
      if (path === '/api/webhooks/surecart' && request.method === 'POST') {
        return withCors(await handleSurecartWebhook(request, env));
      }

      // ── Cover fallback (client 10/13/26 #5) ─────────────────────────────
      // PUBLIC like the portal's own Thumbnail endpoint, which serves the same
      // kind of image without a credential: a cover discloses nothing the
      // store does not show. Written only by the staff dashboard.
      if (path.startsWith('/api/covers/') && request.method === 'GET') {
        return await serveCover(env, path.slice('/api/covers/'.length));
      }

      // ── Tutorial videos (client, 2026-10-28) ────────────────────────────
      // PUBLIC like /tutorials itself — see workers/tutorials.ts. Uploads go
      // through the admin-only r2-multipart route; removal is admin-only too.
      if (path === '/api/tutorials/media' && request.method === 'GET') {
        return withCors(await handleTutorialManifest(env));
      }
      if (path.startsWith('/api/tutorials/media/') && (request.method === 'GET' || request.method === 'HEAD')) {
        return await serveTutorialMedia(request, env, path.slice('/api/tutorials/media/'.length));
      }
      if (path.startsWith('/api/tutorials/guide-assets/') && request.method === 'GET') {
        return await serveGuideAsset(env, path.slice('/api/tutorials/guide-assets/'.length));
      }
      if (path.startsWith('/api/admin/tutorials/') && request.method === 'DELETE') {
        return withCors(await handleAdminTutorialDelete(request, env, path.slice('/api/admin/tutorials/'.length)));
      }
      // Loom link / title / summary / How-To guide edits (client 10/29/26).
      if (path.startsWith('/api/admin/tutorials/') && request.method === 'PUT') {
        return withCors(await handleAdminTutorialUpdate(request, env, path.slice('/api/admin/tutorials/'.length)));
      }

      // ── Ingest (internal/admin only) ─────────────────────────────────────
      if (path.startsWith('/api/ingest') && request.method === 'POST') {
        return withCors(await handleIngest(request, env));
      }

      // ── Admin (SSO `administrator` role, or the staff bearer for scripts;
      //    each handler calls requireAdminAccess — see workers/session.ts) ──
      // Staff dashboard ingest jobs (upload → parse → index → old-edition
      // disposition) — the backend of /admin/standards.
      if (path.startsWith('/api/admin/ingest-jobs')) {
        return withCors(await handleIngestJobs(request, env, url));
      }
      // Edit or delete one standard's record (client 10/14/26 #2).
      if (path.startsWith('/api/admin/standards/')) {
        return withCors(await handleAdminStandards(request, env, url));
      }
      if (path === '/api/admin/scan-orphans' && request.method === 'POST') {
        return withCors(await handleAdminScanOrphans(request, env));
      }
      if (path === '/api/admin/enumerate-ids' && request.method === 'POST') {
        return withCors(await handleAdminEnumerateIds(request, env));
      }
      if (path === '/api/admin/delete-orphans' && request.method === 'POST') {
        return withCors(await handleAdminDeleteOrphans(request, env));
      }
      if (path === '/api/admin/access-mode' && (request.method === 'GET' || request.method === 'POST')) {
        return withCors(await handleAdminAccessMode(request, env));
      }
      if (path === '/api/admin/flush-cache' && request.method === 'POST') {
        return withCors(await handleAdminFlushCache(request, env));
      }
      if (path === '/api/admin/search-log.csv' && request.method === 'GET') {
        return withCors(await handleAdminSearchLog(request, env));
      }
      if (path === '/api/admin/search-events.csv' && request.method === 'GET') {
        return withCors(await handleAdminSearchEvents(request, env));
      }
      if (path === '/api/admin/search-usage.csv' && request.method === 'GET') {
        return withCors(await handleAdminSearchUsage(request, env));
      }
      if (path === '/api/admin/index-status' && request.method === 'GET') {
        return withCors(await handleAdminIndexStatus(request, env));
      }
      if (path === '/api/admin/r2-multipart' && request.method === 'POST') {
        return withCors(await handleAdminR2Multipart(request, env));
      }
      if (path === '/api/admin/analytics' && request.method === 'GET') {
        return withCors(await handleAdminAnalytics(request, env));
      }
      if (path === '/api/admin/help-pages' || path === '/api/admin/help-pages/refresh') {
        return withCors(await handleAdminHelpPages(request, env, path.endsWith('/refresh')));
      }
      if (path === '/api/admin/analytics/topics' && request.method === 'POST') {
        return withCors(await handleAdminRefreshTopics(request, env));
      }
      if (path === '/api/admin/device-resets.csv' && request.method === 'GET') {
        return withCors(await handleAdminDeviceResets(request, env));
      }
      if (path === '/api/admin/device-resets' && request.method === 'GET') {
        return withCors(await handleAdminDeviceResetsList(request, env));
      }
      if (path === '/api/admin/device-resets' && request.method === 'POST') {
        return withCors(await handleAdminDeviceResetUpdate(request, env));
      }

      // ── Admin: 90-day complimentary document access (client DO110) ───────
      // Records grants and emails recipients; the access itself is still
      // enabled by hand in Vitrium — see workers/comp-access.ts.
      if (path === '/api/admin/comp-access.csv' && request.method === 'GET') {
        return withCors(await handleAdminCompAccessCsv(request, env));
      }
      if (path === '/api/admin/comp-access' || path.startsWith('/api/admin/comp-access/')) {
        return withCors(await handleAdminCompAccess(request, env, url));
      }

      // ── Admin: webstore purchases (SureCart, 2026-10-26) ─────────────────
      // What each purchase mapped to and whether AuthIES took the grant;
      // resync / import / revoke all go through workers/surecart.ts.
      if (path === '/api/admin/purchases.csv' && request.method === 'GET') {
        return withCors(await handleAdminPurchasesCsv(request, env));
      }
      if (path === '/api/admin/purchases' || path.startsWith('/api/admin/purchases/')) {
        return withCors(await handleAdminPurchases(request, env, url));
      }

      // ── Admin: Partner API accounts, keys, limits and usage (2026-12) ─────
      if (path === '/api/admin/partners' || path.startsWith('/api/admin/partners/')) {
        return withCors(await handlePartnersAdmin(request, env, url));
      }

      // ── Admin: invited-users dashboard backend ───────────────────────────
      if (path === '/api/admin/users' || path.startsWith('/api/admin/users/')) {
        return withCors(await handleAdminUsers(request, env, url));
      }

      // ── Reading ONE shared collection needs no session (client DO52) ──────
      // "If a 'saved search' link is shared and opened by a non-subscriber, can
      //  we allow anyone to … view the saved search?"
      //
      // Deliberately narrow: this exact route, GET only. The token is 16 random
      // bytes, and a collection holds citations, links and the reader's own
      // notes — never excerpt text or illuminance values (src/lib/collections.js
      // enforces that at save time), so the link discloses references, which is
      // the point of sharing it. Claiming it into an account still needs a
      // session, and so does everything else under /api/projects.
      // Not even the staff-only lockdown closes it any more (client 10/19/26
      // #2: "Don't require any authentication to view a shared link … I think
      // that's zero-risk and could increase adoption") — recipients were shown
      // a bare "authentication_required". Its CSV export is public with it
      // ("allow Export CSV and Print").
      const isPublicSharedRead =
        request.method === 'GET' && /^\/api\/projects\/shared\/[^/]+(?:\/csv)?$/.test(path);

      // The catalogue LIST is public (webstore prototype 10/14/26, "List
      // Contents" tab: "Embed content from lens.ies.org/contents — public
      // version, no login required"). It is what the store already publishes:
      // designations, titles, descriptions, committees, dates, covers. A single
      // standard, its outline and everything else under /api/standards stay
      // behind the session gate.
      const isPublicCatalogue = request.method === 'GET' && path === '/api/standards';

      // "List Illuminance Tables" (Dan, Teams 11/09/26 #2): "Page is public, no
      // subscription needed". It lists table TITLES and pages staff curated —
      // never a value from a table.
      if (request.method === 'GET' && path === '/api/illuminance-tables') {
        return withCors(await handleIlluminanceTables(env, url));
      }

      // ── Applications / Standards / Projects (same session gate as search) ─
      if (
        !isPublicSharedRead && !isPublicCatalogue && (
          path.startsWith('/api/applications') ||
          path.startsWith('/api/standards') ||
          path.startsWith('/api/projects')
        )
      ) {
        const denied = await requireReadAccess(request, env);
        if (denied) return withCors(denied);
      }

      // The application NAMES behind the search box's "Illuminance
      // Recommendations" suggestions. Since Dan, Teams 11/14/26 #4 ("keep with
      // the 'padlock' theme here as well for non-subscribers. Allow them to see
      // the auto-filter results") any reader who may search may read them — the
      // page shows them padlocked. Names only: a reader below `full` does not
      // even get the row codes, which are what pins a row in a search.
      if (path === '/api/applications/names' && request.method === 'GET') {
        const denied = await requireCorpusAccess(request, env);
        if (denied) return withCors(denied);
        const tier = await resolveRequestTier(request, env);
        return withCors(await handleApplicationNames(env, { withCodes: tier === 'full' }));
      }

      if (path.startsWith('/api/applications')) {
        // The raw illuminance dataset, row by row — STAFF ONLY (an
        // administrator's session, or the staff bearer the verify scripts
        // send). It used to be open to any `full` session, which let one
        // ordinary subscription enumerate the whole table by filtering on
        // standard, or by walking the sequential row codes: exactly the bulk
        // access the Partner API meters. No page in src/frontend calls it —
        // members reach illuminance rows through /api/search only.
        const denied = await requireAdminAccess(request, env);
        if (denied) return withCors(denied);
        return withCors(await handleApplications(request, env, url));
      }

      if (path.startsWith('/api/standards')) {
        return withCors(await handleStandards(request, env, url));
      }

      if (path.startsWith('/api/projects')) {
        return withCors(await handleProjects(request, env, url));
      }

      // lens.ies.org/feedback — one stable address for the feedback form (Dan,
      // 11/04/26: "The MS Office form is great for now but I'm sure it will
      // transition to another platform … and I keep linking to it"). 302, not
      // 301: browsers cache a 301 forever, and the target WILL change.
      if (path === '/feedback' || path === '/feedback/') {
        const target = String((env as { FEEDBACK_FORM_URL?: string }).FEEDBACK_FORM_URL || '').trim()
          || DEFAULT_FEEDBACK_FORM_URL;
        return new Response(null, { status: 302, headers: { Location: target, 'Cache-Control': 'no-store' } });
      }

      // Everything that is not an API route is a page or an asset (the Worker
      // runs first only so the canonical-host redirect above covers them).
      // One permanent URL per tutorial (/tutorials/<slug>): the same page,
      // which reads the slug off its own path and shows that tutorial alone.
      if (tutorialPageSlug(path) && env.ASSETS) {
        return await env.ASSETS.fetch(new Request(new URL('/tutorials', url), request));
      }
      if (!path.startsWith('/api/') && env.ASSETS) {
        const asset = await env.ASSETS.fetch(request);
        return isEmbeddableContents(url) ? allowFramingByIes(asset) : asset;
      }
      return withCors(json({ error: 'Not found' }, 404));
    } catch (err) {
      console.error('API error:', err);
      // Never leak stack/internal details to production clients; the full
      // error is in the Worker logs (`wrangler tail`).
      const detail = env.ENVIRONMENT === 'production' ? undefined : (err instanceof Error ? err.message : String(err));
      return withCors(json({ error: 'Internal server error', ...(detail ? { detail } : {}) }, 500));
    }
  },

  // The daily cron ([triggers] in wrangler.toml). Each job is independent and
  // fail-soft: one failing never stops the other.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(Promise.allSettled([
      refreshTrendingTopics(env).then(r => console.log('trending topics:', r ? `${r.topics.length} topics over ${r.windowDays}d` : 'not refreshed')),
      sendLeaseExpiryReminders(env).then(r => console.log('lease reminders:', JSON.stringify(r))),
      runHelpIndexRefresh(env).then(r => console.log('help index:', JSON.stringify(r.pages.map(p => [p.page, p.ok, p.entries])))),
      runDailyPartnerChecks(env, Math.floor(Date.now() / 1000), purgeOldRequests)
        .then(r => console.log('partner checks:', JSON.stringify(r))),
      runDailyUsageCheck(env).then(r => console.log('usage check:', JSON.stringify(r))),
      purgeOldPins(env),
    ]));
  },
};

/**
 * The pages IES may frame (webstore prototype 10/14/26: the store's "List
 * Contents" tab embeds lens.ies.org/contents). Only the chrome-less EMBED
 * variant, so the full app — with its account menu — stays unframeable.
 */
export const EMBED_FRAME_ANCESTORS = ['https://store.ies.org', 'https://ies.org', 'https://www.ies.org'];

export function isEmbeddableContents(url: URL): boolean {
  return (url.pathname === '/contents' || url.pathname === '/contents.html')
    && url.searchParams.get('embed') === '1';
}

/**
 * Let the IES sites frame this response: drop X-Frame-Options and swap the
 * CSP's `frame-ancestors 'none'` for the IES origins. Done here, not in
 * `_headers`, because a second CSP header would be INTERSECTED with the global
 * one by the browser — 'none' would still win.
 */
export function allowFramingByIes(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete('X-Frame-Options');
  const csp = headers.get('Content-Security-Policy');
  const ancestors = `frame-ancestors ${EMBED_FRAME_ANCESTORS.join(' ')}`;
  headers.set('Content-Security-Policy', csp
    ? (/frame-ancestors[^;]*/.test(csp) ? csp.replace(/frame-ancestors[^;]*/, ancestors) : `${csp}; ${ancestors}`)
    : ancestors);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The redirect to the canonical hostname, or null when this request already is
 * canonical, the var is unset, or the host is one that must never redirect
 * (staging, localhost, the *.workers.dev preview).
 */
export function canonicalRedirect(url: URL, method: string, env: Env): Response | null {
  const canonical = String(env.LENSY_CANONICAL_HOST ?? '').trim().toLowerCase();
  if (!canonical) return null;
  const host = url.hostname.toLowerCase();
  if (host === canonical) return null;
  if (isStagingRequest(url.toString())) return null;
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.workers.dev')) return null;
  const target = new URL(url.toString());
  target.hostname = canonical;
  target.protocol = 'https:';
  target.port = '';
  const status = (method === 'GET' || method === 'HEAD') ? 301 : 308;
  return new Response(null, {
    status,
    headers: { Location: target.toString(), 'Cache-Control': 'public, max-age=3600' },
  });
}

/**
 * Decode one percent-encoded path segment.
 *
 * `url.pathname` is always encoded, so an id has to be decoded before it can be
 * compared against D1. Malformed encoding (a stray '%') throws in
 * decodeURIComponent — fall back to the raw segment so a bad URL 404s on lookup
 * rather than 500s on parse.
 */
function decodePathSegment(segment: string | undefined): string | undefined {
  if (segment == null) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// ─── Collection helpers (client DO37) ─────────────────────────────────────────

// Imported at the bottom of the import list to keep the diff readable; see
// src/lib/collections.js for the no-contents rule these enforce.

// ─── Applications Handlers ────────────────────────────────────────────────────

/**
 * GET /api/applications/names — every current row's hierarchy, for the search
 * box's "Illuminance Recommendations" suggestions (Dan, Teams 11/11/26).
 * Names only, never a value. Routed apart from the rest of /api/applications
 * (which is staff-only): a Non-Subscriber sees the names padlocked (Dan,
 * 11/14/26 #4) and receives them without row codes. A demoted edition's rows
 * are excluded by the standard's status as well as by Active (the RP-4-20+E1
 * lesson).
 */
async function handleApplicationNames(env: Env, opts: { withCodes: boolean }): Promise<Response> {
  const result = await env.DB.prepare(`
    SELECT a.code, a.Standard, a.Sub_Category, a.App, a.App_s1, a.App_s2, a.App_s3, a.App_s4, a.App_s5, a.App_s6
    FROM applications a
    LEFT JOIN standards s ON s.id = a.Standard
    WHERE a.Active = 1 AND (s.status IS NULL OR s.status <> 'Deprecated')
    ORDER BY a.Standard, a.code
  `).all<ApplicationNameRow>();
  return new Response(JSON.stringify(buildApplicationNames(result.results || [], opts)), {
    headers: {
      'Content-Type': 'application/json',
      // Per-reader (the codes depend on the tier), and stable between ingests.
      'Cache-Control': 'private, max-age=600',
    },
  });
}

async function handleApplications(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', 'applications', ':code']
  const code = decodePathSegment(parts[2]);

  if (!code) {
    // GET /api/applications — list all (with optional filters)
    const standard = url.searchParams.get('standard');
    const app = url.searchParams.get('app');
    const indoorOutdoor = url.searchParams.get('indoor_outdoor');
    const activeOnly = url.searchParams.get('active') !== '0';

    let query = 'SELECT * FROM applications WHERE 1=1';
    const bindings = [];

    if (activeOnly) { query += ' AND Active = 1'; }
    if (standard) { query += ' AND Standard = ?'; bindings.push(standard); }
    if (app) { query += ' AND App = ?'; bindings.push(app); }
    if (indoorOutdoor) { query += ' AND Indoor_Outdoor = ?'; bindings.push(indoorOutdoor); }

    query += ' ORDER BY App, App_s1, App_s2 LIMIT 200';

    const result = await env.DB.prepare(query).bind(...bindings).all();
    return json({ applications: result.results });
  }

  // GET /api/applications/:code
  const app = await env.DB.prepare(
    'SELECT * FROM applications WHERE code = ?'
  ).bind(code).first();

  if (!app) return json({ error: 'Application not found' }, 404);
  return json({ application: app });
}

// ─── Standards Handlers ───────────────────────────────────────────────────────

/** A stored URL made absolute against this Worker's origin; null when empty or unparseable. */
export function absoluteUrlOrNull(raw: unknown, origin: string): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  try { return new URL(s, origin).toString(); } catch { return null; }
}

/** standards.elearning_json → [{ title, url }], tolerating a malformed value. */
function parseElearning(raw: unknown): Array<{ title: string; url: string }> {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e): e is { title?: string; url?: string } => !!e && typeof e === 'object')
      .filter(e => typeof e.url === 'string' && /^https?:\/\//i.test(e.url))
      .map(e => ({ title: String(e.title || e.url), url: String(e.url) }));
  } catch {
    return [];
  }
}

/** standards.outline_json → the table of contents, or [] (client DO082). */
function parseOutline(raw: string | null | undefined): OutlineEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Not every entry the heading walk stored is a heading (Dan, 11/06/26).
    return (cleanOutline(parsed) as unknown[])
      .filter((e): e is OutlineEntry => !!e && typeof e === 'object'
        && typeof (e as OutlineEntry).number === 'string' && typeof (e as OutlineEntry).title === 'string')
      .map(e => ({
        number: e.number,
        title: e.title,
        page: typeof e.page === 'number' ? e.page : null,
      }));
  } catch {
    return [];
  }
}

/** A JSON column that should hold an object, or {}. */
function parseJsonObject(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * GET /api/illuminance-tables — public (Dan, Teams 11/09/26 #2).
 *
 * "This page directs you to the illuminance tables from the most current
 *  edition of each IES standard." A standard is listed when it is current
 * (status 'Active') AND staff ticked "Has illuminance table?" in Admin →
 * Standards → Edit; its tables are exactly the titles and pages staff entered
 * (src/lib/illuminance-tables.js) — nothing extracted is shown unreviewed.
 * Each table carries the printed page (`label`) and a #page=N link on the PDF
 * index, the same split as everywhere else since 11/06/26.
 */
async function handleIlluminanceTables(env: Env, url: URL): Promise<Response> {
  let rows: Record<string, any>[];
  try {
    const result = await env.DB.prepare(
      'SELECT id, title, full_designation, status, vitrium_web_url, description, author, collection,' +
      ' thumbnail_url, buy_url, published_date, page_labels_json, illuminance_tables_json' +
      " FROM standards WHERE status = 'Active' AND has_illuminance_tables = 1 ORDER BY id"
    ).all<Record<string, any>>();
    rows = result.results || [];
  } catch (err) {
    // Before migration 0030 the columns do not exist: an empty page, not a 500.
    console.error('illuminance-tables: read failed:', err instanceof Error ? err.message : String(err));
    return json({ standards: [], unavailable: true });
  }
  const lighting = await liteAllowedStandards(env).catch(() => new Set<string>());
  const standards = rows.map(s => {
    const libraryUrl = toLibraryUrlOrNull(s.vitrium_web_url);
    const labels = parsePageLabels(s.page_labels_json);
    const tables = parseIlluminanceTables(s.illuminance_tables_json).map(t => {
      const shown = presentIlluminanceTable(t, labels);
      return {
        title: shown.title,
        page: shown.page,
        label: shown.label,
        url: libraryUrl ? `${libraryUrl}#page=${shown.page}` : null,
      };
    });
    return {
      id: s.id,
      title: s.title,
      full_designation: s.full_designation,
      status: s.status,
      description: s.description,
      author: s.author,
      collection: s.collection,
      published_date: s.published_date,
      buy_url: s.buy_url,
      lighting_science: lighting.has(s.id),
      vitrium_web_url: libraryUrl,
      thumbnail_url: absoluteUrlOrNull(s.thumbnail_url, url.origin),
      committee: resolveCommittee(s.author),
      tables,
    };
  }).filter(s => s.tables.length > 0);
  return json({ standards });
}

/**
 * The catalogue columns: what the store already publishes about a standard.
 * The ONLY `standards` columns a non-staff caller is ever sent as a row — the
 * public list and the per-standard route both select exactly these.
 */
const STANDARD_CATALOGUE_COLUMNS =
  'id, title, full_designation, year, status, vitrium_web_url, page_count,' +
  ' description, author, collection, thumbnail_url, buy_url, elearning_json,' +
  ' published_date';

/** One catalogue row as the API serves it. */
function catalogueEntry(s: Record<string, any>, origin: string) {
  return {
    ...s,
    // The "Read" link opens the branded Library host, not Vitrium's own —
    // see src/lib/library-url.js.
    vitrium_web_url: toLibraryUrlOrNull(s.vitrium_web_url),
    // Covers rendered at ingest are stored as "/api/covers/<id>" (and LS-1's
    // as "/assets/…"); absolute here so the list renders off-site too — the
    // IES-HQ shortcode on ies.org resolved them against ies.org (Shane,
    // 2026-11-02: broken images).
    thumbnail_url: absoluteUrlOrNull(s.thumbnail_url, origin),
    committee: resolveCommittee(s.author),
    elearning: parseElearning(s.elearning_json),
  };
}

async function handleStandards(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean);
  // url.pathname is percent-ENCODED. Standard ids carry errata suffixes with a
  // '+' ("RP-2-20+E1", "RP-8-25+E2", "LP-3-20+E1"), which encodes to %2B, so
  // matching the raw segment against `id` missed every errata edition in the
  // library — a large slice of it — with a 404.
  const id = decodePathSegment(parts[2]);

  if (!id) {
    // GET /api/standards — list all. Includes the Lighting Library viewer URL so
    // the Table of Contents page (client DO32) can link each standard, and
    // page/chunk counts so staff can see coverage at a glance. Deprecated
    // editions are excluded by default — the Table of Contents lists the current
    // library — but reachable with ?status=all for the comparison tooling.
    const status = url.searchParams.get('status');
    const where = status === 'all' ? '' : " WHERE status = 'Active'";
    // The extra columns feed the Table of Contents (client DO35): collection
    // grouping, cover thumbnail, description, authoring committee, Read/Buy and
    // the staff-curated eLearning links. All optional — they arrive from the
    // Vitrium/webstore export and are simply null until it carries them.
    // `published_date` (client DO112) is the portal's PublishDate, ISO
    // YYYY-MM-DD; `year` beside it is the EDITION label read off the
    // designation, so the two disagree legitimately on a reaffirmed printing.
    const result = await env.DB.prepare(
      `SELECT ${STANDARD_CATALOGUE_COLUMNS} FROM standards${where} ORDER BY id`
    ).all<Record<string, any>>();
    // Which documents an IES member may open without a subscription — the same
    // set a Non-Subscriber's search is scoped to (search.ts), so List Standards
    // links exactly those rows for a member (client 10/15/26: "Non-Subscriber
    // Member (lighting science collection access)"). Fail-soft to none.
    const lighting = await liteAllowedStandards(env).catch(() => new Set<string>());

    // Resolve the committee here rather than in the browser, so the ToC and the
    // result cards credit and link it identically (DO34).
    const standards = (result.results || []).map(s => ({
      ...catalogueEntry(s, url.origin),
      lighting_science: lighting.has(s.id),
    }));
    return json({ standards });
  }

  // ── GET /api/standards/:id/outline — the table of contents (client DO082) ──
  // "Provide easy access to TOC for each document … even if the user is on
  //  LensyLite (non-subscriber)." So it is gated on a SESSION (requireReadAccess,
  //  applied by the router) but not on a corpus tier: a table of contents is
  //  metadata about a document, not the document.
  //
  // Two sources, in order: the indexed outline, which carries page numbers and
  // therefore links; and — for a standard ingested before migration 0015 — the
  // section-title map, which gives the same headings without pages. Saying WHICH
  // is what lets the page explain why the links are missing.
  if (decodePathSegment(parts[3]) === 'outline') {
    // Only the columns the outline is built from — never the stored row.
    const standard = await env.DB.prepare(
      'SELECT id, title, full_designation, page_count, vitrium_web_url,' +
      ' outline_json, sections_json, page_labels_json FROM standards WHERE id = ?'
    ).bind(id).first<Record<string, any>>();
    if (!standard) return json({ error: 'Standard not found' }, 404);

    const indexed = parseOutline(standard.outline_json);
    const outline = indexed.length > 0
      ? indexed
      : outlineFromSectionMap(parseJsonObject(standard.sections_json));
    const libraryUrl = toLibraryUrlOrNull(standard.vitrium_web_url);
    const pageLabels = parsePageLabels(standard.page_labels_json);
    return json({
      standard: {
        id: standard.id,
        designation: standard.full_designation || `ANSI/IES ${standard.id}`,
        title: standard.title && standard.title !== standard.id ? standard.title : null,
        page_count: standard.page_count ?? null,
        library_url: libraryUrl,
      },
      source: indexed.length > 0 ? 'index' : (outline.length > 0 ? 'sections' : 'none'),
      outline: outline.map(e => ({
        ...e,
        // The page as printed (Dan, 11/06/26); `page` stays the PDF index.
        label: pageLabelFor(pageLabels, e.page),
        // A page-targeted link, so a TOC entry opens where it points.
        url: (libraryUrl && e.page != null) ? `${libraryUrl}#page=${e.page}` : null,
      })),
    });
  }

  // ── GET /api/standards/:id ────────────────────────────────────────────────
  // A session (any tier) gets the CATALOGUE fields — the same columns the
  // public list publishes — by explicit allowlist. This used to be `SELECT *`:
  // it handed any signed-in account the storage identifiers (r2_key,
  // vitrium_doc_id, lease_addon_doc_ids) and the extracted content columns
  // (pages_json, tables_json, statements_json …). No page in src/frontend
  // calls this route; a new column must be added to the allowlist on purpose.
  //
  // The stored row is for STAFF only (an administrator's session or the staff
  // bearer): scripts/verify-ingest.js and verify-feedback.js read chunk_count,
  // sections_json and reference_markers_json from it, and rely on `*` to
  // survive a migration that is behind the deployed Worker.
  const staff = (await requireAdminAccess(request, env)) === null;
  if (staff) {
    const row = await env.DB.prepare('SELECT * FROM standards WHERE id = ?')
      .bind(id).first<Record<string, any>>();
    if (!row) return json({ error: 'Standard not found' }, 404);
    return json({ standard: { ...row, vitrium_web_url: toLibraryUrlOrNull(row.vitrium_web_url) } });
  }

  const standard = await env.DB.prepare(
    `SELECT ${STANDARD_CATALOGUE_COLUMNS} FROM standards WHERE id = ?`
  ).bind(id).first<Record<string, any>>();
  if (!standard) return json({ error: 'Standard not found' }, 404);
  return json({ standard: catalogueEntry(standard, url.origin) });
}

// ─── Projects Handlers ────────────────────────────────────────────────────────

/**
 * The account a bookmark request acts for: the lowercased email on the ies_auth
 * cookie, or null (the staff bearer, or no session).
 *
 * Collections are PER ACCOUNT (client 10/09/26 #1E). Until then every caller
 * sent the Phase 1 placeholder user_id 1, so all readers shared one pool — the
 * client's own collections appeared on a test account's Bookmarks page.
 */
async function collectionOwner(request: Request, env: Env): Promise<string | null> {
  try {
    const sso = await getSsoState(request, env);
    if (sso.state !== 'ok' || !sso.user?.email) return null;
    return String(sso.user.email).trim().toLowerCase() || null;
  } catch (err) {
    console.error('bookmarks: session read failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Does this account own this collection? A stranger's id answers exactly like a missing one. */
async function ownsProject(env: Env, projectId: string, owner: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT id FROM projects WHERE id = ? AND owner_email = ?')
    .bind(projectId, owner).first();
  return !!row;
}

async function handleProjects(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean);
  // ['api', 'projects'] or ['api', 'projects', :id] or ['api', 'projects', :id, 'applications', :appId]
  const projectId = parts[2];
  const subResource = parts[3]; // 'applications' | 'export' | undefined
  const appId = parts[4];

  // Reading a shared collection by its token is the one route that needs no
  // account (client DO52) — the token IS the permission.
  if (projectId === 'shared' && subResource && !appId && request.method === 'GET') {
    return getSharedCollection(env, subResource);
  }
  // …and its CSV, for the recipient's "Export CSV" (client 10/19/26 #2). The
  // same citations-only columns as the owner's export.
  if (projectId === 'shared' && subResource && appId === 'csv' && request.method === 'GET') {
    const shared = await resolveSharedProject(env, subResource);
    if ('error' in shared) return json({ error: shared.error }, shared.status);
    return exportCollectionCsv(env, String(shared.project.id));
  }

  // Everything else acts on the signed-in reader's OWN collections.
  const owner = await collectionOwner(request, env);
  if (!owner) {
    return json({ error: 'sign_in_required', message: 'Sign in to use bookmarks.' }, 401);
  }

  // "Bookmark & Share Search Results with Subscribers" is a subscription
  // feature (webstore prototype 10/14/26, Digital Access table: ✓ Subscription
  // only). A Non-Subscriber may still read, export and delete what they already
  // have, and open a share link (above) — they may not create, save, share,
  // email or claim. saved-status is a POST that only reads, so it stays open.
  const writes = request.method !== 'GET' && request.method !== 'DELETE' && projectId !== 'saved-status';
  if (writes && (await resolveRequestTier(request, env)) !== 'full') {
    return json({
      error: 'subscription_required',
      message: 'Bookmarking and sharing search results is part of a Lighting Library subscription.',
    }, 403);
  }

  // A collection id in the path must belong to this account. Checked once,
  // here, so no handler below can forget it; a stranger's collection is a 404.
  if (projectId && projectId !== 'shared' && projectId !== 'saved-status') {
    if (!(await ownsProject(env, projectId, owner))) {
      return json({ error: 'Collection not found' }, 404);
    }
  }

  // Route to sub-resource handlers
  if (projectId && subResource === 'applications') {
    return handleProjectApplications(request, env, url, projectId, appId);
  }
  if (projectId && subResource === 'export') {
    return handleProjectExport(request, env, projectId, url);
  }
  // Which results are already saved (client DO61). Matched before the CRUD
  // switch below, which would otherwise read "saved-status" as a collection id.
  if (projectId === 'saved-status') {
    if (request.method === 'POST') return savedStatus(request, env, owner);
    return json({ error: 'Method not allowed' }, 405);
  }
  // Saved Search Collections (client DO37)
  if (projectId && subResource === 'csv' && request.method === 'GET') {
    return exportCollectionCsv(env, projectId);
  }
  if (projectId && subResource === 'share' && request.method === 'POST') {
    return shareCollection(env, projectId);
  }
  if (projectId && subResource === 'email' && request.method === 'POST') {
    return emailCollection(request, env, projectId);
  }
  // /api/projects/shared/:token  and  /api/projects/shared/:token/claim
  if (projectId === 'shared' && subResource) {
    const token = subResource;
    if (appId === 'claim' && request.method === 'POST') return claimSharedCollection(request, env, token, owner);
    return json({ error: 'Not found' }, 404);
  }

  // Project CRUD
  switch (request.method) {
    case 'GET':
      if (projectId) return getProject(env, projectId);
      return listProjects(env, url, owner);

    case 'POST':
      return createProject(request, env, owner);

    case 'PATCH':
      if (!projectId) return json({ error: 'Project ID required' }, 400);
      return updateProject(request, env, projectId);

    case 'DELETE':
      if (!projectId) return json({ error: 'Project ID required' }, 400);
      return deleteProject(env, projectId);

    default:
      return json({ error: 'Method not allowed' }, 405);
  }
}

async function listProjects(env: Env, url: URL, owner: string): Promise<Response> {
  // The signed-in reader's own collections (client 10/09/26 #1E). A `user_id`
  // query parameter is ignored — the session decides whose list this is.
  const status = url.searchParams.get('status') || 'Active';

  const result = await env.DB.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM project_applications pa WHERE pa.project_id = p.id) AS application_count
    FROM projects p
    WHERE p.owner_email = ? AND p.status = ?
    ORDER BY p.modified_at DESC
  `).bind(owner, status).all();

  return json({ projects: result.results });
}

async function getProject(env: Env, projectId: string): Promise<Response> {
  const project = await env.DB.prepare(
    'SELECT * FROM projects WHERE id = ?'
  ).bind(projectId).first();

  if (!project) return json({ error: 'Project not found' }, 404);

  const rows = await env.DB.prepare(`
    SELECT ${PROJECT_ITEM_COLUMNS}
    FROM project_applications pa
    LEFT JOIN applications a ON pa.application_code = a.code
    WHERE pa.project_id = ?
    ORDER BY pa.sort_order, pa.added_at
  `).bind(projectId).all<Record<string, any>>();

  // Saved links open the branded Library host whenever they were filed
  // (src/lib/library-url.js).
  const items = (rows.results || []).map((r): Record<string, any> =>
    ({ ...r, library_url: toLibraryUrlOrNull(r.library_url) }));

  // projectItemForReader runs LAST: "Cite as" reads Table_Ref from the full
  // stored snapshot, which the reader is not sent.
  const enriched = await withStandardFacts(env, await withCiteAs(env, await withSavedPageLabels(env, items)));
  return json({ project, applications: enriched.map(projectItemForReader) });
}

/**
 * What a saved item is read back with: the reader's own columns, the stored
 * snapshot (reduced by projectItemForReader before it leaves), and just enough
 * of the live row to say whether the code still means the same application.
 *
 * Named, never `pa.*` or a value column: a collection accepts any row code, so
 * whatever is read here for one saved row is readable for the whole table.
 */
const PROJECT_ITEM_COLUMNS = `
  pa.id, pa.project_id, pa.application_code, pa.result_type, pa.standard_id,
  pa.resource_title, pa.page_number, pa.library_url, pa.application_name,
  pa.reference_text, pa.custom_notes, pa.quantity, pa.room_names,
  pa.overridden, pa.override_hor_lux, pa.override_ver_lux, pa.override_reason,
  pa.sort_order, pa.added_at, pa.snapshot_data,
  a.code AS live_code, a.App AS live_app, a.App_s1 AS live_app_s1, a.Standard AS live_standard`;

/**
 * The only snapshot keys a reader is sent — the ones bookmarks.html names a
 * legacy item with. An ALLOWLIST: the other sixty-odd columns are the
 * illuminance values, categories, uniformities and notes the Partner API
 * meters, and a collection that returned them was a bulk export of the table.
 */
const SNAPSHOT_READER_KEYS = ['Standard', 'Standard_Full', 'Sub_Category', 'App', 'App_s1', 'App_s2'] as const;

/**
 * One saved item as every collection response sends it.
 *
 * A saved item must not change meaning when the corpus is re-ingested.
 * Application codes are `<STDID>_<rowIndex>`, so any extractor change that
 * shifts row numbering re-points a code at a DIFFERENT row — and the ingest
 * prune deletes codes a new parse no longer produces. Either way the live join
 * is not authoritative for something the user deliberately saved, which is why
 * `snapshot_data` is written at save time: the names shown come from it, and
 * the join is used only to flag an item worth re-checking against the standard.
 *
 * The flags are computed here, from the full snapshot, because the page only
 * gets the reduced one. `snapshot_data` stays a JSON string (the page parses it).
 */
export function projectItemForReader(row: Record<string, any>): Record<string, any> {
  const { snapshot_data, live_code, live_app, live_app_s1, live_standard, ...item } = row;
  const snapshot = parseSnapshot(snapshot_data);
  const removed = live_code == null;
  if (!snapshot) return { ...item, snapshot_data: null, snapshotMissing: removed };

  // "Moved" = the code still resolves, but to a different application than the
  // one saved. "Removed" = the code is gone from the corpus entirely.
  const moved = !removed && live_standard != null &&
    (live_app !== snapshot.App || live_app_s1 !== snapshot.App_s1 || live_standard !== snapshot.Standard);
  return {
    ...item,
    snapshot_data: JSON.stringify(
      Object.fromEntries(SNAPSHOT_READER_KEYS.map(key => [key, snapshot[key] ?? null])),
    ),
    removedFromCorpus: removed,
    reindexed: moved,
  };
}

/** project_applications.snapshot_data → the 68-column row saved at add time. */
function parseSnapshot(raw: unknown): Record<string, any> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Ceilings on what one account can file. Far above any real use — they bound
 * the work and storage a script can ask for, not a reader.
 *
 * MAX_ITEMS_PER_SAVE stays above the largest search result list: the "All"
 * checkbox on the search page saves every listed row in one request, and the
 * whole-document cards are added on top of the 200 results a search returns.
 */
const MAX_ITEMS_PER_SAVE = 250;
const MAX_ITEMS_PER_COLLECTION = 1000;
const MAX_COLLECTIONS_PER_ACCOUNT = 500;

/** The refusal when an account may not hold another collection, or null. */
async function collectionLimitReached(env: Env, owner: string): Promise<Response | null> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_email = ?')
    .bind(owner).first<{ n: number }>();
  if ((Number(row?.n) || 0) < MAX_COLLECTIONS_PER_ACCOUNT) return null;
  // `error` is the sentence the pages print; `code` is for programs.
  return json({
    error: `An account can hold ${MAX_COLLECTIONS_PER_ACCOUNT} collections. Delete one you no longer need first.`,
    code: 'collection_limit_reached',
  }, 409);
}

/** The refusal when a collection has no room for the items being added. */
function collectionFull(): Response {
  return json({
    error: `A collection can hold ${MAX_ITEMS_PER_COLLECTION} items. Save these to another collection.`,
    code: 'collection_full',
  }, 409);
}

async function createProject(request: Request, env: Env, owner: string): Promise<Response> {
  const body: any = await request.json();
  const {
    name, location, client_name, client_company,
    project_type, collection_type, designer_name, designer_company, target_codes, notes
  } = body;

  if (!name) return json({ error: 'Project name is required' }, 400);

  const refused = await collectionLimitReached(env, owner);
  if (refused) return refused;

  // user_id is NOT NULL in the 0001 schema but no longer means anything; the
  // owner is owner_email (migration 0021).
  const result = await env.DB.prepare(`
    INSERT INTO projects
      (user_id, owner_email, name, location, client_name, client_company, project_type,
       collection_type, designer_name, designer_company, target_codes, notes)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    owner, name, location || null, client_name || null, client_company || null,
    // project_type is CHECK-constrained to four construction categories;
    // collection_type is the free-text field that supports the user-definable
    // "Other" (client DO37) and is what the UI reads back.
    project_type || null, collection_type || project_type || null,
    designer_name || null, designer_company || null,
    target_codes || null, notes || null
  ).run();

  const project = await env.DB.prepare(
    'SELECT * FROM projects WHERE id = ?'
  ).bind(result.meta.last_row_id).first();

  return json({ project }, 201);
}

const PROJECT_TYPES = new Set(['New Construction', 'Renovation', 'Addition', 'Retrofit']);

async function updateProject(request: Request, env: Env, projectId: string): Promise<Response> {
  const body: any = await request.json();
  // collection_type joined the list for client 10/02/26 #2 ("allow the
  // collection details to be editable after creation") — it is the free-text
  // type that holds 'Reference' and a user-defined 'Other'.
  const allowed = ['name', 'location', 'client_name', 'client_company',
                   'project_type', 'collection_type', 'designer_name', 'designer_company',
                   'target_codes', 'status', 'notes'];
  // project_type keeps its SQL CHECK (the four construction categories);
  // anything else lands in collection_type alone instead of failing the update.
  if ('project_type' in body && !PROJECT_TYPES.has(body.project_type)) body.project_type = null;

  const fields = Object.keys(body).filter(k => allowed.includes(k));
  if (fields.length === 0) return json({ error: 'No valid fields to update' }, 400);

  const setClauses = fields.map(f => `${f} = ?`).join(', ');
  const values = fields.map(f => body[f]);

  await env.DB.prepare(
    `UPDATE projects SET ${setClauses} WHERE id = ?`
  ).bind(...values, projectId).run();

  return getProject(env, projectId);
}

async function deleteProject(env: Env, projectId: string): Promise<Response> {
  const project = await env.DB.prepare(
    'SELECT id FROM projects WHERE id = ?'
  ).bind(projectId).first();

  if (!project) return json({ error: 'Project not found' }, 404);

  // ON DELETE CASCADE handles project_applications
  await env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(projectId).run();
  return json({ deleted: true });
}

// ─── Saved Search Collections: share, claim, CSV (client DO37) ───────────────

/** The saved items of one collection, in display order. */
async function collectionItems(env: Env, projectId: string) {
  const rows = await env.DB.prepare(`
    SELECT id, application_code, result_type, standard_id, resource_title, page_number,
           library_url, application_name, reference_text, custom_notes, added_at
    FROM project_applications
    WHERE project_id = ?
    ORDER BY sort_order, added_at
  `).bind(projectId).all<Record<string, any>>();
  // Rows saved before the branded-host rewrite still hold a view.protectedpdf.com
  // link; correcting on read fixes them everywhere a saved item is shown — the
  // collection view, the CSV export, the share email and a claimed copy — with
  // no data migration.
  return withCiteAs(env, await withSavedPageLabels(env, (rows.results || []).map((r): Record<string, any> =>
    ({ ...r, library_url: toLibraryUrlOrNull(r.library_url) }))));
}

/**
 * The "Cite as" line of every saved item (Dan, 11/13/26 #2), attached on READ
 * as `cite_as: { text, url, line }` — after the printed page labels, which it
 * prints. One place for every bookmark listing: the collection page, the shared
 * view, the share email, the CSV and the print-out all read this field. The
 * standard's designation, title and year come live from the catalogue
 * (src/lib/cite-as.ts). Fail-soft: an item whose standard is unknown, or any
 * error, simply carries no citation.
 */
async function withCiteAs(env: Env, items: Record<string, any>[]): Promise<Record<string, any>[]> {
  const idOf = (it: Record<string, any>): string | null =>
    catalogueIdFor(it.standard_id || (/^(.+)_\d+$/.exec(String(it.application_code || ''))?.[1] ?? null));
  const ids = [...new Set(items.map(idOf).filter((v): v is string => !!v))];
  if (ids.length === 0) return items;
  try {
    const rows = await env.DB.prepare(
      `SELECT id, full_designation, title, published_date, vitrium_web_url
       FROM standards WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all<CiteStandard>();
    const byId = new Map((rows.results || []).map(r => [r.id, r]));
    return items.map(it => {
      const cite = buildCiteAs(byId.get(idOf(it) || ''), it);
      return cite ? { ...it, cite_as: cite } : it;
    });
  } catch (err) {
    console.error('saved-item citations failed (non-fatal):', err instanceof Error ? err.message : String(err));
    return items;
  }
}

/**
 * The printed page of every saved item (Dan, 11/06/26: "p. 42" must read
 * "p. 33"). A bookmark stores the PDF page index — its Library link needs it —
 * so the printed label is resolved on READ, which also corrects every bookmark
 * saved before labels existed: `page_label` is added, and a title that ends in
 * the index (a passage or table-of-contents bookmark, "…, p. 42") is rewritten
 * to end in the label. Fail-soft: without labels the items go back unchanged.
 */
async function withSavedPageLabels(env: Env, items: Record<string, any>[]): Promise<Record<string, any>[]> {
  const idOf = (it: Record<string, any>): string | null =>
    it.standard_id || (/^(.+)_\d+$/.exec(String(it.application_code || ''))?.[1] ?? null);
  const ids = [...new Set(items.filter(it => it.page_number != null).map(idOf).filter((v): v is string => !!v))];
  if (ids.length === 0) return items;
  try {
    const rows = await env.DB.prepare(
      `SELECT id, page_labels_json FROM standards WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all<{ id: string; page_labels_json: string | null }>();
    const byId = new Map((rows.results || []).map(r => [r.id, parsePageLabels(r.page_labels_json)]));
    return items.map(it => {
      const label = pageLabelFor(byId.get(idOf(it) || '') || null, it.page_number);
      if (!label) return it;
      const title = typeof it.resource_title === 'string'
        ? it.resource_title.replace(new RegExp(`(,\\s*p\\.\\s*)${Number(it.page_number)}$`), (_m: string, p: string) => `${p}${label}`)
        : it.resource_title;
      return { ...it, page_label: label, resource_title: title };
    });
  } catch (err) {
    console.error('saved-item page labels failed (non-fatal):', err instanceof Error ? err.message : String(err));
    return items;
  }
}

/**
 * The facts a saved item's buttons need about its standard, read live (client
 * 10/22/26 #4: the Shared With You page uses List Standards' Open in Library /
 * Subscribe / Lease Standard logic): whether the edition is current, its lease
 * URL, and whether an IES member may open it (the Lighting Science Collection —
 * the same set /api/standards marks). Never stored on the item: a standard
 * that is superseded after the save must stop offering a lease.
 *
 * Legacy illuminance rows carry no standard_id; their code is `<STDID>_<row>`.
 * Fail-soft: on any error the items go back unchanged, and the page falls back
 * to the stored library_url alone.
 */
async function withStandardFacts(env: Env, items: Record<string, any>[]): Promise<Record<string, any>[]> {
  const idOf = (it: Record<string, any>): string | null =>
    it.standard_id || (/^(.+)_\d+$/.exec(String(it.application_code || ''))?.[1] ?? null);
  const ids = [...new Set(items.map(idOf).filter((v): v is string => !!v))];
  if (ids.length === 0) return items;
  try {
    const [rows, lighting] = await Promise.all([
      env.DB.prepare(
        `SELECT id, status, buy_url FROM standards WHERE id IN (${ids.map(() => '?').join(',')})`
      ).bind(...ids).all<{ id: string; status: string; buy_url: string | null }>(),
      liteAllowedStandards(env).catch(() => new Set<string>()),
    ]);
    const byId = new Map((rows.results || []).map(r => [r.id, r]));
    return items.map(it => {
      const id = idOf(it);
      const s = id ? byId.get(id) : undefined;
      if (!s) return it;
      return {
        ...it,
        standard_id: id,
        standard_current: String(s.status || '').toLowerCase() === 'active',
        buy_url: s.buy_url || null,
        lighting_science: lighting.has(s.id),
      };
    });
  } catch (err) {
    console.error('saved-item standard facts failed (non-fatal):', err instanceof Error ? err.message : String(err));
    return items;
  }
}

/**
 * Mint (or reuse) the share token for a collection.
 *
 * The link COPIES the collection into the recipient's account rather than giving
 * access to this one — so the token is a claim ticket, not a capability on the
 * owner's data, and re-sharing the same collection reuses the token so previously
 * sent links keep working.
 */
async function shareCollection(env: Env, projectId: string): Promise<Response> {
  const project = await env.DB.prepare('SELECT id, share_token FROM projects WHERE id = ?')
    .bind(projectId).first<{ id: number; share_token: string | null }>();
  if (!project) return json({ error: 'Collection not found' }, 404);

  let token = project.share_token;
  if (!token) {
    token = newShareToken();
    await env.DB.prepare('UPDATE projects SET share_token = ? WHERE id = ?').bind(token, projectId).run();
  }
  return json({ share_token: token, path: `/collection.html?share=${token}` });
}

/**
 * Email a Saved Search Collection from Lensy itself (client DO37).
 *
 * The mail carries the citations, the per-item Library links, a "Save Search to
 * My Lensy" button and the subscribe/purchase prompts — the template is in
 * src/lib/email.ts and reprints no excerpt text, which is structural rather than
 * enforced here: a saved item holds none (see normalizeSavedItem).
 *
 * Sharing is implied by emailing: the claim button needs a token, so one is
 * minted if the collection has none — exactly what POST .../share does, reused
 * rather than requiring the caller to make two round-trips in the right order.
 *
 * Fails soft in the same shape as the invitation path: a send failure returns
 * `{ sent: false, error }` with HTTP 200 and the share link, so the UI can offer
 * the link (or the user's own mail client) instead of showing a dead end. The
 * `E_*` code is passed through — it is the difference between "onboard the
 * domain", "this address bounced before" and "retry later".
 */
async function emailCollection(request: Request, env: Env, projectId: string): Promise<Response> {
  const body: any = await request.json().catch(() => ({}));
  const to = typeof body?.to === 'string' ? body.to.trim() : '';
  if (!isEmailAddress(to)) {
    return json({ error: 'A valid recipient email address is required.' }, 400);
  }

  const collection = await env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId).first<Record<string, any>>();
  if (!collection) return json({ error: 'Collection not found' }, 404);

  let token = collection.share_token as string | null;
  if (!token) {
    token = newShareToken();
    await env.DB.prepare('UPDATE projects SET share_token = ? WHERE id = ?').bind(token, projectId).run();
  }

  const appUrl = resolveAppUrl(request, env);
  const outcome = await sendCollectionShareEmail(env, {
    to,
    senderName: typeof body?.sender_name === 'string' ? body.sender_name.trim() || null : null,
    message: typeof body?.message === 'string' ? body.message.trim() || null : null,
    collection,
    items: await collectionItems(env, projectId),
    claimUrl: `${appUrl}/bookmarks?share=${token}`,
    appUrl,
  });

  return json({ ...outcome, to, share_token: token, path: `/bookmarks?share=${token}` });
}

/** Read a shared collection by token — the recipient's preview before claiming. */
async function getSharedCollection(env: Env, token: string): Promise<Response> {
  const shared = await resolveSharedProject(env, token);
  if ('error' in shared) return json({ error: shared.error }, shared.status);
  const items = await withStandardFacts(env, await collectionItems(env, String(shared.project.id)));
  const collection = Object.fromEntries(SHARED_COLLECTION_KEYS.map(key => [key, shared.project[key] ?? null]));
  return json({ collection, applications: items, shared: true });
}

/**
 * What a share link tells its visitor about the collection. Named, because the
 * link opens without an account and the row also holds the owner's email.
 */
const SHARED_COLLECTION_KEYS = [
  'id', 'name', 'location', 'client_name', 'client_company', 'project_type', 'collection_type',
  'designer_name', 'designer_company', 'notes', 'created_at', 'modified_at',
] as const;

/** The collection a share token opens, or why it opens nothing. */
async function resolveSharedProject(
  env: Env, token: string,
): Promise<{ project: Record<string, any> } | { error: string; status: number }> {
  const project = await env.DB.prepare('SELECT * FROM projects WHERE share_token = ?')
    .bind(token).first<Record<string, any>>();
  if (!project) return { error: 'This share link is not valid.', status: 404 };
  if (project.share_expires_at && new Date(project.share_expires_at) < new Date()) {
    return { error: 'This share link has expired.', status: 410 };
  }
  return { project };
}

/**
 * Copy a shared collection into the caller's own account (client DO37: "load
 * their saved search collection into their account").
 *
 * A copy, not a grant: the recipient owns the result outright and neither side
 * can edit the other's. The source is left untouched, and the copy gets no share
 * token of its own until the new owner shares it.
 */
async function claimSharedCollection(
  request: Request, env: Env, token: string, owner: string,
): Promise<Response> {
  const shared = await resolveSharedProject(env, token);
  if ('error' in shared) return json({ error: shared.error }, shared.status);
  const source = shared.project;

  // What to do with it (client 11/12/26 #2): "Save as new Collection · Merge
  // into existing Collection · Replace existing Collection". A body with no
  // mode is the original behaviour — a new collection.
  let body: any = {};
  try { body = await request.json(); } catch { body = {}; }
  const mode = claimMode(body?.mode);
  if (!mode) return json({ error: 'Unknown save option.' }, 400);

  const items = await collectionItems(env, String(source.id));

  // One INSERT per saved item, in the shared collection's order.
  const copyInto = (projectId: number | string, list: Record<string, any>[], firstOrder = 0) =>
    list.map((it, i) => env.DB.prepare(`
      INSERT INTO project_applications
        (project_id, application_code, custom_notes, result_type, standard_id,
         resource_title, page_number, library_url, application_name, reference_text, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      projectId, it.application_code, it.custom_notes, it.result_type, it.standard_id,
      it.resource_title, it.page_number, it.library_url, it.application_name, it.reference_text,
      firstOrder + i,
    ));

  if (mode === 'new') {
    const refused = await collectionLimitReached(env, owner);
    if (refused) return refused;
    const created = await env.DB.prepare(`
      INSERT INTO projects (user_id, owner_email, name, location, client_name, client_company,
                            collection_type, designer_name, designer_company, notes)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      owner, source.name, source.location, source.client_name, source.client_company,
      source.collection_type || source.project_type, source.designer_name,
      source.designer_company, source.notes,
    ).run();
    const newId = created.meta.last_row_id as number;
    await runStatementBatches(env, copyInto(newId, items));
    return json({ mode, collection_id: newId, items: items.length, added: items.length, skipped: 0 }, 201);
  }

  // Merge and Replace act on a collection the caller already owns. The source
  // itself is refused: sharing a collection with oneself must not empty it.
  const targetId = String(body?.target_id ?? '').trim();
  if (!/^\d+$/.test(targetId) || !(await ownsProject(env, targetId, owner))) {
    return json({ error: 'Choose one of your collections.' }, 400);
  }
  if (targetId === String(source.id)) {
    return json({ error: 'That is the collection this link shares — it is already in your bookmarks.' }, 400);
  }

  if (mode === 'merge') {
    // The same rule a save applies: one row per (collection, item). What the
    // target already holds is kept as it is — notes included — and skipped.
    const existing = await env.DB.prepare(
      'SELECT application_code, MAX(sort_order) AS last, COUNT(*) AS n FROM project_applications WHERE project_id = ? GROUP BY application_code'
    ).bind(targetId).all<{ application_code: string; last: number | null; n: number }>();
    const have = new Set((existing.results || []).map(r => r.application_code));
    const last = (existing.results || []).reduce((m, r) => Math.max(m, Number(r.last) || 0), 0);
    const seen = new Set<string>();
    const fresh = items.filter(it => {
      const code = String(it.application_code);
      if (have.has(code) || seen.has(code)) return false;
      seen.add(code);
      return true;
    });
    const held = (existing.results || []).reduce((sum, r) => sum + (Number(r.n) || 0), 0);
    if (fresh.length > 0 && held + fresh.length > MAX_ITEMS_PER_COLLECTION) return collectionFull();
    await runStatementBatches(env, copyInto(targetId, fresh, last + 1));
    return json({
      mode, collection_id: Number(targetId), items: items.length,
      added: fresh.length, skipped: items.length - fresh.length,
    });
  }

  // Replace: the caller's collection BECOMES the shared one — its saved
  // searches and its details — and keeps its id, so its own share link (if it
  // has one) keeps working.
  await runStatementBatches(env, [
    env.DB.prepare('DELETE FROM project_applications WHERE project_id = ?').bind(targetId),
    env.DB.prepare(`
      UPDATE projects SET name = ?, location = ?, client_name = ?, client_company = ?,
                          collection_type = ?, designer_name = ?, designer_company = ?, notes = ?
      WHERE id = ?
    `).bind(
      source.name, source.location, source.client_name, source.client_company,
      source.collection_type || source.project_type, source.designer_name,
      source.designer_company, source.notes, targetId,
    ),
    ...copyInto(targetId, items),
  ]);
  return json({ mode, collection_id: Number(targetId), items: items.length, added: items.length, skipped: 0 });
}

/**
 * Run prepared statements as D1 batches of 50 — each batch is one transaction.
 * A collection of ordinary size is therefore copied, merged or replaced
 * atomically; only one past 48 saved searches spans more than one batch.
 */
async function runStatementBatches(env: Env, statements: D1PreparedStatement[], size = 50): Promise<D1Result[]> {
  const results: D1Result[] = [];
  for (let i = 0; i < statements.length; i += size) {
    results.push(...await env.DB.batch(statements.slice(i, i + size)));
  }
  return results;
}

/** The three save options of a shared collection; anything else is refused. */
export function claimMode(raw: unknown): 'new' | 'merge' | 'replace' | null {
  if (raw == null || raw === '') return 'new';
  return raw === 'new' || raw === 'merge' || raw === 'replace' ? raw : null;
}

/** CSV export in the column order the client specified (DO37). */
async function exportCollectionCsv(env: Env, projectId: string): Promise<Response> {
  const collection = await env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId).first<Record<string, any>>();
  if (!collection) return json({ error: 'Collection not found' }, 404);

  const items = await collectionItems(env, projectId);
  const header = CSV_COLUMNS.map(([, label]) => csvCell(label)).join(',');
  const rows = items.map(it => csvRowFor(it, collection).join(','));
  const csv = [header, ...rows].join('\r\n');

  // A filename derived from the topic, reduced to characters safe in a
  // Content-Disposition header on every OS.
  const slug = String(collection.name || 'collection').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${slug}-saved-searches.csv"`,
    },
  });
}

// ─── Saved Search items (client DO37) ────────────────────────────────────────

/** One row about to be written to project_applications. */
interface PendingItem {
  application_code: string;
  /** Kept with a copy of its application row when the code is a current one. */
  wantsSnapshot: boolean;
  /** Reported as rejected, not saved, when the code is not a current row. */
  requiresRow: boolean;
  quantity: number;
  room_names: string | null;
  custom_notes: string | null;
  result_type: string;
  standard_id: string | null;
  resource_title: string | null;
  page_number: number | null;
  library_url: string | null;
  application_name: string | null;
  reference_text: string | null;
}

/**
 * Read one entry of a save request.
 *
 * A collection holds all four result kinds (client DO37), not just
 * illuminance-table rows. An entry carrying result_type is a saved search
 * result: its reference data is normalized (and the no-contents rule enforced)
 * in src/lib/collections.js — the citation, the page and the Library link, plus
 * the application name for illuminance rows and the entry text for references,
 * nothing else from the card. A bare { application_code } is the original form.
 */
function pendingItem(raw: any): { item: PendingItem } | { rejected: Record<string, unknown> } {
  if (raw?.result_type) {
    const parsed = normalizeSavedItem(raw);
    if (!parsed.ok) return { rejected: { reason: parsed.reason, code: raw?.application_code || null } };
    const { definition_slug: _slug, ...item } = parsed.item;
    return {
      item: {
        ...item,
        wantsSnapshot: item.result_type === 'tables' && !item.application_code.startsWith('excerpt:'),
        requiresRow: false,
        quantity: 1,
        room_names: null,
      },
    };
  }

  const code = raw?.application_code == null ? '' : String(raw.application_code);
  if (!code) return { rejected: { application_code: null, reason: 'Missing application_code' } };
  return {
    item: {
      application_code: code,
      wantsSnapshot: true,
      requiresRow: true,
      quantity: raw.quantity ?? 1,
      room_names: raw.room_names || null,
      custom_notes: raw.custom_notes || null,
      result_type: 'tables',
      standard_id: null,
      resource_title: null,
      page_number: null,
      library_url: null,
      application_name: null,
      reference_text: null,
    },
  };
}

/**
 * code → the application row as JSON, for the codes that are CURRENT: an
 * active row of a standard that is not deprecated, the same rule the name
 * suggestions use. One statement for the whole save; the codes travel as one
 * JSON parameter because D1 allows only 100 bound ones.
 */
async function currentRowSnapshots(env: Env, codes: string[]): Promise<Map<string, string>> {
  if (codes.length === 0) return new Map();
  const rows = await env.DB.prepare(`
    SELECT a.*
    FROM applications a
    LEFT JOIN standards s ON s.id = a.Standard
    WHERE a.code IN (SELECT value FROM json_each(?))
      AND a.Active = 1 AND (s.status IS NULL OR s.status <> 'Deprecated')
  `).bind(JSON.stringify(codes)).all<Record<string, any>>();
  return new Map((rows.results || []).map(r => [String(r.code), JSON.stringify(r)]));
}

/**
 * POST /api/projects/saved-status — which of these results is already in one of
 * the user's collections (client DO61).
 *
 * "If that exact passage has already been saved to a search collection, change
 *  button text to '+ Save Again' … Goal: help users remember whether they have
 *  already 'saved' a particular search."
 *
 * "That exact passage" is decided by the SAME function that de-duplicates a save
 * (normalizeSavedItem → syntheticItemCode), so the button can never disagree with
 * what the save endpoint would do. Answers across every collection the user owns,
 * archived ones included: the question is whether they have filed this before,
 * not where.
 *
 * Read-only, and it returns one boolean per item and nothing else — no titles, no
 * collection names, no ids.
 */
async function savedStatus(request: Request, env: Env, owner: string): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const rawItems = Array.isArray(body?.items) ? body.items : [];
  // One search page is 50 results (POOL_SIZE); the cap keeps this inside D1's
  // bound-parameter budget with room to spare rather than trusting the caller.
  const MAX_ITEMS = 90;
  if (rawItems.length === 0) return json({ saved: [] });
  if (rawItems.length > MAX_ITEMS) {
    return json({ error: `At most ${MAX_ITEMS} items per request` }, 400);
  }

  // null for an item that is not saveable at all — it can never be saved, so it
  // can never be already-saved.
  const codes: (string | null)[] = savedItemCodes(rawItems);

  const lookup = [...new Set(codes.filter((c): c is string => !!c))];
  if (lookup.length === 0) return json({ saved: codes.map(() => false) });

  const placeholders = lookup.map(() => '?').join(',');
  const rows = await env.DB.prepare(`
    SELECT DISTINCT pa.application_code
    FROM project_applications pa
    JOIN projects p ON p.id = pa.project_id
    WHERE p.owner_email = ? AND pa.application_code IN (${placeholders})
  `).bind(owner, ...lookup).all<{ application_code: string }>();

  const saved = new Set((rows.results || []).map(r => r.application_code));
  return json({ saved: codes.map(code => !!code && saved.has(code)) });
}

// ─── Project Applications Sub-resource ───────────────────────────────────────

async function handleProjectApplications(request: Request, env: Env, url: URL, projectId: string, appId?: string): Promise<Response> {
  switch (request.method) {
    case 'POST':
      return addApplicationToProject(request, env, projectId);

    case 'PATCH':
      if (!appId) return json({ error: 'Application record ID required' }, 400);
      return updateApplicationInProject(request, env, appId, projectId);

    case 'DELETE':
      if (!appId) return json({ error: 'Application record ID required' }, 400);
      return removeApplicationFromProject(env, appId, projectId);

    default:
      return json({ error: 'Method not allowed' }, 405);
  }
}

async function addApplicationToProject(request: Request, env: Env, projectId: string): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  // Accepts single object or array for bulk add
  const rawItems: any[] = Array.isArray(body) ? body : [body];
  if (rawItems.length > MAX_ITEMS_PER_SAVE) {
    return json({
      error: `At most ${MAX_ITEMS_PER_SAVE} items can be saved at once.`,
      code: 'too_many_items',
    }, 400);
  }

  const project = await env.DB.prepare(
    'SELECT id FROM projects WHERE id = ?'
  ).bind(projectId).first();

  if (!project) {
    return json({ error: 'Project not found' }, 404);
  }

  const rejected: Record<string, unknown>[] = [];
  const pending: PendingItem[] = [];
  for (const raw of rawItems) {
    const read = pendingItem(raw);
    if ('item' in read) pending.push(read.item);
    else rejected.push(read.rejected);
  }

  // Everything the save must know is read up front — what the collection
  // already holds, and the application rows named — so a save of 200 results
  // costs two reads and its inserts, not three round-trips per item.
  const held = pending.length === 0 ? [] : (await env.DB.prepare(
    'SELECT id, application_code FROM project_applications WHERE project_id = ?'
  ).bind(projectId).all<{ id: number; application_code: string }>()).results || [];
  const idByCode = new Map<string, number | null>(held.map(r => [r.application_code, r.id]));
  const snapshots = await currentRowSnapshots(env, [...new Set(
    pending.filter(p => p.wantsSnapshot && !idByCode.has(p.application_code)).map(p => p.application_code),
  )]);

  const fresh: PendingItem[] = [];
  const duplicates: string[] = [];
  for (const item of pending) {
    // One row per (collection, item) — saving the same passage twice is a
    // no-op, within one request as well as across them.
    if (idByCode.has(item.application_code)) {
      duplicates.push(item.application_code);
      continue;
    }
    // A bare code is nothing but a pointer to a row, so it needs a current one.
    // A saved SEARCH RESULT carries its own citation: a withdrawn row still
    // leaves a legitimate reference, saved without a snapshot.
    if (item.requiresRow && !snapshots.has(item.application_code)) {
      rejected.push({ application_code: item.application_code, reason: 'Application not found' });
      continue;
    }
    idByCode.set(item.application_code, null);
    fresh.push(item);
  }

  if (fresh.length > 0 && held.length + fresh.length > MAX_ITEMS_PER_COLLECTION) return collectionFull();

  // Illuminance-table items keep their 68-column snapshot: it is what makes a
  // saved row survive a re-ingest that renumbers application codes. It is
  // stored whole and read back reduced (projectItemForReader).
  const results = await runStatementBatches(env, fresh.map(item => env.DB.prepare(`
    INSERT INTO project_applications
      (project_id, application_code, snapshot_data, quantity, room_names, custom_notes,
       result_type, standard_id, resource_title, page_number, library_url,
       application_name, reference_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    projectId, item.application_code,
    item.wantsSnapshot ? (snapshots.get(item.application_code) ?? null) : null,
    item.quantity, item.room_names, item.custom_notes,
    item.result_type, item.standard_id, item.resource_title, item.page_number,
    item.library_url, item.application_name, item.reference_text,
  )));
  const inserted = results.map(r => r.meta.last_row_id as number);
  fresh.forEach((item, i) => idByCode.set(item.application_code, inserted[i]));

  return json({
    inserted_ids: inserted,
    skipped: duplicates.map(code => ({
      reason: 'Already saved to this collection', code, application_code: code, id: idByCode.get(code),
    })),
    rejected,
  }, inserted.length > 0 ? 201 : 200);
}

async function updateApplicationInProject(request: Request, env: Env, appId: string, projectId: string): Promise<Response> {
  const body: any = await request.json();
  const allowed = ['quantity', 'room_names', 'custom_notes',
                   'overridden', 'override_hor_lux', 'override_ver_lux',
                   'override_reason', 'sort_order'];

  const fields = Object.keys(body).filter(k => allowed.includes(k));
  if (fields.length === 0) return json({ error: 'No valid fields to update' }, 400);

  const setClauses = fields.map(f => `${f} = ?`).join(', ');
  const values = fields.map(f => body[f]);

  // Scoped to the collection in the path, whose ownership handleProjects has
  // already checked — an item id alone could name another reader's item.
  await env.DB.prepare(
    `UPDATE project_applications SET ${setClauses} WHERE id = ? AND project_id = ?`
  ).bind(...values, appId, projectId).run();

  // The same reduced item the collection shows — not the stored row, whose
  // snapshot is a whole illuminance record.
  const updated = await env.DB.prepare(`
    SELECT ${PROJECT_ITEM_COLUMNS}
    FROM project_applications pa
    LEFT JOIN applications a ON pa.application_code = a.code
    WHERE pa.id = ? AND pa.project_id = ?
  `).bind(appId, projectId).first<Record<string, any>>();
  if (!updated) return json({ error: 'Item not found' }, 404);

  return json({
    application: projectItemForReader({ ...updated, library_url: toLibraryUrlOrNull(updated.library_url) }),
  });
}

/**
 * `ref` is the item's id, or its application_code — which is what the Remove
 * button on the Bookmarks page sends. No saved code is all digits.
 */
async function removeApplicationFromProject(env: Env, ref: string, projectId: string): Promise<Response> {
  const byId = /^\d+$/.test(ref);
  let value = ref;
  if (!byId) {
    try { value = decodeURIComponent(ref); } catch { /* not encoded: use as sent */ }
  }
  await env.DB.prepare(
    `DELETE FROM project_applications WHERE ${byId ? 'id' : 'application_code'} = ? AND project_id = ?`
  ).bind(value, projectId).run();
  return json({ deleted: true });
}

// ─── Export Handler ───────────────────────────────────────────────────────────

async function handleProjectExport(request: Request, env: Env, projectId: string, url: URL): Promise<Response> {
  const format = url.searchParams.get('format') || 'json';

  const projectResponse = await getProject(env, projectId);
  const projectData = await projectResponse.json() as { project?: unknown; applications?: unknown };

  if (format === 'json') {
    return json(projectData);
  }

  // PDF and Excel generation are handled client-side for MVP
  // (server-side generation deferred to Phase 2)
  return json({
    error: 'PDF and Excel export are generated client-side.',
    hint: 'Use format=json to get the raw data for client-side rendering.',
    project: projectData.project,
    applications: projectData.applications,
  }, 200);
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function withCors(response: Response): Response {
  const newHeaders = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    newHeaders.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    headers: newHeaders,
  });
}
