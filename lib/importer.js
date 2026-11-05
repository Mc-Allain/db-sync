// Importer for SQL files produced by this tool's exporter.
//
// The file must start with "-- @dbx-file {...}" and every statement must be
// preceded by "-- @dbx {...}" (see marker() in sqlgen.js). Anything else is rejected,
// so a preview can always show exactly which rows a statement touches.

import { ident } from './sqlgen.js';

const VERBS = {
  insert: () => 'INSERT INTO',
  insert_ignore: (d) => (d === 'mysql' ? 'INSERT IGNORE INTO' : d === 'sqlite' ? 'INSERT OR IGNORE INTO' : 'INSERT INTO'),
  upsert: () => 'INSERT INTO',
  update: () => 'UPDATE',
  delete: () => 'DELETE FROM',
};

function lineAt(text, pos) { return text.slice(0, pos).split('\n').length; }

/** Split the file into { dialect, statements: [{ line, marker, sql }] }. Throws on anything unexpected. */
export function parseFile(text) {
  text = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  let dialect = null;
  let pending = null;
  const statements = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }

    if (text.startsWith('--', i)) {
      const end = text.indexOf('\n', i);
      const line = text.slice(i, end === -1 ? n : end);
      const lineNo = lineAt(text, i);
      const m = line.match(/^--\s*@dbx(-file)?\s+(.*)$/);
      if (m) {
        let json;
        try { json = JSON.parse(m[2]); } catch { throw new Error(`Line ${lineNo}: unreadable @dbx marker.`); }
        if (m[1]) {
          if (dialect) throw new Error(`Line ${lineNo}: duplicate @dbx-file header.`);
          dialect = json.dialect;
        } else {
          if (!dialect) throw new Error('This file has no "-- @dbx-file" header. Only files exported by this tool (after the importer was added) can be imported. Re-export it.');
          if (pending) throw new Error(`Line ${pending.line}: marker has no statement after it.`);
          if (!VERBS[json.a] || typeof json.t !== 'string' || !Array.isArray(json.kc)) throw new Error(`Line ${lineNo}: invalid @dbx marker.`);
          pending = { line: lineNo, marker: json };
        }
      }
      i = end === -1 ? n : end + 1;
      continue;
    }

    // a statement: read up to the first ';' that is outside quotes
    const start = i;
    let quote = null;
    for (; i < n; i++) {
      const c = text[i];
      if (quote) {
        if (quote === "'" && dialect === 'mysql' && c === '\\') { i++; continue; }
        if (c === quote) { if (text[i + 1] === quote) { i++; continue; } quote = null; }
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
      if (c === ';') break;
    }
    if (quote) throw new Error(`Line ${lineAt(text, start)}: unterminated quoted value.`);
    const sql = text.slice(start, i + 1).trim();
    i++;
    const lineNo = lineAt(text, start);

    if (/^(BEGIN|START TRANSACTION|COMMIT)\s*;?$/i.test(sql) && !pending) continue; // importer runs its own transaction
    if (!dialect) throw new Error('This file has no "-- @dbx-file" header. Only files exported by this tool (after the importer was added) can be imported. Re-export it.');
    if (!pending) throw new Error(`Line ${lineNo}: statement has no @dbx marker above it. Was it added by hand?\n${sql.slice(0, 160)}`);
    if (!sql.endsWith(';')) throw new Error(`Line ${lineNo}: statement is missing its closing semicolon.`);
    verify(dialect, pending.marker, sql, lineNo);
    statements.push({ line: lineNo, marker: pending.marker, sql });
    pending = null;
  }
  if (pending) throw new Error(`Line ${pending.line}: marker has no statement after it.`);
  if (!dialect) throw new Error('This file has no "-- @dbx-file" header. Only files exported by this tool can be imported.');
  if (!statements.length) throw new Error('The file contains no statements.');
  return { dialect, statements };
}

