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
  for (const k of schemaCache.keys()) if (k.startsWith(id + '|')) schemaCache.delete(k);
  if (a) Promise.resolve(a.close()).catch(() => {});
}

// ------------------------------------------------------------ write access
const jobs = new Map(); // running migrate commands: id -> child process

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

  if (m && m[2] === 'tables') {
    const connId = m[1];
    if (q.get('refresh')) dropConn(connId);
    return send(res, 200, await getAdapter(connId).listTables());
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
    send(res, err.status || 500, { error: err.message || String(err) });
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`DB Sync running at http://localhost:${PORT}`);
});
