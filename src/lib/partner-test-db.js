/**
 * TEST ONLY: a D1-shaped database over real SQLite (better-sqlite3), so the
 * partner modules' SQL is executed rather than pattern-matched. The upserts that
 * enforce quotas and disclosure budgets are the product; a regex mock would
 * agree with whatever they said.
 *
 * The schema is built by running migrations/*.sql in order, exactly as
 * production does, so standards/applications/definitions cannot drift from the
 * real columns.
 *
 * What it copies from D1: lazy preparation (errors surface on execution),
 * immutable bind(), `undefined` refused, the 100-parameter ceiling, a wrong
 * parameter count refused, batch() as one transaction, and the result shape.
 */

import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';

const MIGRATIONS = new URL('../../migrations/', import.meta.url);
const PARTNER_MIGRATION = '0034_partner_api.sql';
const D1_MAX_PARAMS = 100;

/** Replaying every migration takes a while; do it once and clone the bytes. */
const templates = new Map();
function template(migrated) {
  if (!templates.has(migrated)) {
    const sqlite = new Database(':memory:');
    const files = readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()
      .filter(f => (migrated ? true : f < PARTNER_MIGRATION));
    for (const file of files) sqlite.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
    templates.set(migrated, sqlite.serialize());
    sqlite.close();
  }
  return templates.get(migrated);
}

/** The SQL without string literals and comments, to look for parameters in. */
function bare(sql) {
  return sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function toSqlite(value) {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (value === null || typeof value === 'number' || typeof value === 'string' || ArrayBuffer.isView(value)) return value;
  throw new Error(`D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${value}'`);
}

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values) {
    return new Statement(this.db, this.sql, values.map(toSqlite));
  }

  /** Synchronous, so a batch cannot be interleaved with another caller. */
  execute() {
    const { sqlite } = this.db;
    this.db.queries.push({ sql: this.sql, params: this.params });
    if (this.db.failure) throw this.db.failure;
    try {
      const text = bare(this.sql);
      const numbered = [...text.matchAll(/\?(\d+)/g)].map(m => Number(m[1]));
      const anonymous = (text.match(/\?(?!\d)/g) || []).length;
      if (numbered.length && anonymous) throw new Error('mixing ? and ?N is not supported by this shim');
      const expected = numbered.length ? Math.max(...numbered) : anonymous;
      if (expected > D1_MAX_PARAMS) throw new Error('too many SQL variables');
      if (expected !== this.params.length) {
        throw new Error(`Wrong number of parameter bindings for SQL query (expected ${expected}, got ${this.params.length})`);
      }
      const statement = sqlite.prepare(this.sql);
      // better-sqlite3 treats ?1 as a parameter NAMED "1".
      const args = numbered.length
        ? [Object.fromEntries(this.params.map((v, i) => [i + 1, v]))]
        : this.params;
      const columns = statement.reader ? statement.columns().map(c => c.name) : [];
      let results = [];
      let last_row_id = 0;
      if (statement.reader) results = statement.all(...args);
      else last_row_id = Number(statement.run(...args).lastInsertRowid);
      // INSERT … RETURNING is a "reader" to better-sqlite3 but still a write.
      const changes = statement.readonly ? 0 : sqlite.prepare('SELECT changes() AS n').get().n;
      return {
        columns,
        result: {
          results, success: true,
          meta: { changes, last_row_id, changed_db: changes > 0, duration: 0, rows_read: 0, rows_written: changes },
        },
      };
    } catch (err) {
      throw new Error(`D1_ERROR: ${err.message}: SQLITE_ERROR`, { cause: err });
    }
  }

  async all() { return this.execute().result; }
  async run() { return this.execute().result; }

  async first(column) {
    const row = this.execute().result.results[0];
    if (!row) return null;
    if (column === undefined) return row;
    if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return row[column];
  }

  async raw(options = {}) {
    const { columns, result } = this.execute();
    const rows = result.results.map(row => columns.map(c => row[c]));
    return options.columnNames ? [columns, ...rows] : rows;
  }
}

class TestDb {
  constructor(bytes) {
    this.sqlite = new Database(bytes);
    this.queries = [];
    this.failure = null;
  }

  prepare(sql) { return new Statement(this, sql); }

  async batch(statements) {
    return this.sqlite.transaction(() => statements.map(s => s.execute().result))();
  }

  async exec(sql) {
    if (this.failure) throw this.failure;
    this.sqlite.exec(sql);
    return { count: 1, duration: 0 };
  }

  // ── Not D1: for tests ─────────────────────────────────────────────────────

  /** Every later statement throws this; failWith(null) heals the database. */
  failWith(error) {
    this.failure = typeof error === 'string' ? new Error(`D1_ERROR: ${error}`) : error;
  }

  /** Read or arrange state directly, outside `queries`: db.rows('SELECT …', 1, 2). */
  rows(sql, ...params) {
    const statement = this.sqlite.prepare(sql);
    if (statement.reader) return statement.all(...params);
    statement.run(...params);
    return [];
  }

  /** db.insert('standards', { id: 'RP-1-20', title: '…' }) */
  insert(table, row) {
    const columns = Object.keys(row);
    this.rows(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      ...columns.map(c => toSqlite(row[c])),
    );
  }
}

/**
 * A fresh, isolated database. Fixture rows are objects of real column names;
 * NOT NULL columns get a filler when left out. `migrated: false` stops before
 * 0034, which is how production looks between deploy and migration.
 *
 * Also on the returned object: `queries` (every statement executed, with its
 * params), failWith(error), rows(sql, ...params), insert(table, row).
 */
export function makePartnerTestDb({ standards = [], applications = [], definitions = [], migrated = true } = {}) {
  const db = new TestDb(template(migrated));
  for (const row of standards) db.insert('standards', { title: `Title of ${row.id}`, ...row });
  for (const row of applications) db.insert('applications', row);
  for (const row of definitions) {
    db.insert('definitions', { term: row.slug, html: `<p>${row.text ?? row.slug}</p>`, text: row.slug, ...row });
  }
  return db;
}
