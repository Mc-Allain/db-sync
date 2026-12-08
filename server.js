// DB Sync: local web app to browse rows and export them as SQL.
// Listens on 127.0.0.1 only. Run: npm start  ->  http://localhost:4747

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { createAdapter, detectDialect, openWriter } from './lib/drivers.js';
import { generate, beginStmt, ACTIONS } from './lib/sqlgen.js';
import { parseFile, runStatements } from './lib/importer.js';
import { compareTable } from './lib/compare.js';
import { backup, restore, readHeader, tableCounts, toolStatus } from './lib/backup.js';
import { pipeline } from 'node:stream/promises';
import { buildExport, readExport, stripPassword } from './lib/connfile.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4747;
const CONN_FILE = process.env.DBX_CONN_FILE ? path.resolve(process.env.DBX_CONN_FILE) : path.join(ROOT, 'data', 'connections.json');

// Every API call must carry this token (it's embedded in the page we serve).
// Other websites open in your browser can't read it, so they can't call this
// API — important now that it can write to databases and run commands.
const TOKEN = crypto.randomBytes(24).toString('hex');
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

// ------------------------------------------------------------ connections store
function loadConns() {
  try { return JSON.parse(fs.readFileSync(CONN_FILE, 'utf8')); } catch { return []; }
}
function saveConns(list) {
  fs.mkdirSync(path.dirname(CONN_FILE), { recursive: true });
  fs.writeFileSync(CONN_FILE, JSON.stringify(list, null, 2));
}
function maskUrl(url) {
  return url.replace(/(\/\/[^:/@]+:)([^@]*)@/, '$1••••@');
}

const adapters = new Map();     // connId -> adapter
const schemaCache = new Map();  // connId|table -> description
const fkCache = new Map();      // connId -> [foreign keys]

async function foreignKeys(connId) {
  if (!fkCache.has(connId)) fkCache.set(connId, await getAdapter(connId).foreignKeys().catch(() => []));
  return fkCache.get(connId);
}

function getAdapter(id) {
  if (adapters.has(id)) return adapters.get(id);
  const cfg = loadConns().find((c) => c.id === id);
  if (!cfg) throw httpError(404, 'Connection not found');
  const a = createAdapter(cfg);
  adapters.set(id, a);
  return a;
}
async function describe(connId, table, fresh = false) {
  const key = connId + '|' + table;
  if (!fresh && schemaCache.has(key)) return schemaCache.get(key);
  const d = await getAdapter(connId).describe(table);
  if (!d.columns.length) throw httpError(404, `Table not found: ${table}`);
  schemaCache.set(key, d);
  return d;
}
function dropConn(id) {
  const a = adapters.get(id);
  adapters.delete(id);
  fkCache.delete(id);
  for (const k of schemaCache.keys()) if (k.startsWith(id + '|')) schemaCache.delete(k);
  if (a) Promise.resolve(a.close()).catch(() => {});
}

// ------------------------------------------------------------ write access
const jobs = new Map(); // running migrate commands: id -> child process

// ------------------------------------------------------------ backups folder
const BACKUP_DIR = process.env.DBX_BACKUP_DIR ? path.resolve(process.env.DBX_BACKUP_DIR) : path.join(ROOT, 'backups');

function backupPath(name) {
  if (!/^[\w.-]+\.sql$/.test(name || '')) throw httpError(400, 'Invalid backup name');
  const full = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(full)) throw httpError(404, 'Backup not found');
  return full;
}
function backupName(connName, mode) {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  return `${connName.replace(/[^\w.-]+/g, '_')}_${stamp}${mode === 'full' ? '' : '_' + mode}.sql`;
}

// Streams a long job's log as plain text; the last line is "@@RESULT {json}" or "@@ERROR message".
async function streamJob(res, fn) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  const log = (t) => res.write(t);
  try {
    const result = await fn(log);
    res.end(`\n@@RESULT ${JSON.stringify(result)}\n`);
  } catch (err) {
    res.end(`\n@@ERROR ${String(err.message || err).replace(/\n/g, ' ')}\n`);
  }
}

