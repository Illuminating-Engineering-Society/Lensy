import { describe, it, expect } from 'vitest';
import {
  definitionDTO, hasPrintedValue, illuminanceRecordDTO, illuminanceRecordKey, illuminanceUnitCount,
  outlineDTO, passageDTO, passageRecordKey, snippetPrefix, sourceDTO, standardDTO, termsDTO, withheldDTO,
} from './partner-dto';
import { AUTHORITY_NOTICE } from './guardrails';

const ROW = {
  id: 'RP-10-20', title: 'Recommended Practice: Common Applications', full_designation: 'ANSI/IES RP-10-20',
  status: 'Active', published_date: '2020-05-01', vitrium_web_url: 'https://view.protectedpdf.com/AbC123',
  page_labels_json: JSON.stringify(['i', 'ii', '1', '2', '3']),
};

const plane = (over = {}) => ({
  category: 'M', lux: 100, fc: 10, heightM: 0.76, heightFt: 2.5, avgMaxMin: 'Average',
  uniformity: '3:1', cv: 0.2, ratioBasis: 'Avg:Min', notes: 'At desk height', ...over,
});

const app = (over = {}) => ({
  code: 'S_CODE', category: 'Offices', sub1: 'Open plan', sub2: null, sub3: 'Filing', fullName: 'Offices → Open plan → Filing',
  standard: 'RP-10-20', standardFull: 'ANSI/IES RP-10-20', tableRef: 'Table A-1', rowRef: 'S_ROWREF', linkMapping: 'S_LINKMAP',
  areaOrTask: 'Area', indoorOutdoor: 'Indoor', veilingRisk: 'L', classOfPlay: null, subCategory: 'General',
  horizontal: plane(), vertical: null, task: null, tm24Eligible: true, tm24Notes: 'See TM-24', outdoor: null,
  footnotes: '1. A note', footnoteMarks: null, generalNotes: 'General', appNotes: 'Specific', ...over,
});

/** A result with a distinctive string in everything that must not leave the Worker. */
const result = (appOver = {}, over = {}) => ({
  resultType: 'application', application: app(appOver), relevanceScore: 0.98765,
  excerpt: { text: 'S_EXCERPT', pageNumber: 4, section: 'S_SECTION', chunkType: 'text', vitriumLink: 'https://x/S_EXLINK' },
  excerpts: [{ text: 'S_EXCERPTS', pageNumber: 4, section: null, chunkType: 'text', vitriumLink: 'S_EXSLINK' }],
  citation: 'S_CITATION', citationName: 'S_CITNAME', citationPage: 4,
  vitriumLink: 'https://view.protectedpdf.com/S_VITRIUM', standardLink: 'https://x/S_STDLINK',
  relatedApplications: [{ code: 'S_RELCODE', fullName: 'S_RELNAME', standard: 'S_RELSTD', standardFull: null, horLux: 98989, verLux: null }],
  referenceMarkers: [{ standard: 'S_MARKER' }], assets: [{ kind: 'table', label: 'S_ASSET', caption: 'S_CAPTION', page: 1 }],
  committee: { name: 'S_COMMITTEE', url: 'S_COMURL', exact: true }, ...over,
});

const record = (r, over = {}) => illuminanceRecordDTO({
  result: r, row: ROW, recordId: 'rec_x', rank: 1, units: 'both', query: 'filing', ...over,
});

