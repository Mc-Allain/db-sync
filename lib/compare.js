// Compares the rows of one table between two connections (read-only).
// Rows are matched by primary key; values are compared column by column.

const BATCH = 5000;
const NUM_RE = /^-?\d+(\.\d+)?$/;

// Make equal values compare equal even if formatted differently
// (e.g. 12.50 vs 12.5, number 5 vs string "5").
function norm(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return v.$bin !== undefined ? 'bin:' + v.$bin : JSON.stringify(v);
  let s = String(v);
  if (NUM_RE.test(s)) {
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    s = s.replace(/^(-?)0+(?=\d)/, '$1');
    if (s === '-0') s = '0';
  }
  return s;
}

async function* scanAll(ad, table, where, orderCols, maxRows, toJson, label) {
  let offset = 0;
  for (;;) {
    const rows = await ad.scan(table, { where, orderCols, limit: BATCH, offset });
    for (const r of rows) yield toJson(r);
    offset += rows.length;
    if (offset > maxRows) {
      throw new Error(`${label} has more than ${maxRows.toLocaleString()} rows in this table. Add a WHERE filter to compare a smaller range.`);
    }
    if (rows.length < BATCH) return;
  }
}

/**
 * @returns {
 *   keyColumns, columns, columnsOnlyA, columnsOnlyB,
 *   counts: { a, b, identical, changed, onlyA, onlyB },
 *   changed: [{ a, b, cols }], onlyA: [row], onlyB: [row], truncated: bool
 * }
 */
export async function compareTable({ adA, adB, metaA, metaB, table, where, exclude, maxRows = 200000, maxShow = 500, toJson, labels = ['A', 'B'] }) {
  const pk = metaA.primaryKey;
  if (!pk.length) throw new Error(`${metaA.name} has no primary key, so rows can't be matched between the two connections.`);
  const pkB = metaB.primaryKey;
  if (pkB.length !== pk.length || !pk.every((c) => pkB.includes(c))) {
    throw new Error(`Primary keys differ: ${labels[0]} uses (${pk.join(', ')}), ${labels[1]} uses (${pkB.join(', ') || 'none'}).`);
  }

  const bCols = new Map(metaB.columns.map((c) => [c.name, c]));
  const aNames = new Set(metaA.columns.map((c) => c.name));
  const allColumns = metaA.columns.filter((c) => bCols.has(c.name) && !c.generated && !bCols.get(c.name).generated).map((c) => c.name);
  // Ignored columns: exact names or * wildcards (e.g. "*_at"), case-insensitive. Keys can't be ignored.
  const patterns = (exclude || []).map((p) => String(p).trim()).filter(Boolean)
    .map((p) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i'));
  const excluded = allColumns.filter((c) => !pk.includes(c) && patterns.some((re) => re.test(c)));
  const columns = allColumns.filter((c) => !excluded.includes(c));
  const columnsOnlyA = metaA.columns.filter((c) => !bCols.has(c.name)).map((c) => c.name);
  const columnsOnlyB = metaB.columns.filter((c) => !aNames.has(c.name)).map((c) => c.name);
  const keyOf = (r) => JSON.stringify(pk.map((c) => norm(r[c])));

  const aRows = new Map();
  for await (const r of scanAll(adA, table, where, pk, maxRows, toJson, labels[0])) aRows.set(keyOf(r), r);

  const counts = { a: aRows.size, b: 0, identical: 0, changed: 0, onlyA: 0, onlyB: 0 };
  const changed = [];
  const onlyB = [];
  for await (const b of scanAll(adB, table, where, pk, maxRows, toJson, labels[1])) {
    counts.b++;
    const k = keyOf(b);
    const a = aRows.get(k);
    if (!a) {
      counts.onlyB++;
      if (onlyB.length < maxShow) onlyB.push(b);
      continue;
    }
    aRows.delete(k);
    const diff = columns.filter((c) => norm(a[c]) !== norm(b[c]));
    if (diff.length) {
      counts.changed++;
      if (changed.length < maxShow) changed.push({ a, b, cols: diff });
    } else {
      counts.identical++;
    }
  }
  const onlyA = [...aRows.values()];
  counts.onlyA = onlyA.length;

  return {
    keyColumns: pk,
    allColumns,
    excluded,
    columns,
    columnsOnlyA,
    columnsOnlyB,
    counts,
    changed,
    onlyA: onlyA.slice(0, maxShow),
    onlyB,
    truncated: counts.changed > changed.length || counts.onlyA > maxShow || counts.onlyB > onlyB.length,
    maxShow,
  };
}