function writableConn(id) {
  const cfg = loadConns().find((c) => c.id === id);
  if (!cfg) throw httpError(404, 'Connection not found');
  if (!cfg.allowWrites) throw httpError(403, `"${cfg.name}" is read-only. Edit the connection and turn on "Allow writes" first.`);
  return cfg;
}
function requireConfirm(cfg, typed) {
  if ((typed || '').trim() !== cfg.name) throw httpError(400, `Type the connection name "${cfg.name}" exactly to confirm.`);
}
// Migration tools expect a normal URL (no "sqlite:" prefix, "mysql://" not "mariadb://").
function dbUrlForTools(cfg) {
  if (cfg.dialect === 'sqlite') return path.resolve(cfg.url.replace(/^sqlite:(\/\/)?/i, ''));
  return cfg.url;
}

// ------------------------------------------------------------ JSON-safe values
function toJsonValue(v) {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return { $bin: Buffer.from(v).toString('hex'), $len: v.length };
  return v;
}
function toJsonRow(r) {
  const o = {};
  for (const k of Object.keys(r)) o[k] = toJsonValue(r[k]);
  return o;
}
function keyString(row, cols) {
  return JSON.stringify(cols.map((c) => { const v = toJsonValue(row[c]); return v === null || v === undefined ? null : String(v); }));
}

// ------------------------------------------------------------ http helpers
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
async function readBody(req) {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(ROOT, 'public', path.normalize(rel));
  if (!file.startsWith(path.join(ROOT, 'public'))) return send(res, 403, 'Forbidden', 'text/plain');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found', 'text/plain');
    if (rel === 'index.html') buf = buf.toString().replace('</head>', `  <meta name="dbx-token" content="${TOKEN}">\n</head>`);
    send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream');
  });
}

