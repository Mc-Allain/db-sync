// Whole-database backup to a .sql file, and restore from one. All built in:
// no PostgreSQL or MySQL software needs to be installed.
//
//   PostgreSQL : lib/pgdump.js (reads the system catalog)
//   MySQL      : SHOW CREATE … for the schema, INSERTs for the data
//   SQLite     : sqlite_master for the schema, INSERTs for the data
//
// Every backup starts with "-- @dbx-backup {...}" describing it. PostgreSQL and
// MySQL backups put "-- @dbx-stmt <nonce>" before each statement so restore can
// split them safely (function bodies contain semicolons).
//
// Optional: if psql / mysql are installed, they're used ONLY to restore .sql
// files made by other tools (pg_dump, mysqldump).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import mysql from 'mysql2/promise';
import { createAdapter } from './drivers.js';
import { literal, ident } from './sqlgen.js';
import { backupPostgres, restorePostgres, splitStatements } from './pgdump.js';

const IS_WIN = process.platform === 'win32';

// ------------------------------------------------------------ optional client tools (foreign files only)

function onPath(name) {
  try {
    const out = execFileSync(IS_WIN ? 'where' : 'which', [name], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    return out.split(/\r?\n/).find(Boolean) || null;
  } catch { return null; }
}
function newestBinDir(parent, match) {
  try {
    return fs.readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory() && match.test(d.name))
      .map((d) => path.join(parent, d.name, 'bin'))
      .filter((p) => fs.existsSync(p))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] || null;
  } catch { return null; }
}
const toolCache = new Map();
export function findTool(name) {
  if (toolCache.has(name)) return toolCache.get(name);
  const exe = IS_WIN ? `${name}.exe` : name;
  const envDir = name === 'psql' ? process.env.DBX_PG_BIN : process.env.DBX_MYSQL_BIN;
  const candidates = [];
  if (envDir) candidates.push(path.join(envDir, exe));
  const p = onPath(name);
  if (p) candidates.push(p);
  if (IS_WIN) {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
      if (name === 'psql') {
        const d = newestBinDir(path.join(base, 'PostgreSQL'), /^\d+/);
        if (d) candidates.push(path.join(d, exe));
      } else {
        for (const vendor of ['MySQL', 'MariaDB']) {
          const d = newestBinDir(path.join(base, vendor), /./);
          if (d) candidates.push(path.join(d, exe));
        }
        const md = newestBinDir(base, /^MariaDB/i);
        if (md) candidates.push(path.join(md, exe));
      }
    }
  }
  const found = candidates.find((c) => fs.existsSync(c)) || null;
  toolCache.set(name, found);
  return found;
}
export function toolStatus() { return { psql: findTool('psql'), mysql: findTool('mysql') }; }

// ------------------------------------------------------------ helpers

const sqlitePath = (cfg) => path.resolve(cfg.url.replace(/^sqlite:(\/\/)?/i, ''));

function writer(ws) {
  return (text) => (ws.write(text) ? undefined : new Promise((r) => ws.once('drain', r)));
}
function endStream(ws) {
  return new Promise((resolve, reject) => { ws.on('error', reject); ws.end(resolve); });
}

export function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(8192);
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  const head = buf.subarray(0, n).toString('utf8');
  const m = head.match(/^-- @dbx-backup (\{.*\})/m);
  let info = null;
  if (m) { try { info = JSON.parse(m[1]); } catch { /* ignore */ } }
  const detected = info?.dialect
    || (/PostgreSQL database dump/i.test(head) ? 'postgres'
      : /(MySQL|MariaDB) dump/i.test(head) ? 'mysql'
        : /^(PRAGMA foreign_keys|BEGIN TRANSACTION;)/m.test(head) ? 'sqlite' : null);
  return { info, detected, foreignTool: info ? null : (/PostgreSQL database dump/i.test(head) ? 'pg_dump' : /(MySQL|MariaDB) dump/i.test(head) ? 'mysqldump' : null) };
}

// ------------------------------------------------------------ backup

/**
 * @param cfg   connection { name, url, dialect }
 * @param opts  { mode: 'full'|'schema'|'data', clean, schemas: string[] (Postgres only), file, log(text) }
 */