// The statement must really be the action on the table its marker says.
function verify(dialect, m, sql, lineNo) {
  const prefix = `${VERBS[m.a](dialect)} ${m.t} `;
  const fail = (why) => { throw new Error(`Line ${lineNo}: statement doesn't match its @dbx marker (${why}). Re-export the file instead of editing statements by hand.`); };
  if (!sql.startsWith(prefix)) fail(`expected it to start with "${prefix.trim()}"`);
  if (m.a === 'update' && !/^UPDATE \S.* SET /s.test(sql)) fail('UPDATE without SET');
  if ((m.a === 'update' || m.a === 'delete') && !/ WHERE /.test(sql)) fail('no WHERE clause');
  if (m.a === 'upsert' && !(dialect === 'mysql' ? /ON DUPLICATE KEY UPDATE/ : /ON CONFLICT \(/).test(sql)) fail('missing the upsert clause');
  if (m.a === 'insert_ignore' && dialect === 'postgres' && !/ON CONFLICT DO NOTHING;$/.test(sql)) fail('missing ON CONFLICT DO NOTHING');
  if (m.a === 'insert' && /ON (CONFLICT|DUPLICATE)/.test(sql)) fail('INSERT has a conflict clause');
}

// ------------------------------------------------------------ running

function keySelect(dialect, m) {
  const params = [];
  const ors = m.k.map((k) => '(' + m.kc.map((c) => {
    const v = k[c];
    if (v === null || v === undefined) return `${ident(dialect, c)} IS NULL`;
    params.push(v);
    if (dialect === 'postgres') return `${ident(dialect, c)}::text = $${params.length}`;
    if (dialect === 'sqlite') return `cast(${ident(dialect, c)} as text) = ?`;
    return `${ident(dialect, c)} = ?`;
  }).join(' AND ') + ')');
  return { sql: `SELECT * FROM ${m.t} WHERE ${ors.join(' OR ')}`, params };
}

function expectedCount(m) {
  return m.a === 'update' || m.a === 'delete' || m.a === 'insert' ? m.n : null; // upsert / ignore vary by design
}

/**
 * Runs every statement inside ONE transaction on `writer`.
 * Dry run (commit=false): captures before/after rows, then rolls back.
 * Execute (commit=true): commits only if every statement affects the same
 * number of rows as in the preview (`expected`), otherwise rolls back.
 */
export async function runStatements(writer, statements, { commit = false, expected = null, toJson }) {
  const d = writer.dialect;
  const results = [];
  await writer.begin();
  try {
    for (let i = 0; i < statements.length; i++) {
      const { marker: m, sql, line } = statements[i];
      const r = { i, line, action: m.a, table: m.t, keyColumns: m.kc, rows: m.n, expected: expectedCount(m), flags: [] };
      const sel = !commit && m.k ? keySelect(d, m) : null;
      if (sel) r.before = (await writer.query(sel.sql, sel.params)).rows.map(toJson);

      let execSql = sql;
      const wantReturning = !commit && !m.k && m.a !== 'update' && m.a !== 'delete' && d !== 'mysql';
      if (wantReturning) execSql = sql.replace(/;\s*$/, ' RETURNING *;');
      let res;
      try {
        res = await writer.query(execSql);
      } catch (err) {
        r.error = err.message;
        results.push(r);
        await writer.rollback();
        return { ok: false, committed: false, results, error: `Statement ${i + 1} (line ${line}) failed: ${err.message}` };
      }
      r.affected = res.count;

      if (!commit) {
        if (sel) r.after = (await writer.query(sel.sql, sel.params)).rows.map(toJson);
        else if (wantReturning) r.after = res.rows.map(toJson);
        else if (d === 'mysql' && res.insertId && m.kc.length === 1 && res.count > 0) {
          r.after = (await writer.query(`SELECT * FROM ${m.t} WHERE ${ident(d, m.kc[0])} >= ? ORDER BY ${ident(d, m.kc[0])} LIMIT ${m.n}`, [res.insertId])).rows.map(toJson);
        }
        if (!sel && m.a !== 'update' && m.a !== 'delete') r.flags.push('The id is generated by the target, so existing rows can\'t be shown; "after" shows the inserted rows.');
      }

      if (r.expected !== null && r.affected !== r.expected) {
        r.flags.push(`Expected ${r.expected} row(s), but ${r.affected} would be affected.`);
        r.mismatch = true;
      }
      if (m.a === 'insert_ignore' && r.affected < m.n) r.flags.push(`${m.n - r.affected} row(s) already exist and will be skipped.`);
      if (expected && expected[i] !== undefined && expected[i] !== r.affected) {
        await writer.rollback();
        results.push(r);
        return { ok: false, committed: false, results, error: `Nothing was changed. Statement ${i + 1} (line ${line}) affected ${r.affected} row(s), but the preview showed ${expected[i]}. The target changed since the preview; run the dry run again.` };
      }
      results.push(r);
    }
    if (commit) { await writer.commit(); return { ok: true, committed: true, results }; }
    await writer.rollback();
    return { ok: true, committed: false, results };
  } catch (err) {
    await writer.rollback();
    throw err;
  }
}