// ------------------------------------------------------------ routes
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const q = url.searchParams;
  const m = p.match(/^\/api\/c\/([^/]+)\/(\w+)$/);

  if (!ALLOWED_HOSTS.has(req.headers.host || '')) throw httpError(403, 'Forbidden host');
  if (p.startsWith('/api/') && req.headers['x-dbx-token'] !== TOKEN) {
    throw httpError(403, 'Missing or stale page token. Reload the page.');
  }

  if (p === '/api/connections' && req.method === 'GET') {
    return send(res, 200, loadConns().map((c) => ({ id: c.id, name: c.name, dialect: c.dialect, url: maskUrl(c.url), allowWrites: !!c.allowWrites })));
  }

  if (p === '/api/connections' && req.method === 'POST') {
    const body = await readBody(req);
    const { name, id } = body;
    const allowWrites = !!body.allowWrites;
    const list0 = loadConns();
    const prev = id && list0.find((c) => c.id === id);
    const dbUrl = body.url || prev?.url; // editing: empty URL keeps the saved one
    if (!dbUrl) throw httpError(400, 'Connection URL is required');
    if (list0.some((c) => c.id !== id && c.name === (name || '').trim()) && name) {
      throw httpError(400, 'Another connection already has this name. Names must be unique (you type them to confirm imports).');
    }
    const dialect = detectDialect(dbUrl);
    if (!dialect) throw httpError(400, 'Unrecognised URL. Use postgres://…, mysql://… or sqlite:C:/path/to/file.db');
    // test it before saving
    const a = createAdapter({ url: dbUrl, dialect });
    try { await a.listTables(); } finally { await Promise.resolve(a.close()).catch(() => {}); }
    const list = loadConns();
    const existing = id && list.find((c) => c.id === id);
    if (existing) {
      Object.assign(existing, { name: name || existing.name, url: dbUrl, dialect, allowWrites });
      dropConn(id);
    } else {
      list.push({ id: crypto.randomUUID().slice(0, 8), name: name || maskUrl(dbUrl), url: dbUrl, dialect, allowWrites });
    }
    saveConns(list);
    return send(res, 200, { ok: true });
  }

  const del = p.match(/^\/api\/connections\/([^/]+)$/);
  if (del && req.method === 'DELETE') {
    saveConns(loadConns().filter((c) => c.id !== del[1]));
    dropConn(del[1]);
    return send(res, 200, { ok: true });
  }

  // ---------------------------------------------------------- export / import connections
  if (p === '/api/connections/export' && req.method === 'POST') {
    const { ids = [], password = '', omitPasswords = false } = await readBody(req);
    const all = loadConns();
    const picked = all.filter((c) => ids.includes(c.id));
    if (!picked.length) throw httpError(400, 'Tick at least one connection to export');
    if (password && String(password).length < 8) throw httpError(400, 'Use a file password of at least 8 characters.');
    return send(res, 200, buildExport(picked, { password, omitPasswords: !!omitPasswords }));
  }

  if (p === '/api/connections/import/read' && req.method === 'POST') {
    const { content = '', password = '' } = await readBody(req);
    const file = readExport(String(content), password);
    const existing = loadConns();
    return send(res, 200, {
      exported: file.exported,
      encrypted: file.encrypted,
      connections: file.connections.map((c, index) => {
        const same = existing.find((e) => e.name === c.name);
        return {
          index, name: c.name, dialect: c.dialect || detectDialect(c.url), url: maskUrl(c.url),
          allowWrites: !!c.allowWrites, passwordOmitted: !!c.passwordOmitted,
          conflict: same ? { id: same.id, sameUrl: same.url === c.url } : null,
        };
      }),
    });
  }

  if (p === '/api/connections/import/apply' && req.method === 'POST') {
    const { content = '', password = '', items = [], keepWrites = false } = await readBody(req);
    const file = readExport(String(content), password);
    const list = loadConns();
    const names = new Set(list.map((c) => c.name));
    const freeName = (base) => { let n = `${base} (2)`; for (let i = 3; names.has(n); i++) n = `${base} (${i})`; return n; };
    const done = { added: [], replaced: [], skipped: [] };
    for (const it of items) {
      const c = file.connections[it.index];
      if (!c) continue;
      const dialect = c.dialect || detectDialect(c.url);
      if (!dialect) { done.skipped.push(c.name); continue; }
      const entry = { name: c.name, url: c.url, dialect, allowWrites: keepWrites ? !!c.allowWrites : false };
      const same = list.find((e) => e.name === c.name);
      if (same && it.action === 'replace') {
        // exported without its password, but it's the same database: keep the password saved here
        if (c.passwordOmitted && stripPassword(same.url).url === c.url) entry.url = same.url;
        Object.assign(same, entry);
        dropConn(same.id);
        done.replaced.push(c.name);
      } else if (same && it.action !== 'copy') {
        done.skipped.push(c.name);
      } else {
        if (same) entry.name = freeName(c.name);
        names.add(entry.name);
        list.push({ id: crypto.randomUUID().slice(0, 8), ...entry });
        done.added.push(entry.name);
      }
    }
    saveConns(list);
    return send(res, 200, done);
  }

  if (m && m[2] === 'tables') {
    const connId = m[1];
    if (q.get('refresh')) dropConn(connId);
    return send(res, 200, await getAdapter(connId).listTables());
  }

  // Rows related to one row through foreign keys, in both directions.
  if (m && m[2] === 'related' && req.method === 'POST') {
    const connId = m[1];
    const { table, row = {} } = await readBody(req);
    const ad = getAdapter(connId);
    const fks = await foreignKeys(connId);
    const val = (v) => (v === null || v === undefined ? null : typeof v === 'object' ? (v.$bin !== undefined ? null : JSON.stringify(v)) : String(v));
    const label = async (id) => { const d = await describe(connId, id).catch(() => null); return { id, name: d ? (d.schema && d.schema !== 'public' ? `${d.schema}.${d.name}` : d.name) : id, primaryKey: d?.primaryKey || [] }; };
    const groups = [];
    const look = async (direction, fk, tableId, cols, values, limit) => {
      const t = await label(tableId);
      const g = { direction, fk: fk.name, table: t.id, tableName: t.name, primaryKey: t.primaryKey, columns: cols, values, fkColumns: fk.columns, refColumns: fk.refColumns, fkTable: fk.table, refTable: fk.refTable };
      if (values.some((v) => v === null)) { g.nullKey = true; g.rows = []; g.total = 0; groups.push(g); return; }
      try {
        const r = await ad.findEq(tableId, Object.fromEntries(cols.map((c, i) => [c, values[i]])), limit);
        g.rows = r.rows.map(toJsonRow);
        g.total = r.total;
      } catch (e) { g.error = e.message; g.rows = []; g.total = 0; }
      groups.push(g);
    };
    // this row -> rows it points to (its foreign key values match their keys)
    for (const fk of fks.filter((x) => x.table === table)) {
      await look('parent', fk, fk.refTable, fk.refColumns, fk.columns.map((c) => val(row[c])), 20);
    }
    // rows that point to this row (their foreign key values match this row's keys)
    for (const fk of fks.filter((x) => x.refTable === table)) {
      await look('child', fk, fk.table, fk.columns, fk.refColumns.map((c) => val(row[c])), 50);
    }
    const self = await label(table);
    return send(res, 200, { table, tableName: self.name, primaryKey: self.primaryKey, groups, foreignKeyCount: fks.length });
  }

  if (m && m[2] === 'describe') {
    return send(res, 200, await describe(m[1], q.get('t'), !!q.get('refresh')));
  }

  if (m && m[2] === 'rows') {
    const [connId, table] = [m[1], q.get('t')];
    const meta = await describe(connId, table);
    const size = Math.min(Math.max(Number(q.get('size')) || 50, 1), 1000);
    const page = Math.max(Number(q.get('page')) || 1, 1);
    const order = q.get('order');
    if (order && !meta.columns.some((c) => c.name === order)) throw httpError(400, 'Unknown sort column');
    const ids = (q.get('ids') || '').split(/[\s,]+/).filter(Boolean);
    if (ids.length && meta.primaryKey.length !== 1) throw httpError(400, 'Quick find needs a table with a single-column primary key. Use the WHERE filter instead.');
    const { rows, total } = await getAdapter(connId).fetchRows(table, {
      limit: size,
      offset: (page - 1) * size,
      where: (q.get('where') || '').trim() || null,
      orderBy: order || meta.primaryKey[0] || null,
      dir: q.get('dir'),
      keyFilter: ids.length ? { column: meta.primaryKey[0], values: ids } : null,
    });
    return send(res, 200, { rows: rows.map(toJsonRow), total, page, size });
  }

  if (p === '/api/generate' && req.method === 'POST') {
    const { ops = [], options = {} } = await readBody(req);
    if (!ops.length) throw httpError(400, 'The export queue is empty');
    const parts = [];
    const warnings = [];
    let dialect = null;
    let count = 0;
    for (const op of ops) {
      const a = getAdapter(op.connId);
      dialect ||= a.dialect;
      const meta = await describe(op.connId, op.table);
      const rows = await a.fetchByKeys(op.table, op.keys || []);
      // keep the order the rows were picked in
      const kc = meta.primaryKey.length ? meta.primaryKey : Object.keys(op.keys?.[0] || {});
      const order = new Map((op.keys || []).map((k, i) => [keyString(k, kc), i]));
      rows.sort((x, y) => (order.get(keyString(x, kc)) ?? 1e9) - (order.get(keyString(y, kc)) ?? 1e9));
      if (rows.length < (op.keys || []).length) {
        warnings.push(`${meta.name}: ${op.keys.length - rows.length} of the picked row(s) no longer exist in the source and were skipped.`);
      }
      if (!rows.length) continue;
      const g = generate(a.dialect, meta, rows, op, options);
      warnings.push(...g.warnings);
      count += rows.length;
      parts.push((options.comments !== false ? `-- ${ACTIONS[op.action]} ${meta.name} (${rows.length} row${rows.length > 1 ? 's' : ''})\n` : '') + g.sql);
    }
    let sql = parts.join('\n\n');
    if (options.transaction && sql) sql = `${beginStmt(dialect)}\n\n${sql}\n\nCOMMIT;`;
    if (options.comments !== false && sql) {
      sql = `-- Generated by DB Sync on ${new Date().toISOString()}\n-- Dialect: ${dialect} · ${count} row(s)\n` + sql;
    }
    // Machine-readable header: the importer refuses files without it.
    if (sql) sql = `-- @dbx-file ${JSON.stringify({ v: 1, dialect })}\n` + sql;
    return send(res, 200, { sql: sql + '\n', warnings, dialect, count });
  }

  // ---------------------------------------------------------- compare (read-only)
  if (p === '/api/compare' && req.method === 'POST') {
    const { a, b, table, where, exclude } = await readBody(req);
    if (!a || !b || a === b) throw httpError(400, 'Choose two different connections');
    const conns = loadConns();
    const [ca, cb] = [conns.find((c) => c.id === a), conns.find((c) => c.id === b)];
    if (!ca || !cb) throw httpError(404, 'Connection not found');
    const tryDescribe = (id) => describe(id, table).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    const [metaA, metaB] = await Promise.all([tryDescribe(a), tryDescribe(b)]);
    if (!metaA || !metaB) {
      return send(res, 200, { table, missingIn: !metaA && !metaB ? 'both' : !metaA ? 'A' : 'B' });
    }
    const r = await compareTable({
      adA: getAdapter(a), adB: getAdapter(b), metaA, metaB, table,
      where: (where || '').trim() || null, exclude: Array.isArray(exclude) ? exclude : [], toJson: toJsonRow, labels: [ca.name, cb.name],
    });
    return send(res, 200, { table, name: metaA.name, crossDialect: ca.dialect !== cb.dialect, ...r });
  }

  // ---------------------------------------------------------- import
  if ((p === '/api/import/preview' || p === '/api/import/execute') && req.method === 'POST') {
    const body = await readBody(req);
    const cfg = writableConn(body.connId);
    const execute = p.endsWith('execute');
    if (execute) requireConfirm(cfg, body.confirm);
    const { dialect, statements } = parseFile(String(body.sql || ''));
    if (dialect !== cfg.dialect) {
      throw httpError(400, `This file was exported from a ${dialect} database, but "${cfg.name}" is ${cfg.dialect}.`);
    }
    if (execute && (!Array.isArray(body.expected) || body.expected.length !== statements.length)) {
      throw httpError(400, 'Run the dry run first (the file changed since the preview).');
    }
    const writer = await openWriter(cfg);
    try {
      const r = await runStatements(writer, statements, { commit: execute, expected: execute ? body.expected : null, toJson: toJsonRow });
      return send(res, 200, { dialect, target: cfg.name, ...r });
    } finally {
      await writer.close();
    }
  }

  // ---------------------------------------------------------- backup & restore
  if (p === '/api/backup/tools') return send(res, 200, { ...toolStatus(), folder: BACKUP_DIR });

  if (p === '/api/backup/list') {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.sql')).map((name) => {
      const full = path.join(BACKUP_DIR, name);
      const st = fs.statSync(full);
      const h = readHeader(full);
      return { name, size: st.size, modified: st.mtime.toISOString(), info: h.info, dialect: h.detected };
    }).sort((a, b) => b.modified.localeCompare(a.modified));
    return send(res, 200, files);
  }

  if (p === '/api/backup/download') {
    const full = backupPath(q.get('name'));
    res.writeHead(200, {
      'content-type': 'application/sql; charset=utf-8',
      'content-disposition': `attachment; filename="${path.basename(full)}"`,
      'content-length': fs.statSync(full).size,
    });
    fs.createReadStream(full).pipe(res);
    return;
  }

  if (p === '/api/backup/delete' && req.method === 'POST') {
    const { name } = await readBody(req);
    fs.rmSync(backupPath(name));
    return send(res, 200, { ok: true });
  }

  if (p === '/api/backup/upload' && req.method === 'POST') {
    const base = String(q.get('name') || 'upload.sql').replace(/[^\w.-]+/g, '_').replace(/\.sql$/i, '');
    let name = `uploaded_${base}.sql`;
    for (let i = 2; fs.existsSync(path.join(BACKUP_DIR, name)); i++) name = `uploaded_${base}_${i}.sql`;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    await pipeline(req, fs.createWriteStream(path.join(BACKUP_DIR, name)));
    return send(res, 200, { name });
  }

  if (p === '/api/backup/run' && req.method === 'POST') {
    const { connId, mode = 'full', clean = false, schemas = '' } = await readBody(req);
    const schemaList = String(schemas).split(',').map((x) => x.trim()).filter(Boolean);
    const cfg = loadConns().find((c) => c.id === connId);
    if (!cfg) throw httpError(404, 'Connection not found');
    if (!['full', 'schema', 'data'].includes(mode)) throw httpError(400, 'Invalid mode');
    return streamJob(res, async (log) => {
      const name = backupName(cfg.name, mode);
      log(`Backing up ${cfg.name} (${cfg.dialect}, ${mode}) to ${name}\n`);
      const r = await backup(cfg, { mode, clean, schemas: cfg.dialect === 'postgres' ? schemaList : [], file: path.join(BACKUP_DIR, name), log });
      log(`Done: ${(r.bytes / 1024 / 1024).toFixed(2)} MB written with ${r.tool}.\n`);
      return { name, ...r };
    });
  }

  if (p === '/api/restore/preview' && req.method === 'POST') {
    const { connId, name } = await readBody(req);
    const cfg = writableConn(connId);
    const h = readHeader(backupPath(name));
    const warnings = [];
    if (h.detected && h.detected !== cfg.dialect) throw httpError(400, `This backup is from a ${h.detected} database, but "${cfg.name}" is ${cfg.dialect}.`);
    if (!h.detected) warnings.push("Couldn't tell which database type this file is for. Make sure it matches the target.");
    if (h.info && h.info.mode !== 'data' && !h.info.clean) warnings.push('This backup has no DROP statements. If the tables already exist in the target, the restore will fail on them (Postgres and SQLite then change nothing). Restore into an empty database, or make a backup with "Drop existing objects first".');
    if (h.info?.clean) warnings.push('This backup DROPS and recreates every object it contains. Existing data in those tables will be replaced.');
    if (h.info?.mode === 'data') warnings.push('Data-only backup: rows are added to the existing tables. Rows with keys that already exist will make it fail.');
    if (h.foreignTool && !toolStatus()[h.foreignTool === 'pg_dump' ? 'psql' : 'mysql']) warnings.push(`This file was made by ${h.foreignTool}, not DB Sync. Restoring it needs ${h.foreignTool === 'pg_dump' ? 'psql' : 'the mysql client'}, which isn't installed${h.foreignTool === 'mysqldump' ? ' (files without stored routines can still be run directly)' : ''}.`);
    if (cfg.dialect === 'mysql') warnings.push("MySQL can't roll back table changes. If the restore fails halfway, use the safety backup to recover.");
    return send(res, 200, { info: h.info, dialect: h.detected, target: cfg.name, counts: await tableCounts(cfg), warnings });
  }

  if (p === '/api/restore/run' && req.method === 'POST') {
    const { connId, name, confirm, safetyBackup = true } = await readBody(req);
    const cfg = writableConn(connId);
    requireConfirm(cfg, confirm);
    const file = backupPath(name);
    const h = readHeader(file);
    if (h.detected && h.detected !== cfg.dialect) throw httpError(400, `This backup is from a ${h.detected} database, but "${cfg.name}" is ${cfg.dialect}.`);
    return streamJob(res, async (log) => {
      const before = await tableCounts(cfg);
      let safety = null;
      if (safetyBackup) {
        safety = backupName(cfg.name, 'pre-restore');
        log(`Safety backup of ${cfg.name} first: ${safety}\n`);
        await backup(cfg, { mode: 'full', clean: true, file: path.join(BACKUP_DIR, safety), log });
      }
      log(`\nRestoring ${name} into ${cfg.name}…\n`);
      await restore(cfg, { file, log });
      log('Restore finished.\n');
      return { before, after: await tableCounts(cfg), safety };
    });
  }

  // ---------------------------------------------------------- folder browser (for migrations)
  if (p === '/api/fs') {
    let dir = q.get('path') || '';
    if (!dir) {
      if (process.platform === 'win32') {
        const drives = [];
        for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') if (fs.existsSync(`${l}:\\`)) drives.push(`${l}:\\`);
        return send(res, 200, { path: '', parent: null, dirs: drives.map((d) => ({ name: d, path: d })), home: os.homedir() });
      }
      dir = '/';
    }
    dir = path.resolve(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw httpError(400, `Can't open folder: ${e.message}`); }
    const parent = path.dirname(dir) === dir ? '' : path.dirname(dir);
    const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    return send(res, 200, {
      path: dir,
      parent,
      home: os.homedir(),
      isProject: files.has('package.json'),
      hints: ['package.json', 'drizzle.config.ts', 'drizzle.config.js', 'knexfile.js', 'knexfile.ts', 'schema.prisma', 'manage.py', 'artisan', 'alembic.ini']
        .filter((f) => files.has(f)),
      dirs: entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }

  // ---------------------------------------------------------- migrate runner
  if (p === '/api/migrate/start' && req.method === 'POST') {
    const { connId, cwd, command, envVar = 'DATABASE_URL', confirm } = await readBody(req);
    const cfg = writableConn(connId);
    requireConfirm(cfg, confirm);
    if (!command || !String(command).trim()) throw httpError(400, 'Enter the migrate command');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) throw httpError(400, 'Invalid environment variable name');
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw httpError(400, 'Pick an existing folder');

    const id = crypto.randomUUID().slice(0, 8);
    const proc = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, [envVar]: dbUrlForTools(cfg), FORCE_COLOR: '0' },
      windowsHide: true,
    });
    jobs.set(id, proc);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-job-id': id });
    res.write(`$ ${command}\n  folder: ${cwd}\n  ${envVar} = ${maskUrl(dbUrlForTools(cfg))}  (${cfg.name})\n\n`);
    const out = (chunk) => res.write(chunk);
    proc.stdout.on('data', out);
    proc.stderr.on('data', out);
    proc.on('error', (e) => res.write(`\n[failed to start: ${e.message}]\n`));
    proc.on('close', (code, signal) => {
      jobs.delete(id);
      res.end(`\n[${signal ? `stopped (${signal})` : `exit code ${code}`}]\n`);
    });
    return;
  }

  if (p === '/api/migrate/stop' && req.method === 'POST') {
    const { id } = await readBody(req);
    const proc = jobs.get(id);
    if (!proc) return send(res, 200, { ok: false });
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], () => {});
    else proc.kill('SIGTERM');
    return send(res, 200, { ok: true });
  }

  if (p.startsWith('/api/')) throw httpError(404, 'Unknown endpoint');
  return serveStatic(res, p);
}

http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    send(res, err.status || 500, { error: err.message || String(err), code: err.code });
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`DB Sync running at http://localhost:${PORT}`);
});
