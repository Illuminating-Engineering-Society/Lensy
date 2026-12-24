import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { PRESETS } from '../../lib/partner-types';

const here = dirname(fileURLToPath(import.meta.url));

// Same approach as ../index.test.js: run the page's script against a stub DOM.
let elements;
let ctx;
const run = (expr) => vm.runInContext(expr, ctx);
const el = (id) => run(`document.getElementById(${JSON.stringify(id)})`);
// Values built inside the vm have their own Object prototype.
const plain = (v) => JSON.parse(JSON.stringify(v));

beforeAll(() => {
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const app = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => m[1]).find(s => s.includes('const TABS'));
  elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, value: '', innerHTML: '', textContent: '', className: '', checked: false, disabled: false,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      });
    }
    return elements.get(id);
  };
  ctx = vm.createContext({
    document: { getElementById: byId, addEventListener() {} },
    window: { addEventListener() {}, location: {} },
    location: { hash: '' },
    console,
  });
  vm.runInContext(app, ctx, { filename: 'admin/index.html:app' });
});

const partner = (over = {}) => ({
  id: 'p_1', name: 'Acme', preset: 'standard', status: 'active', scopes: ['catalog'],
  contactName: null, contactEmail: null, collections: null, standardsAllowlist: [],
  ipAllowlist: null, agreementRef: null, agreementEnds: null, termsVersion: null,
  cacheTtlHours: 24, notes: null, autoSuspend: true, coverageSince: '2026-12-01',
  ...PRESETS.standard, ...over,
});

const state = (over) => run(`paFormState(${JSON.stringify(partner(over))})`);
const patch = (before, changes) => {
  const after = { ...plain(before), ...changes };
  return plain(run(`paBuildPatch(${JSON.stringify(plain(before))}, ${JSON.stringify(after)})`));
};

describe('Partner API tab', () => {
  it('is registered with a panel for every tab', () => {
    const html = readFileSync(join(here, 'index.html'), 'utf8');
    for (const id of run('TABS.map(t => t[0])')) expect(html).toContain(`id="panel-${id}"`);
    expect(run("TABS.some(t => t[0] === 'partners')")).toBe(true);
  });

  it('shows the same plan numbers the server applies', () => {
    expect(plain(run('PA_PRESETS'))).toEqual(PRESETS);
  });

  it('sends nothing for an untouched form, even with an empty licence list', () => {
    expect(patch(state(), {})).toEqual({ patch: {} });
  });

  it('sends only what changed', () => {
    expect(patch(state(), { dailyRequests: '50', notes: 'hi', collections: 'A, B\nC' })).toEqual({
      patch: { dailyRequests: 50, notes: 'hi', collections: ['A, B', 'C'] },
    });
  });

  it('never reads a blank limit as unlimited', () => {
    expect(patch(state(), { illumDailyNew: '' }).error).toMatch(/No limit/);
    expect(patch(state(), { illumDailyNew: '', illumDailyNew_none: true }))
      .toEqual({ patch: { illumDailyNew: null } });
  });

  it('sends a plan change as the plan, plus any number that departs from it', () => {
    const chosen = plain(state(PRESETS.enterprise));
    expect(patch(state(), { ...chosen, preset: 'enterprise', dailyRequests: '7' }))
      .toEqual({ patch: { preset: 'enterprise', dailyRequests: 7 } });
  });

  it.each([[false, true], [true, false]])('says so when the public API is off (apiEnabled: %j)', async (apiEnabled, shown) => {
    run(`api = async () => ({ status: 200, data: { apiEnabled: ${apiEnabled}, partners: [], alerts: [] } })`);
    await run('loadPartners()');
    expect(/switched OFF/.test(el('pa-banner').textContent)).toBe(shown);
  });

  it('escapes partner-supplied text in the list and alerts', () => {
    const evil = '<img src=x onerror=alert(1)>';
    run(`paRows = [${JSON.stringify({ ...partner({ name: evil }), budgetPct: {
      illuminance: { coverage: 80 }, passage: { coverage: null },
    } })}]; renderPartners(0)`);
    run(`renderPartnerAlerts([${JSON.stringify({
      id: 3, severity: evil, title: evil, partnerName: evil, sentence: evil, recommendedAction: evil, day: '2026-12-24',
    })}])`);
    for (const id of ['pa-rows', 'pa-alerts']) {
      expect(el(id).innerHTML).not.toContain('<img');
      expect(el(id).innerHTML).toContain('&lt;img');
    }
    expect(el('pa-rows').innerHTML).toContain('bg-orange-500');
    expect(el('pa-rows').innerHTML).toContain('no limit');
  });

  it('escapes what partners send in the request log', () => {
    run(`renderPartnerRequests({ requests: [${JSON.stringify({
      ts: 1, endpoint: 'POST /x', status: 200, query: '<script>', ip: '<b>', results: 1,
    })}] })`);
    expect(el('pa-d-requests').innerHTML).toContain('&lt;script&gt;');
    expect(el('pa-d-requests').innerHTML).not.toContain('<b>');
  });
});
