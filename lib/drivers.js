// Database adapters. Every adapter opens its connection READ-ONLY:
// this tool only ever reads from your database, it never writes.
//
// Common adapter interface:
//   dialect                         'postgres' | 'mysql' | 'sqlite'
//   listTables()                    -> [{ id, schema, name, type }]
//   describe(tableId)               -> { id, schema, name, columns[], primaryKey[] }
//   fetchRows(tableId, opts)        -> { rows, total }
//   fetchByKeys(tableId, keys[])    -> rows   (keys = [{ pkCol: value }] or full-row matchers)
//   close()

import pg from 'pg';
import mysql from 'mysql2/promise';
import { DatabaseSync } from 'node:sqlite';

const NUMERIC_TYPES = new Set([
  // postgres
  'smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision', 'decimal',
  // mysql
  'tinyint', 'mediumint', 'int', 'float', 'double', 'year',
]);

function category(dialect, dataType) {
  const t = String(dataType || '').toLowerCase();
  if (NUMERIC_TYPES.has(t)) return 'number';
  if (t === 'boolean' || t === 'bool') return 'bool';
  if (t === 'bytea' || t.includes('blob') || t.includes('binary') || t === 'bit') return 'binary';
  if (t === 'json' || t === 'jsonb') return 'json';
  if (dialect === 'sqlite') {
    if (/int|real|floa|doub|num|dec/.test(t)) return 'number';
  }
  return 'other';
}

// ---------------------------------------------------------------- Postgres
class PostgresAdapter {
  dialect = 'postgres';
  constructor(cfg) {
    this.pool = new pg.Pool({
      connectionString: cfg.url,
      max: 4,
      // Return every value as its raw text representation, so nothing gets
      // reinterpreted (timestamps keep their exact value, arrays keep {..} form, etc.)
      types: { getTypeParser: () => (v) => v },
      options: '-c default_transaction_read_only=on',
    });
  }
  q(sql, params) { return this.pool.query(sql, params).then((r) => r.rows); }
  ident(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }
  tableRef(t) { return `${this.ident(t.schema)}.${this.ident(t.name)}`; }
  parseId(id) { const i = id.indexOf('.'); return { schema: id.slice(0, i), name: id.slice(i + 1) }; }

  async listTables() {
    const rows = await this.q(`
      select table_schema as schema, table_name as name, table_type as type
      from information_schema.tables
      where table_schema not in ('pg_catalog','information_schema') and table_schema not like 'pg_toast%'
      order by (table_schema <> 'public'), table_schema, table_name`);
    return rows.map((r) => ({ id: `${r.schema}.${r.name}`, schema: r.schema, name: r.name, type: r.type.includes('VIEW') ? 'view' : 'table' }));
  }