describe('illuminanceRecordDTO', () => {
  it('carries nothing internal', () => {
    const r = result({ limitRange: { lowerCode: 'S_LOWER', upperCode: 'S_UPPER', qualifier: 'avg.' }, extra: 'S_NEWFIELD' });
    const wire = JSON.stringify(record(r));
    // Anything marked S_ is internal, whatever field it is in.
    expect(wire).not.toMatch(/S_/);
    expect(wire).not.toContain('98989');
    expect(wire).not.toContain('0.98765');
    expect(wire).not.toContain('protectedpdf');
    expect(JSON.parse(wire).limit_qualifier).toBe('avg.');
  });

  it('has exactly the contract\'s shape, without empty members', () => {
    expect(JSON.parse(JSON.stringify(record(result())))).toEqual({
      record_id: 'rec_x', rank: 1,
      application: {
        path: ['Offices', 'Open plan', 'Filing'], area_or_task: 'Area', indoor_outdoor: 'Indoor',
        sub_category: 'General', veiling_risk: 'L',
      },
      horizontal: {
        category: 'M', lux: 100, fc: 10, height_m: 0.76, height_ft: 2.5, avg_max_min: 'Average',
        uniformity: '3:1', cv: 0.2, ratio_basis: 'Avg:Min', notes: 'At desk height',
      },
      tm24: { eligible: true, notes: 'See TM-24' },
      footnotes: '1. A note', general_notes: 'General', application_notes: 'Specific',
      source: {
        standard_id: 'RP-10-20', designation: 'ANSI/IES RP-10-20', title: 'Recommended Practice: Common Applications',
        table_ref: 'Table A-1', page: 4, page_label: '2', url: 'https://lighting.ies.org/AbC123#page=4',
        citation: 'Illuminating Engineering Society. ANSI/IES RP-10-20 Recommended Practice: Common Applications, '
          + 'Table A-1, p. 2. New York: IES; 2020, https://lighting.ies.org/AbC123#page=4.',
      },
    });
  });

  it('strips the other unit system and never converts', () => {
    const r = result({ horizontal: plane({ lux: 100, fc: 10, luxMax: 200, fcMax: 20 }), vertical: plane({ lux: 0, fc: null }) });
    const lux = record(r, { units: 'lux' });
    expect(lux.horizontal).toMatchObject({ lux: 100, lux_max: 200, height_m: 0.76 });
    for (const key of ['fc', 'fc_max', 'height_ft']) expect(lux.horizontal).not.toHaveProperty(key);
    expect(lux.vertical.lux).toBe(0);
    const fc = record(r, { units: 'fc' });
    expect(fc.horizontal).toMatchObject({ fc: 10, fc_max: 20, height_ft: 2.5 });
    for (const key of ['lux', 'lux_max', 'height_m']) expect(fc.horizontal).not.toHaveProperty(key);
    expect(fc.vertical).not.toHaveProperty('fc');
  });

  it('names footnote levels by their place in path, not by column', () => {
    const dto = record(result({
      footnoteMarks: {
        levels: { App_s3: [2], App: [1], App_s2: [9], Sub_Category: [3], S_COL: [4] },
        row: [5], columns: { glare: [6], S_COL: [7] },
      },
    }));
    // App_s2 is empty on this row, so its mark has nothing to attach to.
    expect(dto.footnote_marks).toEqual({ levels: { 0: [1], 2: [2], sub_category: [3] }, row: [5], columns: { glare: [6] } });
  });

  it('adds the AHJ notice when the query or the record calls for it', () => {
    expect(record(result())).not.toHaveProperty('authority_notice');
    expect(record(result(), { query: 'egress lighting' }).authority_notice).toBe(AUTHORITY_NOTICE);
    expect(record(result({ fullName: 'Hospital → Lobby' })).authority_notice).toBe(AUTHORITY_NOTICE);
  });

  it('drops an empty outdoor block', () => {
    const outdoor = { lightingZone: null, curfewDimming: '', maxGlareRating: null, maxUplight: null, spectrumGuidance: null, controlsRequired: null };
    expect(record(result({ outdoor }))).not.toHaveProperty('outdoor');
    expect(record(result({ outdoor: { ...outdoor, lightingZone: 'Lz3' } })).outdoor).toEqual({ lighting_zone: 'Lz3' });
  });
});

describe('illuminanceRecordKey', () => {
  it('survives a re-ingest: position and spacing are not content', async () => {
    const key = await illuminanceRecordKey(app());
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await illuminanceRecordKey(app({ code: 'other', rowRef: 'Row 9', category: ' Offices ', fullName: 'x' }))).toBe(key);
  });

  it.each([
    ['standard', { standard: 'RP-10-26' }], ['table', { tableRef: 'Table A-2' }], ['level', { sub3: 'Copying' }],
    ['location', { indoorOutdoor: 'Both' }], ['class of play', { classOfPlay: 'II' }],
    ['lux', { horizontal: plane({ lux: 150 }) }], ['uniformity', { horizontal: plane({ uniformity: '2:1' }) }],
    ['plane', { horizontal: null, vertical: plane() }],
    // Everything else the record prints: left out, one of two such rows would silently disappear.
    ['veiling risk', { veilingRisk: 'H' }], ['category', { horizontal: plane({ category: 'P' }) }],
    ['height', { horizontal: plane({ heightM: 1.22 }) }], ['height in feet', { horizontal: plane({ heightFt: 4 }) }],
    ['avg/max/min', { horizontal: plane({ avgMaxMin: 'Minimum' }) }], ['cv', { horizontal: plane({ cv: 0.3 }) }],
    ['ratio basis', { horizontal: plane({ ratioBasis: 'Max:Min' }) }], ['plane notes', { horizontal: plane({ notes: 'On the floor' }) }],
    ['footnotes', { footnotes: '2. Other' }], ['application notes', { appNotes: 'Other' }], ['TM-24', { tm24Eligible: false }],
    ['glare rating', { outdoor: { maxGlareRating: 'G1' } }], ['uplight', { outdoor: { maxUplight: 'U1' } }],
    ['curfew', { outdoor: { curfewDimming: '50%' } }], ['controls', { outdoor: { controlsRequired: 'Yes' } }],
    ['spectrum', { outdoor: { spectrumGuidance: '3000 K' } }], ['limit qualifier', { limitRange: { lowerCode: 'a', upperCode: 'b', qualifier: 'avg.' } }],
    ['a value one level over', { sub3: null, sub4: 'Filing' }],
  ])('changes with the %s', async (_name, over) => {
    expect(await illuminanceRecordKey(app(over))).not.toBe(await illuminanceRecordKey(app()));
  });

  it('is the same for a row printed twice, whatever the general notes around it', async () => {
    expect(await illuminanceRecordKey(app({ generalNotes: 'Other table notes', footnotes: ' 1.  A note ' })))
      .toBe(await illuminanceRecordKey(app()));
  });

  it('counts a merged limit pair as two units, under its own key', async () => {
    const merged = app({ horizontal: plane({ luxMax: 200 }), limitRange: { lowerCode: 'a', upperCode: 'b', qualifier: null } });
    expect([illuminanceUnitCount(app()), illuminanceUnitCount(merged)]).toEqual([1, 2]);
    expect(await illuminanceRecordKey(merged)).not.toBe(await illuminanceRecordKey(app()));
  });
});