export async function backup(cfg, { mode = 'full', clean = false, schemas = [], file, log = () => {} }) {
  const ws = fs.createWriteStream(file);
  const w = writer(ws);
  const nonce = crypto.randomBytes(5).toString('hex');
  const marker = `-- @dbx-stmt ${nonce}`;
  const header = { v: 2, dialect: cfg.dialect, source: cfg.name, created: new Date().toISOString(), mode, clean: !!clean && mode !== 'data', tool: 'built-in' };
  if (cfg.dialect !== 'sqlite') header.marker = marker;
  if (schemas.length) header.schemas = schemas;
  w(`-- @dbx-backup ${JSON.stringify(header)}\n`);
  w(`-- ${cfg.dialect} backup of "${cfg.name}" (${mode}${header.clean ? ', drops existing objects first' : ''}) made by DB Sync.\n`);
  try {
    if (cfg.dialect === 'postgres') {
      await backupPostgres(cfg, {
        mode, clean, schemas, log,
        out: (sql) => w(`${marker}\n${sql}\n`),
        comment: (text) => w(`\n-- ${text}\n`),
      });
    } else if (cfg.dialect === 'mysql') {
      await backupMysql(cfg, { mode, clean, out: (sql) => w(`${marker}\n${sql}\n`), log });
    } else {
      await backupSqlite(cfg, { mode, clean, w, log });
    }
    await endStream(ws);
    return { tool: 'built-in', bytes: fs.statSync(file).size };
  } catch (err) {
    ws.destroy();
    fs.rmSync(file, { force: true });
    throw err;
  }
}

