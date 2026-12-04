/**
 * RP-10 priority for illuminance table cards (Dan, Teams 12/03/26).
 * Fixtures are production rows (2026-12-04).
 */
import { describe, it, expect } from 'vitest';
import {
  applicationContexts, spaceTerms, spaceMatchStrength, prioritizeCommonApplications,
  rowNameMatchesSpace,
} from './common-applications';
import { expandQuery } from './query-expander';

const table = (standard, levels, score = 0.65) => ({
  resultType: 'application',
  relevanceScore: score,
  application: {
    code: `${standard}:${levels.join('>')}`, standard,
    category: levels[0], sub1: levels[1] ?? null, sub2: levels[2] ?? null, sub3: levels[3] ?? null,
  },
  excerpt: null,
});
const passage = (standard, section, title, score = 0.65) => ({
  resultType: 'excerpt',
  relevanceScore: score,
  application: { code: `${standard}:${section}`, standard, category: null, sub1: null, sub2: null, sub3: null },
  excerpt: { section, sectionTitle: title, sectionPath: [{ number: section, title }], text: '…' },
});

const RP10_CORRIDOR = table('RP-10-20+E2', ['Transition Circulation Spaces', 'Circulation corridors', 'Enclosed passageways']);
const RP10_FREIGHT = table('RP-10-20+E2', ['Transition Circulation Spaces', 'Elevators, Escalators, Stairs', 'Freight', 'Cab interior']);
const RP10_LOBBY = table('RP-10-20+E2', ['Transition Circulation Spaces', 'Lobbies, Atria', 'Circulation, elevator lobbies', 'Reception desk']);
const RP28_HALLWAY = table('RP-28-25', ['Lodging, Apartments, Residential Rooms', 'Hallways (active hours)']);
const RP11_CORRIDOR = table('RP-11-26', ['Circulation corridors', 'Independent passageways']);
const RP29_CORRIDOR = table('RP-29-25', ['Circulation Areas', 'Corridors', 'General corridors']);
const RP3_KILN = table('RP-3-26', ['Classrooms', 'Arts', 'Kiln room']);
const RP3_CIRCULATION = passage('RP-3-26', '10.5', 'Circulation', 0.634);
const RP28_HALLS_TEXT = passage('RP-28-25', '3.4.3', 'Corridors and Hallways', 0.705);

const order = (results) => results.map(r =>
  `${r.application.standard} ${r.excerpt?.sectionTitle || [r.application.sub1, r.application.sub2, r.application.sub3].filter(Boolean).join(' > ')}`);

describe('the circulation synonym group (Dan: hallway = corridor = passage = passageway = circulation)', () => {
  it.each(['hallway', 'hallways', 'corridor', 'passage', 'passageway', 'circulation'])('"%s" expands to the whole group', word => {
    const expanded = expandQuery(`lighting ${word}`).toLowerCase().split(/\s+/);
    for (const w of ['hallway', 'corridor', 'passage', 'passageway', 'circulation']) expect(expanded).toContain(w);
  });

  it('every member of the group matches every other one on a card', () => {
    for (const q of ['hallway', 'corridor', 'passage', 'passageway', 'circulation']) {
      expect(spaceMatchStrength(RP28_HALLWAY, spaceTerms(q))).toBeGreaterThan(0);
      expect(spaceMatchStrength(RP29_CORRIDOR, spaceTerms(q))).toBeGreaterThan(0);
    }
  });
});

describe('applicationContexts — the building type a query names', () => {
  it.each([
    ['school corridor', ['RP-3']],
    ['hospital hallway', ['RP-29']],
    ['hallway lighting for seniors', ['RP-28']],
    ['apartment corridor', ['RP-11']],
    ['hotel corridor', ['RP-9']],
    ['office corridor', ['RP-1']],
    ['library stacks', ['RP-4']],
  ])('"%s" → %j', (q, families) => expect(applicationContexts(q)).toEqual(families));

  it.each(['lighting hallway', 'corridor illuminance', 'passageway', 'how bright should a desk be'])(
    '"%s" names no building type', q => expect(applicationContexts(q)).toEqual([]));

  it('the product names are not a library', () => {
    expect(applicationContexts('IES Lighting Library hallway')).toEqual([]);
  });
});

