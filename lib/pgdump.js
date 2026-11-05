// Built-in PostgreSQL backup and restore (no pg_dump / psql needed).
//
// Backup reads the schema from the system catalog using PostgreSQL's own
// pg_get_*def() functions, and the data from one consistent snapshot
// (REPEATABLE READ, read-only). Every statement in the file is preceded by a
// "-- @dbx-stmt <nonce>" line, so restore can split it safely even when
// function bodies or values contain semicolons.
//
// Not included (same as pg_dump --no-owner --no-privileges): owners, GRANTs, roles.

import fs from 'node:fs';
import readline from 'node:readline';
import pg from 'pg';
import { literal } from './sqlgen.js';

const RAW = { getTypeParser: () => (v) => v }; // every value as its exact text form
const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const qn = (s, n) => `${q(s)}.${q(n)}`;
const lit = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const tf = (v) => v === true || v === 't';

const NUM_TYPE = /^(smallint|integer|bigint|numeric|decimal|real|double precision)\b/;

// ------------------------------------------------------------ backup

/**
 * @param opts { mode: 'full'|'schema'|'data', clean, schemas: string[], out(sql), comment(text), log(text) }
 */
export async function backupPostgres(cfg, { mode, clean, schemas = [], out, comment, log }) {
  const client = new pg.Client({ connectionString: cfg.url, types: RAW });
  await client.connect();
  const Q = async (sql, params) => (await client.query(sql, params)).rows;
  const warnings = [];
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const ver = Number((await Q('SHOW server_version_num'))[0].server_version_num);
    log(`Server: PostgreSQL ${Math.floor(ver / 10000)} · built-in exporter\n`);

    // namespace filter (alias n) + "not created by an extension" filter
    const params = [];
    let nsFilter = `n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;
    if (schemas.length) { params.push(`{${schemas.map((s) => '"' + s.replace(/"/g, '\\"') + '"').join(',')}}`); nsFilter += ` AND n.nspname = ANY($1::text[])`; }
    const notExt = (catalog, oid) => `NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = '${catalog}'::regclass AND xd.objid = ${oid} AND xd.deptype = 'e')`;

    // ---- read the catalog
    const extensions = await Q(`SELECT e.extname AS name, n.nspname AS s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname <> 'plpgsql' ORDER BY 1`);
    const nsList = await Q(`SELECT n.nspname AS s FROM pg_namespace n WHERE ${nsFilter} AND n.nspname <> 'public' AND n.nspname !~ '^pg_' AND ${notExt('pg_namespace', 'n.oid')} ORDER BY 1`, params);
    const enums = await Q(`SELECT n.nspname AS s, t.typname AS name, array_to_json(array_agg(e.enumlabel ORDER BY e.enumsortorder))::text AS labels
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE ${nsFilter} AND ${notExt('pg_type', 't.oid')} GROUP BY 1, 2 ORDER BY 1, 2`, params);
    const domains = await Q(`SELECT n.nspname AS s, t.typname AS name, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull AS nn, t.typdefault AS def,
        (SELECT string_agg('CONSTRAINT ' || quote_ident(c.conname) || ' ' || pg_get_constraintdef(c.oid), ' ' ORDER BY c.conname)
           FROM pg_constraint c WHERE c.contypid = t.oid AND c.contype = 'c') AS checks
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'd' AND ${nsFilter} AND ${notExt('pg_type', 't.oid')} ORDER BY t.oid`, params);
    const composites = await Q(`SELECT n.nspname AS s, t.typname AS name,
        (SELECT string_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum)
           FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_class c ON c.oid = t.typrelid
      WHERE t.typtype = 'c' AND c.relkind = 'c' AND ${nsFilter} AND ${notExt('pg_type', 't.oid')} ORDER BY t.oid`, params);
    const funcs = await Q(`SELECT n.nspname AS s, p.proname AS name, p.prokind AS kind, pg_get_function_identity_arguments(p.oid) AS args,
        pg_get_functiondef(p.oid) AS def,
        EXISTS (SELECT 1 FROM unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]) || p.prorettype) x(t)
                JOIN pg_type ty ON ty.oid = x.t JOIN pg_class rc ON rc.oid = ty.typrelid WHERE rc.relkind IN ('r','v','m','p','f')) AS uses_rel
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prokind IN ('f','p') AND ${nsFilter} AND ${notExt('pg_proc', 'p.oid')} ORDER BY p.oid`, params);
    const aggCount = Number((await Q(`SELECT count(*) AS c FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prokind = 'a' AND ${nsFilter} AND ${notExt('pg_proc', 'p.oid')}`, params))[0].c);
    if (aggCount) warnings.push(`${aggCount} custom aggregate function(s) are not included.`);

    const seqs = await Q(`SELECT n.nspname AS s, c.relname AS name, format_type(sq.seqtypid, NULL) AS type, sq.seqstart, sq.seqincrement, sq.seqmin, sq.seqmax, sq.seqcache, sq.seqcycle,
        (SELECT quote_ident(tn.nspname) || '.' || quote_ident(tc.relname) FROM pg_depend d JOIN pg_class tc ON tc.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) AS owned_table,
        (SELECT a.attname FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) AS owned_col
      FROM pg_sequence sq JOIN pg_class c ON c.oid = sq.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${nsFilter} AND ${notExt('pg_class', 'c.oid')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i')
      ORDER BY 1, 2`, params);

    const tables = await Q(`SELECT c.oid, n.nspname AS s, c.relname AS name, c.relkind AS kind, c.relpersistence AS persistence, c.relispartition AS ispart,
        CASE WHEN c.relispartition THEN (SELECT i.inhparent::text FROM pg_inherits i WHERE i.inhrelid = c.oid) END AS parent_oid,
        CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS bound,
        CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partkey,
        c.relrowsecurity AS rls, c.relforcerowsecurity AS frls, obj_description(c.oid, 'pg_class') AS comment
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p') AND ${nsFilter} AND ${notExt('pg_class', 'c.oid')} ORDER BY c.oid`, params);
    const inherits = await Q(`SELECT count(*) AS c FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE NOT c.relispartition AND c.relkind = 'r'`);
    if (Number(inherits[0].c)) warnings.push('Some tables use table inheritance (INHERITS); they are backed up as plain tables.');

    const views = await Q(`SELECT c.oid, n.nspname AS s, c.relname AS name, c.relkind AS kind, pg_get_viewdef(c.oid) AS def, c.relispopulated AS populated,
        array_to_string(c.reloptions, ', ') AS opts, obj_description(c.oid, 'pg_class') AS comment
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v','m') AND ${nsFilter} AND ${notExt('pg_class', 'c.oid')} ORDER BY c.oid`, params);

    const tableOids = `{${tables.map((t) => t.oid).join(',')}}`;
    const relOids = `{${[...tables, ...views].map((t) => t.oid).join(',')}}`;
    const cols = tables.length ? await Q(`SELECT a.attrelid::text AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn,
        pg_get_expr(d.adbin, d.adrelid) AS def, a.attidentity AS ident, a.attgenerated AS gen,
        CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN
          (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname) FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation) END AS coll,
        col_description(a.attrelid, a.attnum) AS comment
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`, [tableOids]) : [];
    const cons = tables.length ? await Q(`SELECT c.conrelid::text AS rel, c.confrelid::text AS ref, c.conname AS name, c.contype AS type, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c WHERE c.conrelid = ANY($1::oid[]) AND c.contype IN ('p','u','c','x','f') AND c.conislocal
      ORDER BY c.conrelid, c.contype, c.conname`, [tableOids]) : [];
    const indexes = (tables.length || views.length) ? await Q(`SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
      WHERE i.indrelid = ANY($1::oid[])
        AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p','u','x'))
        AND NOT EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = i.indexrelid)
      ORDER BY i.indexrelid`, [relOids]) : [];
    const triggers = await Q(`SELECT pg_get_triggerdef(t.oid) AS def, t.tgrelid::text AS rel FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal ${ver >= 130000 ? 'AND t.tgparentid = 0' : ''} AND ${nsFilter} AND ${notExt('pg_class', 'c.oid')} ORDER BY t.oid`, params);
    const policies = await Q(`SELECT p.schemaname AS s, p.tablename AS t, p.policyname AS name, p.permissive, p.roles::text AS roles, p.cmd, p.qual, p.with_check
      FROM pg_policies p JOIN pg_namespace n ON n.nspname = p.schemaname WHERE ${nsFilter} ORDER BY 1, 2, 3`, params);
    const viewDeps = views.length ? await Q(`SELECT DISTINCT r.ev_class::text AS v, d.refobjid::text AS dep FROM pg_rewrite r
      JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
      WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid <> r.ev_class AND r.ev_class = ANY($1::oid[])`, [`{${views.map((v) => v.oid).join(',')}}`]) : [];

    // ---- organise
    const byOid = new Map(tables.map((t) => [t.oid, { ...t, ref: qn(t.s, t.name), cols: [], cons: [] }]));
    for (const c of cols) byOid.get(c.rel)?.cols.push(c);
    for (const c of cons) byOid.get(c.rel)?.cons.push(c);
    const tlist = [...byOid.values()];

    // partition parents before their partitions
    const ordered = [];
    const placed = new Set();
    while (ordered.length < tlist.length) {
      const before = ordered.length;
      for (const t of tlist) {
        if (placed.has(t.oid)) continue;
        if (!tf(t.ispart) || placed.has(t.parent_oid) || !byOid.has(t.parent_oid)) { ordered.push(t); placed.add(t.oid); }
      }
      if (ordered.length === before) { for (const t of tlist) if (!placed.has(t.oid)) { ordered.push(t); placed.add(t.oid); } }
    }

    // data order: referenced tables first (helps data-only restores)
    const dataOrder = [];
    const done = new Set();
    const visiting = new Set();
    const visit = (t) => {
      if (done.has(t.oid) || visiting.has(t.oid)) return;
      visiting.add(t.oid);
      for (const c of t.cons) if (c.type === 'f' && c.ref !== t.oid && byOid.has(c.ref)) visit(byOid.get(c.ref));
      visiting.delete(t.oid);
      done.add(t.oid);
      dataOrder.push(t);
    };
    tlist.forEach(visit);

    // views in dependency order
    const vByOid = new Map(views.map((v) => [v.oid, v]));
    const vOrder = [];
    const vDone = new Set();
    const vVisit = (v, stack = new Set()) => {
      if (vDone.has(v.oid) || stack.has(v.oid)) return;
      stack.add(v.oid);
      for (const d of viewDeps) if (d.v === v.oid && vByOid.has(d.dep)) vVisit(vByOid.get(d.dep), stack);
      vDone.add(v.oid);
      vOrder.push(v);
    };
    views.forEach((v) => vVisit(v));

    // ---- write
    out(`SET client_encoding = 'UTF8';`);
    out('SET standard_conforming_strings = on;');
    out('SET check_function_bodies = false;');
    out('SET client_min_messages = warning;');

    const schemaPart = mode !== 'data';
    if (schemaPart) {
      if (clean) {
        comment('Drop existing objects');
        for (const v of [...vOrder].reverse()) out(`DROP ${v.kind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW'} IF EXISTS ${qn(v.s, v.name)} CASCADE;`);
        for (const t of [...ordered].reverse()) out(`DROP TABLE IF EXISTS ${t.ref} CASCADE;`);
        for (const f of funcs) out(`DROP ${f.kind === 'p' ? 'PROCEDURE' : 'FUNCTION'} IF EXISTS ${qn(f.s, f.name)}(${f.args}) CASCADE;`);
        for (const sq of seqs) out(`DROP SEQUENCE IF EXISTS ${qn(sq.s, sq.name)} CASCADE;`);
        for (const d of domains) out(`DROP DOMAIN IF EXISTS ${qn(d.s, d.name)} CASCADE;`);
        for (const t of [...composites, ...enums]) out(`DROP TYPE IF EXISTS ${qn(t.s, t.name)} CASCADE;`);
      }
      comment('Schemas and extensions');
      for (const n of nsList) out(`CREATE SCHEMA IF NOT EXISTS ${q(n.s)};`);
      for (const e of extensions) {
        if (e.s !== 'public' && !nsList.some((n) => n.s === e.s)) out(`CREATE SCHEMA IF NOT EXISTS ${q(e.s)};`);
        out(`CREATE EXTENSION IF NOT EXISTS ${q(e.name)} WITH SCHEMA ${q(e.s)};`);
      }
      comment('Types');
      for (const e of enums) out(`CREATE TYPE ${qn(e.s, e.name)} AS ENUM (${JSON.parse(e.labels).map(lit).join(', ')});`);
      for (const d of domains) out(`CREATE DOMAIN ${qn(d.s, d.name)} AS ${d.base}${d.def !== null ? ` DEFAULT ${d.def}` : ''}${tf(d.nn) ? ' NOT NULL' : ''}${d.checks ? ' ' + d.checks : ''};`);
      for (const c of composites) out(`CREATE TYPE ${qn(c.s, c.name)} AS (${c.cols || ''});`);
      comment('Functions');
      for (const f of funcs.filter((f) => !tf(f.uses_rel))) out(f.def.trim().replace(/;?\s*$/, ';'));
      comment('Sequences');
      for (const sq of seqs) {
        out(`CREATE SEQUENCE IF NOT EXISTS ${qn(sq.s, sq.name)} AS ${sq.type} INCREMENT BY ${sq.seqincrement} MINVALUE ${sq.seqmin} MAXVALUE ${sq.seqmax} START WITH ${sq.seqstart} CACHE ${sq.seqcache}${tf(sq.seqcycle) ? ' CYCLE' : ' NO CYCLE'};`);
      }
      comment('Tables');
      for (const t of ordered) {
        const unlogged = t.persistence === 'u' ? 'UNLOGGED ' : '';
        if (tf(t.ispart) && byOid.has(t.parent_oid)) {
          const local = t.cons.filter((c) => c.type !== 'f').map((c) => `CONSTRAINT ${q(c.name)} ${c.def}`);
          out(`CREATE ${unlogged}TABLE ${t.ref} PARTITION OF ${byOid.get(t.parent_oid).ref}${local.length ? ` (\n  ${local.join(',\n  ')}\n)` : ''} ${t.bound}${t.partkey ? ` PARTITION BY ${t.partkey}` : ''};`);
          continue;
        }
        const lines = t.cols.map((c) => {
          let l = `${q(c.name)} ${c.type}`;
          if (c.coll) l += ` COLLATE ${c.coll}`;
          if (c.gen === 's') l += ` GENERATED ALWAYS AS (${c.def}) STORED`;
          else if (c.gen === 'v') l += ` GENERATED ALWAYS AS (${c.def}) VIRTUAL`;
          else if (c.ident === 'a') l += ' GENERATED ALWAYS AS IDENTITY';
          else if (c.ident === 'd') l += ' GENERATED BY DEFAULT AS IDENTITY';
          else if (c.def !== null) l += ` DEFAULT ${c.def}`;
          if (tf(c.nn)) l += ' NOT NULL';
          return l;
        });
        for (const c of t.cons) if (c.type !== 'f') lines.push(`CONSTRAINT ${q(c.name)} ${c.def}`);
        out(`CREATE ${unlogged}TABLE ${t.ref} (\n  ${lines.join(',\n  ')}\n)${t.partkey ? ` PARTITION BY ${t.partkey}` : ''};`);
      }
      for (const sq of seqs) if (sq.owned_table) out(`ALTER SEQUENCE ${qn(sq.s, sq.name)} OWNED BY ${sq.owned_table}.${q(sq.owned_col)};`);
      for (const f of funcs.filter((f) => tf(f.uses_rel))) out(f.def.trim().replace(/;?\s*$/, ';'));
    }

    if (mode !== 'schema') {
      comment('Data');
      log('Data:\n');
      for (const t of dataOrder) {
        if (t.kind !== 'r') continue;
        const dcols = t.cols.filter((c) => !c.gen);
        if (!dcols.length) continue;
        const colMeta = Object.fromEntries(dcols.map((c) => [c.name, { category: NUM_TYPE.test(c.type) ? 'number' : c.type === 'boolean' ? 'bool' : 'other' }]));
        const overriding = dcols.some((c) => c.ident === 'a') ? ' OVERRIDING SYSTEM VALUE' : '';
        // Data-only restores go into tables whose triggers already exist: switch them off while loading.
        const pauseTriggers = mode === 'data' && triggers.some((tr) => tr.rel === t.oid);
        if (pauseTriggers) out(`ALTER TABLE ${t.ref} DISABLE TRIGGER USER;`);
        const head = `INSERT INTO ${t.ref} (${dcols.map((c) => q(c.name)).join(', ')})${overriding} VALUES`;
        await client.query(`DECLARE dbx_cur NO SCROLL CURSOR FOR SELECT ${dcols.map((c) => q(c.name)).join(', ')} FROM ONLY ${t.ref}`);
        let n = 0;
        for (;;) {
          const rows = (await client.query('FETCH 1000 FROM dbx_cur')).rows;
          for (let i = 0; i < rows.length; i += 250) {
            const tuples = rows.slice(i, i + 250).map((r) => `(${dcols.map((c) => literal('postgres', r[c.name], colMeta[c.name])).join(', ')})`);
            await out(`${head}\n  ${tuples.join(',\n  ')};`);
          }
          n += rows.length;
          if (rows.length < 1000) break;
        }
        await client.query('CLOSE dbx_cur');
        if (pauseTriggers) out(`ALTER TABLE ${t.ref} ENABLE TRIGGER USER;`);
        log(`  ${t.s}.${t.name}: ${n.toLocaleString()} row(s)\n`);
      }
      comment('Sequence values');
      for (const sq of seqs) {
        const [v] = await Q(`SELECT last_value, is_called FROM ${qn(sq.s, sq.name)}`);
        out(`SELECT pg_catalog.setval(${lit(qn(sq.s, sq.name))}, ${v.last_value}, ${tf(v.is_called)});`);
      }
      for (const t of tlist) {
        for (const c of t.cols.filter((c) => c.ident)) {
          const [r] = await Q('SELECT pg_get_serial_sequence($1, $2) AS seq', [t.ref, c.name]);
          if (!r?.seq) continue;
          const [v] = await Q(`SELECT last_value, is_called FROM ${r.seq}`);
          out(`SELECT pg_catalog.setval(pg_get_serial_sequence(${lit(t.ref)}, ${lit(c.name)}), ${v.last_value}, ${tf(v.is_called)});`);
        }
      }
    }

    if (schemaPart) {
      comment('Foreign keys');
      for (const t of tlist) for (const c of t.cons) if (c.type === 'f') out(`ALTER TABLE ${t.kind === 'r' && !tf(t.ispart) ? 'ONLY ' : ''}${t.ref} ADD CONSTRAINT ${q(c.name)} ${c.def};`);
      comment('Views');
      for (const v of vOrder) {
        const def = v.def.trim().replace(/;\s*$/, '');
        const opts = v.opts ? ` WITH (${v.opts})` : '';
        if (v.kind === 'm') out(`CREATE MATERIALIZED VIEW ${qn(v.s, v.name)}${opts} AS\n${def}\nWITH NO DATA;`);
        else out(`CREATE OR REPLACE VIEW ${qn(v.s, v.name)}${opts} AS\n${def};`);
      }
      comment('Indexes');
      for (const i of indexes) out(`${i.def};`);
      comment('Triggers');
      for (const t of triggers) out(`${t.def};`);
      comment('Row-level security');
      for (const t of tlist) {
        if (tf(t.rls)) out(`ALTER TABLE ${t.ref} ENABLE ROW LEVEL SECURITY;`);
        if (tf(t.frls)) out(`ALTER TABLE ${t.ref} FORCE ROW LEVEL SECURITY;`);
      }
      for (const p of policies) {
        const roles = p.roles.replace(/^\{|\}$/g, '').split(',').map((r) => r.replace(/^"|"$/g, '')).map((r) => (r === 'public' ? 'PUBLIC' : q(r))).join(', ');
        out(`CREATE POLICY ${q(p.name)} ON ${qn(p.s, p.t)} AS ${p.permissive} FOR ${p.cmd} TO ${roles}${p.qual ? ` USING (${p.qual})` : ''}${p.with_check ? ` WITH CHECK (${p.with_check})` : ''};`);
      }
      comment('Comments');
      for (const t of tlist) {
        if (t.comment) out(`COMMENT ON TABLE ${t.ref} IS ${lit(t.comment)};`);
        for (const c of t.cols) if (c.comment) out(`COMMENT ON COLUMN ${t.ref}.${q(c.name)} IS ${lit(c.comment)};`);
      }
      for (const v of vOrder) if (v.comment) out(`COMMENT ON ${v.kind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW'} ${qn(v.s, v.name)} IS ${lit(v.comment)};`);
    }
    if (mode !== 'schema') {
      const pop = vOrder.filter((v) => v.kind === 'm' && tf(v.populated));
      if (pop.length && schemaPart) { comment('Materialized view data'); for (const v of pop) out(`REFRESH MATERIALIZED VIEW ${qn(v.s, v.name)};`); }
    }
    await client.query('COMMIT');
    log(`Tables: ${tables.length} · views: ${views.length} · functions: ${funcs.length} · sequences: ${seqs.length} · indexes: ${indexes.length} · triggers: ${triggers.length}\n`);
    for (const w of warnings) log(`Note: ${w}\n`);
  } finally {
    await client.end().catch(() => {});
  }
}

// ------------------------------------------------------------ restore

/** Yields the statements of a file written with "-- @dbx-stmt <nonce>" separators. */
export async function* splitStatements(file, marker) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let buf = null;
  for await (const line of rl) {
    if (line === marker) {
      if (buf !== null) { const s = buf.join('\n').trim(); if (s && !isOnlyComments(s)) yield s; }
      buf = [];
    } else if (buf !== null) {
      buf.push(line);
    }
  }
  if (buf !== null) { const s = buf.join('\n').trim(); if (s && !isOnlyComments(s)) yield s; }
}
function isOnlyComments(s) { return s.split('\n').every((l) => !l.trim() || l.trim().startsWith('--')); }

/** Runs a built-in backup file in ONE transaction: any error undoes everything. */
export async function restorePostgres(cfg, file, marker, log) {
  const client = new pg.Client({ connectionString: cfg.url });
  await client.connect();
  let i = 0;
  try {
    await client.query('BEGIN');
    for await (const sql of splitStatements(file, marker)) {
      i++;
      try {
        await client.query(sql);
      } catch (e) {
        throw new Error(`Statement ${i} failed: ${e.message}. Statement: ${sql.replace(/\s+/g, ' ').slice(0, 200)}`);
      }
      if (i % 500 === 0) log(`  ${i.toLocaleString()} statements…\n`);
    }
    await client.query('COMMIT');
    log(`${i.toLocaleString()} statement(s) executed and committed.\n`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    log('Rolled back: nothing was changed.\n');
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}