const stripDefiner = (sql) => sql.replace(/\s+DEFINER\s*=\s*(`[^`]*`|'[^']*'|\S+)@(`[^`]*`|'[^']*'|\S+)/i, '');

async function writeData(out, dialect, table, refName, meta, scan, log) {
  const cols = meta.columns.filter((c) => !c.generated);
  if (!cols.length) return 0;
  const colMap = Object.fromEntries(cols.map((c) => [c.name, c]));
  const head = `INSERT INTO ${refName} (${cols.map((c) => ident(dialect, c.name)).join(', ')}) VALUES`;
  let total = 0;
  for (let offset = 0; ; offset += 1000) {
    const rows = await scan(offset, 1000);
    for (let i = 0; i < rows.length; i += 250) {
      const tuples = rows.slice(i, i + 250).map((r) => `(${cols.map((c) => literal(dialect, r[c.name], colMap[c.name])).join(', ')})`);
      await out(`${head}\n  ${tuples.join(',\n  ')};`);
    }
    total += rows.length;
    if (rows.length < 1000) break;
  }
  log(`  ${table}: ${total.toLocaleString()} row(s)\n`);
  return total;
}

async function backupMysql(cfg, { mode, clean, out, log }) {
  log('Built-in MySQL exporter\n');
  const ad = createAdapter(cfg);
  const q = (sql, p) => ad.q(sql, p);
  const I = (s) => ident('mysql', s);
  try {
    out('SET NAMES utf8mb4;');
    out('SET FOREIGN_KEY_CHECKS = 0;');
    const tables = await q('SHOW FULL TABLES');
    const nameKey = Object.keys(tables[0] || {}).find((k) => k !== 'Table_type');
    const base = tables.filter((t) => t.Table_type === 'BASE TABLE').map((t) => t[nameKey]);
    const views = tables.filter((t) => t.Table_type === 'VIEW').map((t) => t[nameKey]);

    if (mode !== 'data') {
      if (clean) for (const v of views) out(`DROP VIEW IF EXISTS ${I(v)};`);
      for (const t of base) {
        if (clean) out(`DROP TABLE IF EXISTS ${I(t)};`);
        const [row] = await q(`SHOW CREATE TABLE ${I(t)}`);
        out(row['Create Table'] + ';');
      }
    }
    if (mode !== 'schema') {
      log('Data:\n');
      for (const t of base) {
        const meta = await ad.describe(t);
        await writeData(out, 'mysql', t, I(t), meta, (offset, limit) => ad.scan(t, { orderCols: meta.primaryKey, limit, offset }), log);
      }
    }
    if (mode !== 'data') {
      for (const v of views) {
        const [row] = await q(`SHOW CREATE VIEW ${I(v)}`);
        out(stripDefiner(row['Create View']).replace(/^CREATE\s+/i, 'CREATE OR REPLACE ') + ';');
      }
      for (const t of await q('SHOW TRIGGERS')) {
        if (clean) out(`DROP TRIGGER IF EXISTS ${I(t.Trigger)};`);
        const [row] = await q(`SHOW CREATE TRIGGER ${I(t.Trigger)}`);
        out(`DELIMITER ;;\n${stripDefiner(row['SQL Original Statement'])};;\nDELIMITER ;`);
      }
      const routines = await q('SELECT routine_name AS name, routine_type AS type FROM information_schema.routines WHERE routine_schema = DATABASE()');
      for (const r of routines) {
        if (clean) out(`DROP ${r.type} IF EXISTS ${I(r.name)};`);
        const [row] = await q(`SHOW CREATE ${r.type} ${I(r.name)}`);
        const sql = row[r.type === 'PROCEDURE' ? 'Create Procedure' : 'Create Function'];
        if (sql) out(`DELIMITER ;;\n${stripDefiner(sql)};;\nDELIMITER ;`);
      }
    }
    out('SET FOREIGN_KEY_CHECKS = 1;');
  } finally { await ad.close(); }
}

async function backupSqlite(cfg, { mode, clean, w, log }) {
  const db = new DatabaseSync(sqlitePath(cfg), { readOnly: true });
  const ad = createAdapter(cfg);
  try {
    log('Built-in SQLite exporter\n');
    const objs = db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid`).all();
    const of = (type) => objs.filter((o) => o.type === type);
    const I = (s) => ident('sqlite', s);
    await w('PRAGMA foreign_keys = OFF;\n');
    if (mode !== 'data') {
      if (clean) {
        for (const o of of('view')) await w(`DROP VIEW IF EXISTS ${I(o.name)};\n`);
        for (const o of of('table')) await w(`DROP TABLE IF EXISTS ${I(o.name)};\n`);
      }
      for (const o of of('table')) await w(`${o.sql};\n`);
    }
    if (mode !== 'schema') {
      log('Data:\n');
      for (const o of of('table')) {
        const meta = await ad.describe(o.name);
        await writeData((sql) => w(sql + '\n'), 'sqlite', o.name, I(o.name), meta, (offset, limit) => ad.scan(o.name, { orderCols: [], limit, offset }), log);
      }
    }
    if (mode !== 'data') {
      for (const t of ['index', 'trigger', 'view']) for (const o of of(t)) await w(`${o.sql};\n`);
    }
  } finally { db.close(); ad.close(); }
}

// ------------------------------------------------------------ restore

export async function restore(cfg, { file, log = () => {} }) {
  const h = readHeader(file);
  if (cfg.dialect === 'postgres') {
    if (h.info?.marker) return restorePostgres(cfg, file, h.info.marker, log);
    return restoreWithTool('psql', cfg, file, log);
  }
  if (cfg.dialect === 'mysql') {
    if (h.info?.marker) return restoreMysqlBuiltin(cfg, file, h.info.marker, log);
    if (findTool('mysql')) return restoreWithTool('mysql', cfg, file, log);
    return restoreMysqlPlain(cfg, file, log);
  }
  return restoreSqlite(cfg, file, log);
}

async function restoreMysqlBuiltin(cfg, file, marker, log) {
  const conn = await mysql.createConnection({ uri: cfg.url.replace(/^mariadb:/i, 'mysql:') });
  log("Built-in MySQL restore. MySQL can't undo table changes, so if a statement fails the restore stops partway: use the safety backup to recover.\n");
  let i = 0;
  try {
    for await (let sql of splitStatements(file, marker)) {
      sql = sql.replace(/^\s*DELIMITER\s+\S+\s*$/gim, '').trim().replace(/;;$/, ';');
      if (!sql) continue;
      i++;
      try { await conn.query(sql); } catch (e) { throw new Error(`Statement ${i} failed: ${e.message}. Statement: ${sql.replace(/\s+/g, ' ').slice(0, 200)}`); }
    }
    log(`${i.toLocaleString()} statement(s) executed.\n`);
  } finally { await conn.end(); }
}

// A plain .sql file from another tool, without the mysql client installed.
async function restoreMysqlPlain(cfg, file, log) {
  const text = fs.readFileSync(file, 'utf8');
  if (/^\s*DELIMITER\s/im.test(text)) {
    throw new Error('This file was made by another tool and uses DELIMITER (stored routines/triggers), which only the mysql client can run. Back up the source with DB Sync instead, or install the MySQL client.');
  }
  const conn = await mysql.createConnection({ uri: cfg.url.replace(/^mariadb:/i, 'mysql:'), multipleStatements: true });
  try {
    log("Running the file as-is. MySQL can't undo table changes, so a failure can leave a partial restore.\n");
    await conn.query(text);
    log('Done.\n');
  } finally { await conn.end(); }
}

// Files made by pg_dump / mysqldump: hand them to psql / mysql if installed.
async function restoreWithTool(tool, cfg, file, log) {
  const exe = findTool(tool);
  if (!exe) {
    throw new Error(tool === 'psql'
      ? 'This file was made by another tool (e.g. pg_dump), which needs psql to restore. Back up the source with DB Sync instead (no extra software needed), or install the PostgreSQL client tools.'
      : 'This file was made by another tool and needs the mysql client to restore.');
  }
  let args; let env = process.env; let cleanup = () => {};
  if (tool === 'psql') {
    const u = new URL(cfg.url);
    env = { ...process.env, PGPASSWORD: decodeURIComponent(u.password || '') };
    u.password = '';
    args = [`--dbname=${u}`, '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-q', '-f', '-'];
    log(`Using ${exe}. Runs as one transaction: any error undoes everything.\n`);
  } else {
    const u = new URL(cfg.url.replace(/^mariadb:/i, 'mysql:'));
    const opt = path.join(os.tmpdir(), `dbx-${crypto.randomBytes(6).toString('hex')}.cnf`);
    const qv = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    fs.writeFileSync(opt, `[client]\nhost=${qv(u.hostname || 'localhost')}\nport=${u.port || 3306}\nuser=${qv(decodeURIComponent(u.username))}\npassword=${qv(decodeURIComponent(u.password || ''))}\n`, { mode: 0o600 });
    cleanup = () => fs.rmSync(opt, { force: true });
    args = [`--defaults-extra-file=${opt}`, '--default-character-set=utf8mb4', decodeURIComponent(u.pathname.replace(/^\//, ''))];
    log(`Using ${exe}. MySQL can't undo table changes, so a failure can leave a partial restore.\n`);
  }
  try {
    await new Promise((resolve, reject) => {
      const proc = spawn(exe, args, { env, windowsHide: true });
      let err = '';
      proc.stderr.on('data', (d) => { err += d; log(d.toString()); });
      proc.stdout.on('data', (d) => log(d.toString()));
      fs.createReadStream(file).pipe(proc.stdin);
      proc.on('error', reject);
      proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `${tool} exited with code ${code}`))));
    });
  } finally { cleanup(); }
}

async function restoreSqlite(cfg, file, log) {
  const text = fs.readFileSync(file, 'utf8');
  const db = new DatabaseSync(sqlitePath(cfg));
  const ownTx = /^\s*BEGIN( TRANSACTION)?\s*;/im.test(text);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    if (!ownTx) db.exec('BEGIN;');
    try {
      db.exec(text);
      if (!ownTx) db.exec('COMMIT;');
    } catch (e) {
      try { db.exec('ROLLBACK;'); } catch { /* not in a transaction */ }
      log('Rolled back: nothing was changed.\n');
      throw e;
    }
    log('Restore committed.\n');
  } finally { db.close(); }
}

// ------------------------------------------------------------ row counts (for before / after)

export async function tableCounts(cfg) {
  const ad = createAdapter(cfg);
  try {
    const tables = (await ad.listTables()).filter((t) => t.type !== 'view');
    const out = {};
    for (const t of tables) {
      try { out[t.id] = (await ad.fetchRows(t.id, { limit: 1, offset: 0 })).total; } catch { out[t.id] = null; }
    }
    return out;
  } finally { await Promise.resolve(ad.close()).catch(() => {}); }
}
