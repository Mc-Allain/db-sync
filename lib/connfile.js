// Connection export / import files.
//
// File format (JSON):
//   { "dbSync": "connections", "v": 1, "exported": "<iso>", "count": n,
//     "connections": [ { name, url, dialect, allowWrites, passwordOmitted? } ] }
// or, when protected with a password, "connections" is replaced by
//   "encrypted": { kdf: "scrypt", salt, iv, tag, data }   (AES-256-GCM, base64)

import crypto from 'node:crypto';

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function key(password, salt) {
  return crypto.scryptSync(String(password), salt, 32, SCRYPT);
}

export function stripPassword(url) {
  try {
    const u = new URL(url);
    if (!u.password) return { url, removed: false };
    u.password = '';
    return { url: u.toString(), removed: true };
  } catch {
    return { url, removed: false }; // sqlite: paths have no password
  }
}

export function buildExport(conns, { password, omitPasswords }) {
  const list = conns.map((c) => {
    const item = { name: c.name, url: c.url, dialect: c.dialect, allowWrites: !!c.allowWrites };
    if (omitPasswords) {
      const s = stripPassword(c.url);
      item.url = s.url;
      if (s.removed) item.passwordOmitted = true;
    }
    return item;
  });
  const file = { dbSync: 'connections', v: 1, exported: new Date().toISOString(), count: list.length };
  if (password) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key(password, salt), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(list), 'utf8'), cipher.final()]);
    file.encrypted = {
      kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, cipher: 'aes-256-gcm',
      salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
    };
  } else {
    file.connections = list;
  }
  return file;
}

/** Parses an export file. Throws { code: 'password_required' | 'wrong_password' | 'invalid' }. */
export function readExport(text, password) {
  const fail = (code, message) => { const e = new Error(message); e.code = code; e.status = 400; throw e; };
  let file;
  try { file = JSON.parse(text); } catch { fail('invalid', 'This is not a DB Sync connections file (not valid JSON).'); }
  if (file?.dbSync !== 'connections') fail('invalid', 'This is not a DB Sync connections file.');
  let list = file.connections;
  if (file.encrypted) {
    if (!password) fail('password_required', 'This file is protected. Enter its password.');
    const e = file.encrypted;
    try {
      const k = crypto.scryptSync(String(password), Buffer.from(e.salt, 'base64'), 32, { N: e.N, r: e.r, p: e.p, maxmem: SCRYPT.maxmem });
      const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(e.iv, 'base64'));
      d.setAuthTag(Buffer.from(e.tag, 'base64'));
      list = JSON.parse(Buffer.concat([d.update(Buffer.from(e.data, 'base64')), d.final()]).toString('utf8'));
    } catch {
      fail('wrong_password', 'Wrong password (or the file was changed).');
    }
  }
  if (!Array.isArray(list)) fail('invalid', 'The file has no connections.');
  const ok = list.filter((c) => c && typeof c.name === 'string' && typeof c.url === 'string');
  if (!ok.length) fail('invalid', 'The file has no usable connections.');
  return { exported: file.exported, encrypted: !!file.encrypted, connections: ok };
}