describe('spaceTerms — what is left once the building type and the filler are gone', () => {
  it('keeps the space', () => {
    expect(spaceTerms('lighting hallway')).toContain('hallway');
    expect(spaceTerms('school corridor')).toEqual(expect.arrayContaining(['corridor']));
    expect(spaceTerms('school corridor')).not.toContain('school');
  });
  it('is empty when the query names only a building type', () => {
    expect(spaceTerms('school lighting')).toEqual([]);
    expect(spaceTerms('How much light does a hospital need?')).toEqual([]);
  });
});

describe('spaceMatchStrength — on the card\'s own name, below its top level', () => {
  const terms = spaceTerms('lighting hallway');
  it('a corridor row matches strongly', () => expect(spaceMatchStrength(RP10_CORRIDOR, terms)).toBe(2));
  it('an elevator-lobby row matches only through "circulation"', () => expect(spaceMatchStrength(RP10_LOBBY, terms)).toBe(1));
  it('a freight elevator does not match — its "Circulation" is only the top level', () =>
    expect(spaceMatchStrength(RP10_FREIGHT, terms)).toBe(0));
  it('a passage matches by its section title', () => expect(spaceMatchStrength(RP3_CIRCULATION, terms)).toBeGreaterThan(0));
  it('"circulation" typed by the reader is a strong match', () =>
    expect(spaceMatchStrength(RP10_LOBBY, spaceTerms('circulation lighting'))).toBe(2));
});

