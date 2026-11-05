// Turns rows + an action into SQL text for a given dialect.

export const ACTIONS = {
  insert: 'INSERT',
  insert_ignore: 'INSERT (skip if exists)',
  upsert: 'UPSERT (insert or update)',
  update: 'UPDATE',
  delete: 'DELETE',
};

const NUM_RE = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

export function ident(dialect, s) {
  return dialect === 'mysql'
    ? '`' + String(s).replace(/`/g, '``') + '`'
    : '"' + String(s).replace(/"/g, '""') + '"';
}

function quote(dialect, s) {
  let v = String(s).replace(/'/g, "''");
  if (dialect === 'mysql') v = v.replace(/\\/g, '\\\\').replace(/\0/g, '\\0');
  return `'${v}'`;
}

function hex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

export function literal(dialect, v, col) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : quote(dialect, String(v));
  if (typeof v === 'boolean') return dialect === 'postgres' ? (v ? 'TRUE' : 'FALSE') : (v ? '1' : '0');
  if (v instanceof Uint8Array) {
    return dialect === 'postgres' ? `'\\x${hex(v)}'::bytea` : `X'${hex(v)}'`;
  }
  if (typeof v === 'object') return quote(dialect, JSON.stringify(v));
  const s = String(v);
  if (col?.category === 'number' && NUM_RE.test(s)) return s;
  if (col?.category === 'bool' && dialect === 'postgres') {
    if (s === 't' || s === 'true') return 'TRUE';
    if (s === 'f' || s === 'false') return 'FALSE';
  }
  return quote(dialect, s);
}

function tableName(dialect, meta, override) {
  if (override && override.trim()) return override.trim();
  if (dialect === 'postgres' && meta.schema && meta.schema !== 'public') {
    return `${ident(dialect, meta.schema)}.${ident(dialect, meta.name)}`;
  }
  return ident(dialect, meta.name);
}

// Columns that identify a row: the primary key, or (no PK) every plain column.
export function keyColumns(meta) {
  return meta.primaryKey.length
    ? meta.primaryKey
    : meta.columns.filter((c) => c.category !== 'binary' && c.category !== 'json' && !c.generated).map((c) => c.name);
}

// Key value as text, the form the importer compares against.
function keyText(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  return String(v);
}

// "-- @dbx {...}" line placed above every statement. The importer relies on it
// to know which table/rows a statement touches, so it can show before/after.
//   t  = table reference exactly as written in the statement
//   a  = action, kc = key columns, k = key values per row (null if the key
//        isn't part of the statement, e.g. INSERT without the auto id), n = row count
export function marker(tbl, action, kc, rows, keysKnown) {
  const k = keysKnown ? rows.map((r) => Object.fromEntries(kc.map((c) => [c, keyText(r[c])]))) : null;
  return `-- @dbx ${JSON.stringify({ t: tbl, a: action, kc, k, n: rows.length })}`;
}

function whereFor(dialect, meta, row, colMap) {
  const keyCols = keyColumns(meta);
  return keyCols.map((c) => {
    const v = row[c];
    return v === null || v === undefined
      ? `${ident(dialect, c)} IS NULL`
      : `${ident(dialect, c)} = ${literal(dialect, v, colMap[c])}`;
  }).join(' AND ');
}

/**
 * @param dialect  'postgres' | 'mysql' | 'sqlite'
 * @param meta     table description from adapter.describe()
 * @param rows     raw rows from adapter.fetchByKeys()
 * @param op       { action, columns?: string[], targetName?: string }
 * @param opts     { multiRowInsert?: boolean }
 * @returns { sql: string, warnings: string[] }
 */
export function generate(dialect, meta, rows, op, opts = {}) {
  const warnings = [];
  const colMap = Object.fromEntries(meta.columns.map((c) => [c.name, c]));
  const pk = meta.primaryKey;
  const kc = keyColumns(meta);
  const tbl = tableName(dialect, meta, op.targetName);
  const I = (c) => ident(dialect, c);
  const L = (row, c) => literal(dialect, row[c], colMap[c]);

  const writable = meta.columns.filter((c) => !c.generated).map((c) => c.name);
  let cols = (op.columns && op.columns.length ? op.columns : writable).filter((c) => colMap[c] && !colMap[c].generated);
  const out = [];

  if (!pk.length && op.action !== 'insert') {
    if (op.action === 'upsert' || op.action === 'insert_ignore') {
      throw new Error(`Table ${meta.name} has no primary key, so ${ACTIONS[op.action]} cannot detect conflicts. Use INSERT instead.`);
    }
    warnings.push(`${meta.name} has no primary key: WHERE clauses match on every column and may hit more than one row.`);
  }

  switch (op.action) {
    case 'insert':
    case 'insert_ignore':
    case 'upsert': {
      if (!cols.length) throw new Error(`No columns selected for ${meta.name}.`);
      const verb =
        op.action === 'insert_ignore' && dialect === 'mysql' ? 'INSERT IGNORE INTO'
        : op.action === 'insert_ignore' && dialect === 'sqlite' ? 'INSERT OR IGNORE INTO'
        : 'INSERT INTO';
      const overriding = dialect === 'postgres' && cols.some((c) => colMap[c].identity === 'ALWAYS')
        ? ' OVERRIDING SYSTEM VALUE' : '';

      let suffix = '';
      if (op.action === 'insert_ignore' && dialect === 'postgres') suffix = ' ON CONFLICT DO NOTHING';
      if (op.action === 'upsert') {
        const upd = cols.filter((c) => !pk.includes(c));
        if (dialect === 'mysql') {
          const set = (upd.length ? upd : [pk[0]]).map((c) => `${I(c)} = VALUES(${I(c)})`);
          suffix = `\nON DUPLICATE KEY UPDATE ${set.join(', ')}`;
        } else {
          const ex = dialect === 'postgres' ? 'EXCLUDED' : 'excluded';
          suffix = `\nON CONFLICT (${pk.map(I).join(', ')}) ` +
            (upd.length ? `DO UPDATE SET ${upd.map((c) => `${I(c)} = ${ex}.${I(c)}`).join(', ')}` : 'DO NOTHING');
        }
        if (!pk.every((c) => cols.includes(c))) {
          warnings.push(`${meta.name}: UPSERT without the primary key column(s) in the column list will never conflict, so it behaves like a plain INSERT.`);
        }
      }

      const head = `${verb} ${tbl} (${cols.map(I).join(', ')})${overriding} VALUES`;
      const tuples = rows.map((r) => `(${cols.map((c) => L(r, c)).join(', ')})`);
      const keysKnown = kc.every((c) => cols.includes(c));
      if (opts.multiRowInsert && tuples.length > 1) {
        out.push(marker(tbl, op.action, kc, rows, keysKnown));
        out.push(`${head}\n  ${tuples.join(',\n  ')}${suffix};`);
      } else {
        tuples.forEach((t, i) => {
          out.push(marker(tbl, op.action, kc, [rows[i]], keysKnown));
          out.push(`${head} ${t}${suffix};`);
        });
      }
      if (dialect === 'postgres' && cols.some((c) => colMap[c].autoIncrement && pk.includes(c)) && pk.length === 1) {
        const qualified = meta.schema && meta.schema !== 'public' ? `${meta.schema}.${meta.name}` : meta.name;
        warnings.push(`${meta.name}: explicit ids were inserted. If the target's sequence falls behind, run: SELECT setval(pg_get_serial_sequence('${qualified}', '${pk[0]}'), (SELECT MAX(${I(pk[0])}) FROM ${tbl}));`);
      }
      break;
    }
    case 'update': {
      const set = cols.filter((c) => !pk.includes(c));
      if (!set.length) throw new Error(`No columns to SET for ${meta.name} (primary key columns are used in WHERE, not SET).`);
      for (const r of rows) {
        out.push(marker(tbl, op.action, kc, [r], true));
        out.push(`UPDATE ${tbl} SET ${set.map((c) => `${I(c)} = ${L(r, c)}`).join(', ')} WHERE ${whereFor(dialect, meta, r, colMap)};`);
      }
      break;
    }
    case 'delete': {
      for (const r of rows) out.push(marker(tbl, op.action, kc, [r], true), `DELETE FROM ${tbl} WHERE ${whereFor(dialect, meta, r, colMap)};`);
      break;
    }
    default:
      throw new Error(`Unknown action: ${op.action}`);
  }
  return { sql: out.join('\n'), warnings };
}

export function beginStmt(dialect) { return dialect === 'mysql' ? 'START TRANSACTION;' : 'BEGIN;'; }