describe('hasPrintedValue', () => {
  it('needs a number in the units asked for; 0 is one', () => {
    expect(hasPrintedValue(app({ horizontal: null }))).toBe(false);
    expect(hasPrintedValue(app({ horizontal: plane({ lux: null, fc: null }) }))).toBe(false);
    expect(hasPrintedValue(app({ horizontal: plane({ lux: 0, fc: null }) }))).toBe(true);
    expect(hasPrintedValue(app({ horizontal: plane({ lux: 5, fc: null }) }), 'fc')).toBe(false);
  });
});

describe('snippetPrefix', () => {
  it('cuts at a word boundary and says so', () => {
    expect(snippetPrefix('alpha beta gamma', 12)).toEqual({ text: 'alpha beta', truncated: true });
    expect(snippetPrefix('alpha beta gamma', 10)).toEqual({ text: 'alpha beta', truncated: true });
    expect(snippetPrefix('alpha  beta\ngamma', 16)).toEqual({ text: 'alpha beta gamma', truncated: false });
  });
  it('never exceeds the limit, even without a boundary', () => {
    expect(snippetPrefix('a'.repeat(50), 20).text).toHaveLength(20);
    expect(snippetPrefix('aaa😀', 4).text).toBe('aaa');
    expect(snippetPrefix('alpha beta', NaN).text).toBe('');
  });
  it('admits that a passage stored at the ingest limit was itself cut', () => {
    expect(snippetPrefix('a'.repeat(500), 500).truncated).toBe(true);
  });
});

describe('passageDTO', () => {
  const passage = (text, over = {}) => ({
    ...result(), resultType: 'excerpt', application: app({ code: 'RP-10-20-chunk-S_42' }),
    excerpt: {
      text, pageNumber: 5, section: '3.2', sectionTitle: 'Glare', chunkType: 'text', vitriumLink: 'S_LINK',
      sectionPath: [{ number: '3', title: 'Quality' }, { number: '3.2', title: 'Glare' }], ...over,
    },
  });
  const build = (r, snippetChars = 20) => passageDTO({ result: r, row: ROW, passageId: 'rec_p', rank: 2, snippetChars, query: 'glare' });

  it('gives the opening, its place, and nothing internal', () => {
    const dto = build(passage('Discomfort glare depends on luminance and S_TAIL'));
    expect(dto).toMatchObject({
      passage_id: 'rec_p', rank: 2, text: 'Discomfort glare', truncated: true, formula_omitted: false,
      section: '3.2', section_title: 'Glare', section_path: ['3 Quality', '3.2 Glare'],
      source: { page: 5, page_label: '3', url: 'https://lighting.ies.org/AbC123#page=5' },
    });
    expect(dto.source.citation).toContain('Section 3.2, p. 3.');
    expect(JSON.stringify(dto)).not.toMatch(/S_|chunk/);
  });

  it('has exactly the contract\'s shape, without empty members', () => {
    const wire = r => JSON.parse(JSON.stringify(build(r)));
    expect(wire(passage('Discomfort glare depends on luminance and S_TAIL'))).toEqual({
      passage_id: 'rec_p', rank: 2, text: 'Discomfort glare', truncated: true, formula_omitted: false,
      section: '3.2', section_title: 'Glare', section_path: ['3 Quality', '3.2 Glare'],
      source: {
        standard_id: 'RP-10-20', designation: 'ANSI/IES RP-10-20', title: 'Recommended Practice: Common Applications',
        page: 5, page_label: '3', url: 'https://lighting.ies.org/AbC123#page=5',
        citation: expect.stringContaining('Section 3.2, p. 3.'),
      },
    });
    expect(Object.keys(wire(passage('Glare', { section: null, sectionTitle: null, sectionPath: null })))).toEqual(
      ['passage_id', 'rank', 'text', 'truncated', 'formula_omitted', 'source']);
  });

  it('keys on the whole passage, whatever the snippet length', async () => {
    const key = await passageRecordKey('RP-10-20', 'one two\nthree');
    expect(key).toMatch(/^[0-9a-f]{40}$/);
    expect(await passageRecordKey('RP-10-20', ' one  two three ')).toBe(key);
    expect(await passageRecordKey('RP-10-20', 'one two four')).not.toBe(key);
    expect(await passageRecordKey('RP-9-20', 'one two three')).not.toBe(key);
  });
});