describe('prioritizeCommonApplications', () => {
  it('"lighting hallway": RP-10 first, then the standards that name hallways', () => {
    // The production order of 2026-12-04, with the RP-10 row admitted.
    const pool = [RP28_HALLS_TEXT, RP28_HALLWAY, RP11_CORRIDOR, RP3_KILN, RP10_FREIGHT, RP10_CORRIDOR];
    const { results, plan } = prioritizeCommonApplications(pool, 'lighting hallway');
    expect(order(results).slice(0, 2)).toEqual([
      'RP-10-20+E2 Circulation corridors > Enclosed passageways',
      'RP-28-25 Corridors and Hallways',
    ]);
    expect(plan.commonLed).toBe(true);
    expect(plan.contexts).toEqual([]);
    // Nothing is dropped, and nothing else changes place.
    expect(results).toHaveLength(pool.length);
    expect(order(results).slice(2)).toEqual(order([RP28_HALLWAY, RP11_CORRIDOR, RP3_KILN, RP10_FREIGHT]));
  });

  it('"school corridor": RP-3 circulation first, RP-10 next, anything else after', () => {
    const pool = [RP10_FREIGHT, RP10_CORRIDOR, RP29_CORRIDOR, RP11_CORRIDOR, RP3_KILN, RP3_CIRCULATION];
    const { results, plan } = prioritizeCommonApplications(pool, 'school corridor');
    expect(order(results).slice(0, 2)).toEqual([
      'RP-3-26 Circulation',
      'RP-10-20+E2 Circulation corridors > Enclosed passageways',
    ]);
    expect(plan.contexts).toEqual(['RP-3']);
    expect(plan.contextLed).toBe(true);
    // RP-3's kiln room is RP-3, but it is not a corridor: it keeps its place.
    expect(order(results).indexOf('RP-3-26 Arts > Kiln room')).toBeGreaterThan(2);
  });

  it('a building type with nothing on that space: RP-10 still comes first', () => {
    const pool = [RP29_CORRIDOR, RP3_KILN, RP10_CORRIDOR];
    const { results, plan } = prioritizeCommonApplications(pool, 'school corridor');
    expect(results[0]).toBe(RP10_CORRIDOR);
    expect(plan.contextLed).toBe(false);
    expect(plan.commonLed).toBe(true);
  });

  it('a weak match does not move: an elevator lobby is "circulation", not a hallway', () => {
    // Production, "school corridor": RP-10's "Circulation, elevator lobbies"
    // rows had climbed above RP-9 / RP-29 rows that are corridors.
    const { results } = prioritizeCommonApplications([RP10_LOBBY, RP29_CORRIDOR, RP10_CORRIDOR], 'hallway');
    expect(results).toEqual([RP10_CORRIDOR, RP10_LOBBY, RP29_CORRIDOR]);
  });

  it('"school corridor": RP-3\'s section titled just "Circulation" still leads (its corridor guidance)', () => {
    const { results } = prioritizeCommonApplications([RP29_CORRIDOR, RP10_CORRIDOR, RP3_CIRCULATION], 'school corridor');
    expect(results).toEqual([RP3_CIRCULATION, RP10_CORRIDOR, RP29_CORRIDOR]);
  });

  it('desks: RP-10 files them as Reading, Writing (Dan: "hallways, desks, etc")', () => {
    const handwritten = table('RP-10-20+E2', ['Reading, Writing', 'Handwritten work', 'Ballpoint, rollerpoint, felt-tip, black']);
    const rp11Desk = table('RP-11-26', ['Home office', 'Desk']);
    const { results, plan } = prioritizeCommonApplications([rp11Desk, handwritten], 'desk lighting');
    expect(results[0]).toBe(handwritten);
    expect(plan.commonLed).toBe(true);
    expect(rowNameMatchesSpace('Handwritten work. Reading, Writing. Ballpoint, rollerpoint', spaceTerms('desk lighting'))).toBe(true);
  });

  it('"circulation" typed by the reader moves the circulation rows too', () => {
    const { results } = prioritizeCommonApplications([RP29_CORRIDOR, RP10_LOBBY], 'circulation lighting');
    expect(results[0]).toBe(RP10_LOBBY);
  });

  it('leaves the order alone when the query names no space RP-10 has', () => {
    const pool = [RP28_HALLWAY, RP10_FREIGHT];
    expect(prioritizeCommonApplications(pool, 'kiln room').results).toBe(pool);
    expect(prioritizeCommonApplications(pool, 'uniformity ratio').results).toBe(pool);
  });

  it('a pinned definition stays in front', () => {
    const def = { resultType: 'definition', relevanceScore: 1, application: { standard: 'LS-1', code: 'd' }, excerpt: null };
    const { results } = prioritizeCommonApplications([def, RP28_HALLWAY, RP10_CORRIDOR], 'corridor');
    expect(results[0]).toBe(def);
    expect(results[1]).toBe(RP10_CORRIDOR);
  });

  it('never moves a deprecated edition', () => {
    const old = { ...RP10_CORRIDOR, isDeprecated: true };
    const pool = [RP28_HALLWAY, old];
    expect(prioritizeCommonApplications(pool, 'corridor').results).toBe(pool);
  });

  it('an exterior question: RP-10 does not lead (RP-43 is the exterior default, 10/06/26 #6)', () => {
    const walkway = table('RP-10-20+E2', ['Transition Circulation Spaces', 'Elevators, Escalators, Stairs', 'Escalators, moving walkways']);
    const rp43 = table('RP-43-25', ['Pedestrian Areas', 'Common pedestrian walkways']);
    const pool = [rp43, walkway];
    expect(prioritizeCommonApplications(pool, 'walkway lighting', { leadWithCommon: false }).results).toBe(pool);
    expect(prioritizeCommonApplications(pool, 'walkway lighting').results[0]).toBe(walkway);
  });

  it('a building type and no space: that standard first, RP-10 left alone', () => {
    const pool = [RP10_CORRIDOR, RP29_CORRIDOR, RP3_KILN];
    const { results } = prioritizeCommonApplications(pool, 'school lighting');
    expect(results[0]).toBe(RP3_KILN);
    expect(results[1]).toBe(RP10_CORRIDOR);
  });
});

describe('rowNameMatchesSpace — the probe admits an RP-10 row by its name', () => {
  // Application vectors carry their embed text (hierarchy, front-loaded) in excerpt_text.
  it('needs a strong match — every RP-10 row carries "Transition Circulation Spaces"', () => {
    const terms = spaceTerms('lighting hallway');
    expect(rowNameMatchesSpace('Circulation corridors Transition Circulation Spaces Enclosed passageways', terms)).toBe(true);
    expect(rowNameMatchesSpace('Elevators, Escalators, Stairs Transition Circulation Spaces Freight Cab interior', terms)).toBe(false);
    expect(rowNameMatchesSpace('Circulation corridors Enclosed passageways', [])).toBe(false);
  });
});
