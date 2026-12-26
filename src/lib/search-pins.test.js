/**
 * Which picked rows a search honours. The rule is checked against the page's
 * OWN suggestion code: every suggestion it can offer must pass, or a click
 * would silently lose its rows.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { dailyPinAllowance, purgeOldPins, reservePins, resolvePins, suggestionPins } from './search-pins';
import { buildApplicationNames } from './application-names';
import { makePartnerTestDb } from './partner-test-db';
import '../frontend/utils/application-suggest.js';

const { prepareIndex, suggestApplications } = globalThis.LensApplicationSuggest;

const row = (code, Standard, Sub_Category, ...path) => ({
  code, Standard, Sub_Category, ...Object.fromEntries(path.map((l, i) => [i ? `App_s${i}` : 'App', l])),
});
const ROWS = [
  row('RP923_0001', 'RP-9-23', 'INTERIOR - HOSPITALITY', 'Transition  Spaces', 'Lobbies', 'General'),
  row('RP923_0002', 'RP-9-23', 'INTERIOR - HOSPITALITY', 'Transition Spaces', 'Lobbies', 'Reception lobbies', 'Desktop'),
  row('RP923_0003', 'RP-9-23', 'INTERIOR - HOSPITALITY', 'Transition Spaces', 'lobbies', 'Reception lobbies', 'Focal wall behind desk'),
  row('RP923_0004', 'RP-9-23', 'INTERIOR - HOSPITALITY', 'Guest Room', 'Reading', 'Desk'),
  row('RP923_0005', 'RP-9-23', 'EXTERIOR - HOSPITALITY', 'Transition Spaces', 'Lobbies', 'Canopy'),
  row('RP426_0004', 'RP-4-26', null, 'Library Proper', 'Circulation, information, lending desk', 'Self-service'),
  row('RP426_0005', 'RP-4-26', null, 'Library Proper', 'Circulation, information, lending desk', 'Staffed'),
  // A level left empty in the middle, as some tables have.
  { ...row('RP220_0001', 'RP-2-20', 'RETAIL', 'Mall'), App_s2: 'Information Desks' },
  ...Array.from({ length: 30 }, (_, i) => row(`RP622_${1000 + i}`, 'RP-6-22', 'SPORTS', 'Tennis', `Class ${i % 4}`, `Row ${i}`)),
];
const find = codes => ROWS.filter(r => codes.includes(r.code));

describe('suggestionPins', () => {
  it('accepts every suggestion the search box can offer', () => {
    const index = prepareIndex(buildApplicationNames(ROWS));
    const typed = new Set(['hotel', 'store', 'hospitality lobby', 'lobbies desk', 'library staffed']);
    for (const r of index) for (const w of [...r.levelWords.flat(), ...r.groupWords]) for (let n = 2; n <= w.length; n++) typed.add(w.slice(0, n));
    let checked = 0;
    for (const text of typed) {
      for (const s of suggestApplications(index, text, 50)) {
        expect(suggestionPins(s.query, s.codes, find(s.codes)), `${text} → ${s.query}`).toEqual(s.codes);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  // handleSearch folds typography in the query (stripQueryLabel) before it
  // gets here, so a label stored with a curly apostrophe or an en dash must
  // still match the straightened text of its own click.
  it('matches a label stored with typographic punctuation', () => {
    const rows = [row('RP923_0900', 'RP-9-23', 'EXTERIOR', 'Children\u2019s play areas', 'Ages 2\u20135')];
    expect(suggestionPins("RP-9-23 Children's play areas", ['RP923_0900'], rows)).toEqual(['RP923_0900']);
    expect(suggestionPins("RP-9-23 Children's play areas > Ages 2-5", ['RP923_0900'], rows)).toEqual(['RP923_0900']);
    expect(suggestionPins('RP-9-23 Children\u2019s play areas', ['RP923_0900'], rows)).toEqual(['RP923_0900']);
  });

  const lobbies = 'RP-9-23 Transition Spaces > Lobbies';
  it('refuses rows the query does not name', () => {
    expect(suggestionPins('office illuminance', ['RP923_0001'], ROWS)).toEqual([]);
    expect(suggestionPins('RP-9-23', ['RP923_0001'], ROWS)).toEqual([]);
    expect(suggestionPins(`${lobbies} please`, ['RP923_0001'], ROWS)).toEqual([]);
  });

  it('refuses the whole list for one row from another path, banner or standard', () => {
    expect(suggestionPins(lobbies, ['RP923_0001', 'RP923_0002'], ROWS)).toEqual(['RP923_0001', 'RP923_0002']);
    for (const stray of ['RP923_0004', 'RP923_0005', 'RP426_0004']) {
      expect(suggestionPins(lobbies, ['RP923_0001', stray], ROWS), stray).toEqual([]);
    }
  });

  it('drops a code whose row is gone, and keeps the rest', () => {
    expect(suggestionPins(lobbies, ['RP923_0099', 'RP923_0001'], ROWS)).toEqual(['RP923_0001']);
    expect(suggestionPins(lobbies, ['RP923_0099'], ROWS)).toEqual([]);
  });
});

describe('dailyPinAllowance', () => {
  it('is 300 unless set, and never lifted by a typo', () => {
    expect([undefined, '', 'lots', '-1', '12x'].map(v => dailyPinAllowance({ LENSY_DAILY_PIN_CODES: v }))).toEqual([300, 300, 300, 300, 300]);
    expect(dailyPinAllowance({ LENSY_DAILY_PIN_CODES: '40' })).toBe(40);
    expect(dailyPinAllowance({ LENSY_DAILY_PIN_CODES: 'OFF' })).toBeNull();
  });
});

const DAY1 = new Date('2026-12-19T23:00:00Z');
const DAY2 = new Date('2026-12-20T01:00:00Z');

describe('reservePins', () => {
  it('spends distinct rows; a repeat is free; over the allowance nothing is written', async () => {
    const DB = makePartnerTestDb();
    expect(await reservePins({ DB }, 'prod:a', ['A_1', 'A_2'], 3, DAY1)).toEqual({ granted: true, newCodes: 2 });
    expect(await reservePins({ DB }, 'prod:a', ['A_1', 'A_2'], 3, DAY1)).toEqual({ granted: true, newCodes: 0 });
    expect(await reservePins({ DB }, 'prod:a', ['A_2', 'A_3', 'A_4'], 3, DAY1)).toEqual({ granted: false, newCodes: 0 });
    expect(await reservePins({ DB }, 'prod:a', ['A_2', 'A_3'], 3, DAY1)).toEqual({ granted: true, newCodes: 1 });
    // Full now: what is already open stays open.
    expect(await reservePins({ DB }, 'prod:a', ['A_1', 'A_3'], 3, DAY1)).toEqual({ granted: true, newCodes: 0 });
    // Another account, and the next day, start from nothing.
    expect((await reservePins({ DB }, 'prod:b', ['A_9'], 3, DAY1)).granted).toBe(true);
    expect((await reservePins({ DB }, 'prod:a', ['A_7', 'A_8', 'A_9'], 3, DAY2)).granted).toBe(true);
  });

  it('holds under parallel requests', async () => {
    const DB = makePartnerTestDb();
    const got = await Promise.all(Array.from({ length: 20 }, (_, i) => reservePins({ DB }, 'prod:a', [`A_${i}`], 5, DAY1)));
    expect(got.filter(g => g.granted)).toHaveLength(5);
  });

  it('keeps no readable row code, and forgets a day once it is over', async () => {
    const DB = makePartnerTestDb();
    await reservePins({ DB }, 'prod:a', ['RP923_0001'], 3, DAY1);
    await reservePins({ DB }, 'prod:a', ['RP923_0001'], 3, DAY2);
    expect(JSON.stringify(DB.rows('SELECT * FROM search_pin_daily'))).not.toContain('RP923');
    await purgeOldPins({ DB }, DAY2);
    expect(DB.rows('SELECT day FROM search_pin_daily')).toEqual([{ day: '2026-12-20' }]);
  });
});

describe('resolvePins', () => {
  beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  const member = { tier: 'full', staff: false, scope: 'prod', user: { sub: 'u-1', email: 'a@b.org' } };
  const query = 'RP-9-23 Transition Spaces > Lobbies';
  const filters = { application_codes: ['RP923_0001', 'RP923_0002'] };
  const makeDb = (standards = []) => makePartnerTestDb({ standards, applications: ROWS.map(r => ({ ...r, Active: 1 })) });

  it('grants a click and reports what was new', async () => {
    const DB = makeDb();
    expect(await resolvePins({ DB }, member, query, filters)).toEqual({ codes: filters.application_codes, picked: true, newCodes: 2 });
  });

  it('ignores the pins over the allowance, but still knows it was a click', async () => {
    const DB = makeDb();
    expect(await resolvePins({ DB, LENSY_DAILY_PIN_CODES: '1' }, member, query, filters)).toEqual({ codes: [], picked: true, newCodes: 0 });
    expect((await resolvePins({ DB, LENSY_DAILY_PIN_CODES: 'off' }, member, query, filters)).codes).toHaveLength(2);
  });

  it('ignores them on a database error and before migration 0035 — never a grant, never a throw', async () => {
    const DB = makeDb();
    DB.rows('DROP TABLE search_pin_daily');
    expect((await resolvePins({ DB }, member, query, filters)).codes).toEqual([]);
    expect((await resolvePins({ DB, LENSY_DAILY_PIN_CODES: 'off' }, member, query, filters)).codes).toHaveLength(2);
    DB.failWith(new Error('D1 is down'));
    expect((await resolvePins({ DB, LENSY_DAILY_PIN_CODES: 'off' }, member, query, filters)).codes).toEqual([]);
  });

  it('honours none from a non-subscriber, whose page has no codes, nor without an account to meter', async () => {
    const DB = makeDb();
    for (const tier of ['lite', 'guest', 'none']) {
      expect((await resolvePins({ DB }, { ...member, tier }, query, filters)).codes, tier).toEqual([]);
    }
    expect((await resolvePins({ DB }, { ...member, user: null }, query, filters)).codes).toEqual([]);
  });

  it('honours no row of a deprecated edition', async () => {
    const DB = makeDb([{ id: 'RP-9-23', status: 'Deprecated' }]);
    expect((await resolvePins({ DB }, member, query, filters)).codes).toEqual([]);
  });

  it('leaves staff alone, unmetered', async () => {
    const DB = makeDb();
    const got = await resolvePins({ DB }, { ...member, staff: true }, 'anything', { application_codes: ['RP426_0004', 'RP923_0001'] });
    expect(got.codes).toEqual(['RP426_0004', 'RP923_0001']);
    expect(DB.rows('SELECT * FROM search_pin_daily')).toEqual([]);
  });
});