  async describe(id) {
    const { schema, name } = this.parseId(id);
    const cols = await this.q(`
      select column_name, data_type, udt_name, is_nullable, column_default, is_identity, identity_generation, is_generated
      from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position`, [schema, name]);
    const pk = await this.q(`
      select a.attname as name
      from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = format('%I.%I', $1::text, $2::text)::regclass and i.indisprimary
      order by array_position(i.indkey::int2[], a.attnum)`, [schema, name]).catch(() => []);
    return {
      id, schema, name,
      primaryKey: pk.map((r) => r.name),
      columns: cols.map((c) => ({
        name: c.column_name,
        type: c.data_type === 'USER-DEFINED' || c.data_type === 'ARRAY' ? c.udt_name : c.data_type,
        category: category('postgres', c.data_type),
        nullable: c.is_nullable === 'YES',
        default: c.column_default,
        generated: c.is_generated === 'ALWAYS',
        identity: c.is_identity === 'YES' ? (c.identity_generation || 'BY DEFAULT') : null,
        autoIncrement: c.is_identity === 'YES' || /^nextval\(/.test(c.column_default || ''),
      })),
    };
  }

  async fetchRows(id, { limit, offset, where, orderBy, dir, keyFilter }) {
    const t = this.parseId(id);
    const params = [];
    const conds = [];
    if (where) conds.push(`(${where})`);
    if (keyFilter) {
      const ph = keyFilter.values.map((v) => { params.push(v); return `$${params.length}`; });
      conds.push(`${this.ident(keyFilter.column)}::text in (${ph.join(',')})`);
    }
    const w = conds.length ? ' where ' + conds.join(' and ') : '';
    const o = orderBy ? ` order by ${this.ident(orderBy)} ${dir === 'desc' ? 'desc' : 'asc'} nulls last` : '';
    const rows = await this.q(`select * from ${this.tableRef(t)}${w}${o} limit ${limit} offset ${offset}`, params);
    const [{ n }] = await this.q(`select count(*) as n from ${this.tableRef(t)}${w}`, params);
    return { rows, total: Number(n) };
  }

  async fetchByKeys(id, keys) {
    if (!keys.length) return [];
    const t = this.parseId(id);
    const params = [];
    const ors = keys.map((k) => '(' + Object.entries(k).map(([c, v]) => {
      if (v === null) return `${this.ident(c)} is null`;
      params.push(v);
      return `${this.ident(c)}::text = $${params.length}`;
    }).join(' and ') + ')');
    return this.q(`select * from ${this.tableRef(t)} where ${ors.join(' or ')}`, params);
  }

  // Ordered page of rows, no count (used by Compare).
  scan(id, { where, orderCols, limit, offset }) {
    const o = orderCols.length ? ` order by ${orderCols.map((c) => this.ident(c)).join(', ')}` : '';
    return this.q(`select * from ${this.tableRef(this.parseId(id))}${where ? ` where (${where})` : ''}${o} limit ${limit} offset ${offset}`);
  }

  // Every foreign key in the database: { name, table, columns, refTable, refColumns } (table ids as in listTables)
  async foreignKeys() {
    const rows = await this.q(`
      SELECT c.conname AS name, ns.nspname AS s, t.relname AS t, rns.nspname AS rs, rt.relname AS rt,
        (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n)::text AS cols,
        (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY k(n, ord)
           JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n)::text AS refcols
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace ns ON ns.oid = t.relnamespace
      JOIN pg_class rt ON rt.oid = c.confrelid JOIN pg_namespace rns ON rns.oid = rt.relnamespace
      WHERE c.contype = 'f' AND c.conparentid = 0 AND ns.nspname NOT IN ('pg_catalog', 'information_schema')`);
    return rows.map((r) => ({ name: r.name, table: `${r.s}.${r.t}`, columns: JSON.parse(r.cols), refTable: `${r.rs}.${r.rt}`, refColumns: JSON.parse(r.refcols) }));
  }

  // Rows where every column equals the given value (compared as text). -> { rows, total }
  async findEq(id, match, limit = 50) {
    const params = [];
    const w = Object.entries(match).map(([c, v]) => { params.push(String(v)); return `${this.ident(c)}::text = $${params.length}`; }).join(' AND ');
    const ref = this.tableRef(this.parseId(id));
    const rows = await this.q(`select * from ${ref} where ${w} limit ${limit}`, params);
    const [{ n }] = await this.q(`select count(*) as n from ${ref} where ${w}`, params);
    return { rows, total: Number(n) };
  }

  close() { return this.pool.end(); }
}

// ---------------------------------------------------------------- MySQL / MariaDB
class MysqlAdapter {
  dialect = 'mysql';
  constructor(cfg) {
    this.pool = mysql.createPool({
      uri: cfg.url,
      connectionLimit: 4,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      typeCast(field, next) {
        if (field.type === 'JSON') return field.string();
        return next();
      },
    });
    this.pool.on('connection', (conn) => conn.query('SET SESSION TRANSACTION READ ONLY'));
  }
  async q(sql, params) { const [rows] = await this.pool.query(sql, params); return rows; }
  ident(s) { return '`' + String(s).replace(/`/g, '``') + '`'; }

  async listTables() {
    const rows = await this.q(`select table_name as name, table_type as type from information_schema.tables
      where table_schema = database() order by table_name`);
    return rows.map((r) => ({ id: r.name, schema: null, name: r.name, type: r.type.includes('VIEW') ? 'view' : 'table' }));
  }

  async describe(id) {
    const cols = await this.q(`select column_name as name, data_type as dt, column_type as ct, is_nullable as nl,
        column_default as def, extra as extra
      from information_schema.columns where table_schema = database() and table_name = ? order by ordinal_position`, [id]);
    const pk = await this.q(`select column_name as name from information_schema.statistics
      where table_schema = database() and table_name = ? and index_name = 'PRIMARY' order by seq_in_index`, [id]);
    return {
      id, schema: null, name: id,
      primaryKey: pk.map((r) => r.name),
      columns: cols.map((c) => ({
        name: c.name,
        type: c.ct,
        category: category('mysql', c.dt),
        nullable: c.nl === 'YES',
        default: c.def,
        generated: /GENERATED/i.test(c.extra || '') && !/DEFAULT_GENERATED/i.test(c.extra || ''),
        identity: null,
        autoIncrement: /auto_increment/i.test(c.extra || ''),
      })),
    };
  }

  async fetchRows(id, { limit, offset, where, orderBy, dir, keyFilter }) {
    const params = [];
    const conds = [];
    if (where) conds.push(`(${where})`);
    if (keyFilter) { conds.push(`${this.ident(keyFilter.column)} in (?)`); params.push(keyFilter.values); }
    const w = conds.length ? ' where ' + conds.join(' and ') : '';
    const o = orderBy ? ` order by ${this.ident(orderBy)} ${dir === 'desc' ? 'desc' : 'asc'}` : '';
    const rows = await this.q(`select * from ${this.ident(id)}${w}${o} limit ${limit} offset ${offset}`, params);
    const [{ n }] = await this.q(`select count(*) as n from ${this.ident(id)}${w}`, params);
    return { rows, total: Number(n) };
  }

  async fetchByKeys(id, keys) {
    if (!keys.length) return [];
    const params = [];
    const ors = keys.map((k) => '(' + Object.entries(k).map(([c, v]) => {
      if (v === null) return `${this.ident(c)} is null`;
      params.push(v);
      return `${this.ident(c)} = ?`;
    }).join(' and ') + ')');
    return this.q(`select * from ${this.ident(id)} where ${ors.join(' or ')}`, params);
  }

  // Ordered page of rows, no count (used by Compare).
  async scan(id, { where, orderCols, limit, offset }) {
    const o = orderCols.length ? ` order by ${orderCols.map((c) => this.ident(c)).join(', ')}` : '';
    return this.q(`select * from ${this.ident(id)}${where ? ` where (${where})` : ''}${o} limit ${limit} offset ${offset}`);
  }

  async foreignKeys() {
    const rows = await this.q(`SELECT constraint_name AS name, table_name AS t, column_name AS c, referenced_table_name AS rt, referenced_column_name AS rc
      FROM information_schema.key_column_usage
      WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL AND referenced_table_schema = DATABASE()
      ORDER BY table_name, constraint_name, ordinal_position`);
    const out = new Map();
    for (const r of rows) {
      const k = r.t + '|' + r.name;
      if (!out.has(k)) out.set(k, { name: r.name, table: r.t, columns: [], refTable: r.rt, refColumns: [] });
      out.get(k).columns.push(r.c);
      out.get(k).refColumns.push(r.rc);
    }
    return [...out.values()];
  }

  async findEq(id, match, limit = 50) {
    const params = [];
    const w = Object.entries(match).map(([c, v]) => { params.push(String(v)); return `${this.ident(c)} = ?`; }).join(' AND ');
    const rows = await this.q(`select * from ${this.ident(id)} where ${w} limit ${limit}`, params);
    const [{ n }] = await this.q(`select count(*) as n from ${this.ident(id)} where ${w}`, params);
    return { rows, total: Number(n) };
  }

  close() { return this.pool.end(); }
}

// ---------------------------------------------------------------- SQLite (built into Node)
class SqliteAdapter {
  dialect = 'sqlite';
  constructor(cfg) {
    this.db = new DatabaseSync(cfg.url.replace(/^sqlite:(\/\/)?/i, ''), { readOnly: true });
  }
  q(sql, params = []) {
    const st = this.db.prepare(sql);
    st.setReadBigInts(true); // keep 64-bit integers exact
    return st.all(...params);
  }
  ident(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }

  async listTables() {
    const rows = this.q(`select name, type from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by name`);
    return rows.map((r) => ({ id: r.name, schema: null, name: r.name, type: r.type }));
  }

  async describe(id) {
    const cols = this.q(`select * from pragma_table_xinfo(?)`, [id]);
    const pk = cols.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => c.name);
    return {
      id, schema: null, name: id,
      primaryKey: pk,
      columns: cols.filter((c) => Number(c.hidden) !== 1).map((c) => ({
        name: c.name,
        type: c.type,
        category: category('sqlite', c.type),
        nullable: !Number(c.notnull),
        default: c.dflt_value,
        generated: Number(c.hidden) === 2 || Number(c.hidden) === 3,
        identity: null,
        autoIncrement: pk.length === 1 && pk[0] === c.name && /^integer$/i.test(c.type),
      })),
    };
  }

  async fetchRows(id, { limit, offset, where, orderBy, dir, keyFilter }) {
    const params = [];
    const conds = [];
    if (where) conds.push(`(${where})`);
    if (keyFilter) {
      conds.push(`cast(${this.ident(keyFilter.column)} as text) in (${keyFilter.values.map(() => '?').join(',')})`);
      params.push(...keyFilter.values.map(String));
    }
    const w = conds.length ? ' where ' + conds.join(' and ') : '';
    const o = orderBy ? ` order by ${this.ident(orderBy)} ${dir === 'desc' ? 'desc' : 'asc'}` : '';
    const rows = this.q(`select * from ${this.ident(id)}${w}${o} limit ${limit} offset ${offset}`, params);
    const [{ n }] = this.q(`select count(*) as n from ${this.ident(id)}${w}`, params);
    return { rows, total: Number(n) };
  }

  async fetchByKeys(id, keys) {
    if (!keys.length) return [];
    const params = [];
    const ors = keys.map((k) => '(' + Object.entries(k).map(([c, v]) => {
      if (v === null) return `${this.ident(c)} is null`;
      params.push(String(v));
      return `cast(${this.ident(c)} as text) = ?`;
    }).join(' and ') + ')');
    return this.q(`select * from ${this.ident(id)} where ${ors.join(' or ')}`, params);
  }

  // Ordered page of rows, no count (used by Compare).
  async scan(id, { where, orderCols, limit, offset }) {
    const o = orderCols.length ? ` order by ${orderCols.map((c) => this.ident(c)).join(', ')}` : '';
    return this.q(`select * from ${this.ident(id)}${where ? ` where (${where})` : ''}${o} limit ${limit} offset ${offset}`);
  }

  async foreignKeys() {
    const tables = this.q(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`);
    const out = [];
    for (const { name } of tables) {
      const groups = new Map();
      for (const r of this.q('select * from pragma_foreign_key_list(?) order by id, seq', [name])) {
        const id = Number(r.id);
        if (!groups.has(id)) groups.set(id, { name: `${name}_fk${id}`, table: name, columns: [], refTable: r.table, refColumns: [] });
        groups.get(id).columns.push(r.from);
        groups.get(id).refColumns.push(r.to);
      }
      for (const g of groups.values()) {
        if (g.refColumns.some((c) => c === null)) { // "REFERENCES parent" with no columns: the parent's primary key
          const pk = this.q('select name from pragma_table_info(?) where pk > 0 order by pk', [g.refTable]).map((r) => r.name);
          g.refColumns = g.refColumns.map((c, i) => c ?? pk[i]);
        }
        out.push(g);
      }
    }
    return out;
  }

  async findEq(id, match, limit = 50) {
    const params = [];
    const w = Object.entries(match).map(([c, v]) => { params.push(String(v)); return `cast(${this.ident(c)} as text) = ?`; }).join(' AND ');
    const rows = this.q(`select * from ${this.ident(id)} where ${w} limit ${limit}`, params);
    const [{ n }] = this.q(`select count(*) as n from ${this.ident(id)} where ${w}`, params);
    return { rows, total: Number(n) };
  }

  close() { this.db.close(); }
}

// ---------------------------------------------------------------- writable connection
// A single dedicated connection that CAN write. Only used by the importer, and
// only for connections the user marked "Allow writes". Always used inside a transaction.
//   query(sql, params) -> { rows, count, insertId }
export async function openWriter(cfg) {
  const dialect = cfg.dialect || detectDialect(cfg.url);
  if (dialect === 'postgres') {
    const client = new pg.Client({ connectionString: cfg.url, types: { getTypeParser: () => (v) => v } });
    await client.connect();
    return {
      dialect,
      async query(sql, params) { const r = await client.query(sql, params); return { rows: r.rows || [], count: r.rowCount ?? 0 }; },
      begin: async () => { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout = '5s'"); },
      commit: () => client.query('COMMIT'),
      rollback: () => client.query('ROLLBACK').catch(() => {}),
      close: () => client.end().catch(() => {}),
    };
  }
  if (dialect === 'mysql') {
    const conn = await mysql.createConnection({
      uri: cfg.url.replace(/^mariadb:/i, 'mysql:'),
      dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      typeCast(field, next) { return field.type === 'JSON' ? field.string() : next(); },
    });
    await conn.query('SET SESSION innodb_lock_wait_timeout = 5').catch(() => {});
    return {
      dialect,
      async query(sql, params) {
        const [r] = await conn.query(sql, params);
        return Array.isArray(r) ? { rows: r, count: r.length } : { rows: [], count: r.affectedRows, insertId: r.insertId };
      },
      begin: () => conn.beginTransaction(),
      commit: () => conn.commit(),
      rollback: () => conn.rollback().catch(() => {}),
      close: () => conn.end().catch(() => {}),
    };
  }
  if (dialect === 'sqlite') {
    const db = new DatabaseSync(cfg.url.replace(/^sqlite:(\/\/)?/i, ''));
    return {
      dialect,
      async query(sql, params = []) {
        const st = db.prepare(sql);
        st.setReadBigInts(true);
        if (/^\s*select\b/i.test(sql) || /\breturning\s+\*\s*;?\s*$/i.test(sql)) {
          const rows = st.all(...params);
          return { rows, count: rows.length };
        }
        const r = st.run(...params);
        return { rows: [], count: Number(r.changes), insertId: Number(r.lastInsertRowid) };
      },
      begin: async () => db.exec('BEGIN'),
      commit: async () => db.exec('COMMIT'),
      rollback: async () => { try { db.exec('ROLLBACK'); } catch { /* not in tx */ } },
      close: async () => db.close(),
    };
  }
  throw new Error('Unknown database type');
}

export function detectDialect(url) {
  if (/^postgres(ql)?:/i.test(url)) return 'postgres';
  if (/^(mysql|mariadb):/i.test(url)) return 'mysql';
  if (/^sqlite:/i.test(url) || /\.(db|sqlite3?|s3db)$/i.test(url)) return 'sqlite';
  return null;
}

export function createAdapter(cfg) {
  const dialect = cfg.dialect || detectDialect(cfg.url);
  if (dialect === 'postgres') return new PostgresAdapter(cfg);
  if (dialect === 'mysql') return new MysqlAdapter({ ...cfg, url: cfg.url.replace(/^mariadb:/i, 'mysql:') });
  if (dialect === 'sqlite') return new SqliteAdapter(cfg);
  throw new Error('Unknown database type. Use a postgres://, mysql:// or sqlite: URL.');
}