describe('sourceDTO', () => {
  it('omits what is not known and refuses a link that is not https', () => {
    const dto = sourceDTO({ ...ROW, title: 'RP-10-20', vitrium_web_url: 'javascript:alert(1)', page_labels_json: 'junk' }, { page: 4 });
    expect(dto).toEqual({
      standard_id: 'RP-10-20', designation: 'ANSI/IES RP-10-20', title: 'ANSI/IES RP-10-20', page: 4,
      citation: expect.stringContaining('ANSI/IES RP-10-20, p. 4.'),
    });
    expect(dto.citation).not.toContain('javascript');
  });
  it('uses the curated name for a row without one', () => {
    const dto = sourceDTO({ ...ROW, title: 'RP-10-20', full_designation: null }, {}, { title: 'Curated Title', fullDesignation: 'ANSI/IES RP-10-20' });
    expect(dto).toMatchObject({ title: 'Curated Title', designation: 'ANSI/IES RP-10-20' });
  });
});

describe('standardDTO', () => {
  const full = {
    ...ROW, year: 2020, author: 'S_PERSON Jane Doe', collection: 'Lighting Applications', description: 'About', page_count: 80,
    thumbnail_url: '/api/covers/RP-10-20', buy_url: 'https://store.ies.org/x', has_illuminance_tables: 1,
    illuminance_tables_json: JSON.stringify([{ title: 'Table A-1. Common', page: 4, label: null, note: 'S_NOTE' }]),
    r2_key: 'S_R2', vitrium_doc_id: 'S_DOC', tables_json: 'S_TABLES',
  };
  it('lists tables only in detail, and never staff notes or storage keys', () => {
    const list = standardDTO(full, 'https://lens.ies.org');
    expect(list).toMatchObject({ has_illuminance_tables: true, cover_url: 'https://lens.ies.org/api/covers/RP-10-20', year: 2020 });
    expect(list).not.toHaveProperty('illuminance_tables');
    const detail = standardDTO(full, 'https://lens.ies.org', null, true);
    expect(detail.illuminance_tables).toEqual([
      { title: 'Table A-1. Common', page_label: '2', url: 'https://lighting.ies.org/AbC123#page=4' },
    ]);
    expect(JSON.stringify(detail)).not.toMatch(/S_/);
  });
});

describe('outlineDTO', () => {
  it('links entries by page, and falls back to the section map', () => {
    const outline = JSON.stringify([
      { number: '1.0', title: 'Scope', page: 3 }, { number: '2.0', title: 'Design', page: null },
      { number: '7', title: 'As designed by', page: 5 }, { number: '5', title: 'Proposed change', page: 5 }, 'junk',
    ]);
    expect(outlineDTO({ ...ROW, outline_json: outline, sections_json: null }).entries).toEqual([
      { number: '1.0', title: 'Scope', page: 3, page_label: '1', url: 'https://lighting.ies.org/AbC123#page=3' },
      { number: '2.0', title: 'Design' },
    ]);
    expect(outlineDTO({ ...ROW, outline_json: null, sections_json: '{"2.0":"B","1.0":"A"}' }).entries)
      .toEqual([{ number: '1.0', title: 'A' }, { number: '2.0', title: 'B' }]);
    expect(outlineDTO({ ...ROW, outline_json: '{bad', sections_json: '[1]' }).entries).toEqual([]);
  });
});

describe('small ones', () => {
  it('definition, terms, placeholder', () => {
    const dto = definitionDTO({ term: 'glare', clause: '10.9', text: 'The sensation…', source_url: 'https://ies.org/definitions/glare/' }, null);
    expect(dto).toMatchObject({ term: 'glare', clause: '10.9', text: 'The sensation…', source_url: 'https://ies.org/definitions/glare/' });
    expect(dto.citation).toMatch(/ANSI\/IES LS-1-25 Lighting Science.*2025, https:\/\/ies\.org\/definitions\/glare\/\.$/);
    expect(termsDTO({ cacheTtlHours: 24, termsVersion: null })).toMatchObject({ cache_ttl_hours: 24, terms_version: '2026-12' });
    expect(withheldDTO(3)).toEqual({ rank: 3, withheld: true });
  });
});
