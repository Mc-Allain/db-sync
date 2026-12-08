// DB Sync: front end (no framework)

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ACTION_LABEL = {
  insert: 'INSERT', insert_ignore: 'INSERT IGNORE', upsert: 'UPSERT', update: 'UPDATE', delete: 'DELETE',
};

const store = {
  get(k, d) { try { const v = localStorage.getItem('dbx.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('dbx.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const state = {
  conns: [],
  connId: store.get('connId', null),
  tables: [],
  table: null,        // table id
  meta: null,         // describe() result
  rows: [],
  total: 0,
  page: 1,
  order: null,
  dir: 'asc',
  selections: new Map(), // "conn|table" -> Map(keyString -> keyObject)
  lastClicked: null,
  queue: store.get('queue', []),
  pending: null,      // op being configured in the columns dialog
  lastExportName: 'export',
};

// ------------------------------------------------------------ api
const TOKEN = document.querySelector('meta[name="dbx-token"]')?.content || '';
const apiHeaders = (json) => ({ 'x-dbx-token': TOKEN, ...(json ? { 'content-type': 'application/json' } : {}) });

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: apiHeaders(!!opts.body),
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const cpath = (what, params = {}) =>
  `/api/c/${encodeURIComponent(state.connId)}/${what}?` + new URLSearchParams(params).toString();

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2200);
}

// ------------------------------------------------------------ keys & selection
function keyCols(meta) {
  return meta.primaryKey.length
    ? meta.primaryKey
    : meta.columns.filter((c) => c.category !== 'binary' && c.category !== 'json').map((c) => c.name);
}
function keyObj(row, meta) {
  const o = {};
  for (const c of keyCols(meta)) { const v = row[c]; o[c] = v === null || v === undefined ? null : String(v); }
  return o;
}
const keyStr = (obj) => JSON.stringify(Object.values(obj));
const scope = () => `${state.connId}|${state.table}`;
function selection() {
  if (!state.selections.has(scope())) state.selections.set(scope(), new Map());
  return state.selections.get(scope());
}

// ------------------------------------------------------------ connections
async function loadConns() {
  state.conns = await api('/api/connections');
  const sel = $('connSelect');
  sel.innerHTML = state.conns.length
    ? state.conns.map((c) => `<option value="${esc(c.id)}">${esc(c.name)} · ${esc(c.dialect)}${c.allowWrites ? ' · writes on' : ''}</option>`).join('')
    : '<option value="">No connections yet</option>';
  if (!state.conns.some((c) => c.id === state.connId)) state.connId = state.conns[0]?.id || null;
  sel.value = state.connId || '';
  $('connEditBtn').hidden = !state.connId;
  store.set('connId', state.connId);
  if (!state.conns.length) openConnDialog();
  fillToolConnSelects();
  await loadTables();
}

function openConnDialog(conn) {
  $('connDialogTitle').textContent = conn ? 'Edit connection' : 'Add connection';
  $('connName').value = conn?.name || '';
  $('connUrl').value = '';
  $('connUrl').required = !conn;
  $('connWrites').checked = !!conn?.allowWrites;
  $('connUrl').placeholder = conn ? `${conn.url}  (leave empty to keep it)` : 'postgres://user:pass@localhost:5432/mydb';
  $('connDelete').hidden = !conn;
  $('connError').hidden = true;
  $('connForm').dataset.id = conn?.id || '';
  $('connDialog').showModal();
}

$('connForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('connSave');
  btn.disabled = true; btn.textContent = 'Testing…';
  try {
    await api('/api/connections', { method: 'POST', body: { id: $('connForm').dataset.id || undefined, name: $('connName').value.trim(), url: $('connUrl').value.trim(), allowWrites: $('connWrites').checked } });
    $('connDialog').close();
    const before = new Set(state.conns.map((c) => c.id));
    state.conns = await api('/api/connections');
    const added = state.conns.find((c) => !before.has(c.id));
    if (added) state.connId = added.id;
    await loadConns();
    toast('Connection saved');
  } catch (err) {
    $('connError').textContent = err.message;
    $('connError').hidden = false;
  } finally {
    btn.disabled = false; btn.textContent = 'Test & save';
  }
});

$('connDelete').addEventListener('click', async () => {
  const id = $('connForm').dataset.id;
  if (!id || !confirm('Remove this saved connection? (Nothing in the database is touched.)')) return;
  await api(`/api/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
  $('connDialog').close();
  state.queue = state.queue.filter((q) => q.connId !== id);
  saveQueue();
  await loadConns();
});

$('connAddBtn').addEventListener('click', () => openConnDialog());
$('connEditBtn').addEventListener('click', () => openConnDialog(state.conns.find((c) => c.id === state.connId)));
$('connSelect').addEventListener('change', async (e) => {
  state.connId = e.target.value;
  store.set('connId', state.connId);
  state.table = null;
  await loadTables();
});

// ------------------------------------------------------------ tables
async function loadTables(refresh = false) {
  state.tables = [];
  renderTables();
  showTable(false);
  if (!state.connId) return;
  try {
    state.tables = await api(cpath('tables', refresh ? { refresh: 1 } : {}));
  } catch (err) {
    $('tableList').innerHTML = `<li class="error">${esc(err.message)}</li>`;
    return;
  }
  renderTables();
  const last = store.get('table.' + state.connId, null);
  if (last && state.tables.some((t) => t.id === last)) openTable(last);
}

function renderTables() {
  const f = $('tableFilter').value.trim().toLowerCase();
  const list = state.tables.filter((t) => !f || t.id.toLowerCase().includes(f));
  $('tableList').innerHTML = list.map((t) => {
    const showSchema = t.schema && t.schema !== 'public';
    return `<li data-id="${esc(t.id)}" class="${t.id === state.table ? 'active' : ''}" title="${esc(t.id)}">
      <span>${showSchema ? `<span class="schema">${esc(t.schema)}.</span>` : ''}${esc(t.name)}</span>
      ${t.type === 'view' ? '<span class="view-tag">view</span>' : ''}
    </li>`;
  }).join('') || (state.connId ? '<li class="muted">No tables</li>' : '');
}

$('tableFilter').addEventListener('input', renderTables);
$('tableList').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) openTable(li.dataset.id);
});
$('refreshTables').addEventListener('click', () => loadTables(true));

function showTable(on) {
  $('tableView').hidden = !on;
  $('emptyState').hidden = on;
  if (!on) $('selectionBar').hidden = true;
}

async function openTable(id) {
  state.table = id;
  store.set('table.' + state.connId, id);
  state.page = 1;
  state.order = null;
  state.dir = 'asc';
  state.lastClicked = null;
  $('idsInput').value = '';
  $('whereInput').value = '';
  renderTables();
  try {
    state.meta = await api(cpath('describe', { t: id }));
  } catch (err) {
    showTable(true);
    $('gridError').textContent = err.message;
    $('gridError').hidden = false;
    return;
  }
  const m = state.meta;
  $('tableTitle').textContent = m.schema && m.schema !== 'public' ? `${m.schema}.${m.name}` : m.name;
  $('tableMeta').textContent = m.primaryKey.length
    ? `Primary key: ${m.primaryKey.join(', ')}`
    : 'No primary key: rows are matched on all columns';
  $('idsInput').disabled = m.primaryKey.length !== 1;
  $('idsInput').placeholder = m.primaryKey.length === 1 ? 'e.g. 1, 2, 15' : 'needs a single-column key';
  showTable(true);
  await loadRows();
}

// ------------------------------------------------------------ rows
async function loadRows() {
  const params = {
    t: state.table,
    page: state.page,
    size: $('pageSize').value,
    where: $('whereInput').value.trim(),
    ids: $('idsInput').value.trim(),
  };
  if (state.order) { params.order = state.order; params.dir = state.dir; }
  $('gridError').hidden = true;
  try {
    const r = await api(cpath('rows', params));
    state.rows = r.rows;
    state.total = r.total;
  } catch (err) {
    state.rows = [];
    state.total = 0;
    $('gridError').textContent = err.message;
    $('gridError').hidden = false;
  }
  renderGrid();
}

function queuedKeysForTable() {
  const m = new Map();
  for (const op of state.queue) {
    if (op.connId !== state.connId || op.table !== state.table) continue;
    for (const k of op.keys) {
      const s = keyStr(k);
      m.set(s, [...(m.get(s) || []), ACTION_LABEL[op.action]]);
    }
  }
  return m;
}

function cellHtml(v, col) {
  if (v === null || v === undefined) return { cls: 'null', html: 'NULL' };
  if (typeof v === 'object' && v.$bin !== undefined) return { cls: 'null', html: `&lt;binary ${v.$len} bytes&gt;` };
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return { cls: col?.category === 'number' ? 'num' : '', html: esc(s.length > 300 ? s.slice(0, 300) + '…' : s) };
}

function renderGrid() {
  const m = state.meta;
  const sel = selection();
  const queued = queuedKeysForTable();
  const cols = m.columns;
  const allOnPage = state.rows.length > 0 && state.rows.every((r) => sel.has(keyStr(keyObj(r, m))));

  const head = `<thead><tr>
    <th class="chk"><input type="checkbox" id="chkAll" ${allOnPage ? 'checked' : ''} title="Select page"></th>
    ${cols.map((c) => {
      const cls = [m.primaryKey.includes(c.name) ? 'pk' : '', state.order === c.name ? `sorted-${state.dir}` : ''].join(' ');
      return `<th data-col="${esc(c.name)}" class="${cls}" title="${esc(c.name)} · ${esc(c.type)}${c.generated ? ' · generated' : ''}">
        <span class="name">${esc(c.name)}</span><span class="type">${esc(c.type)}</span></th>`;
    }).join('')}
  </tr></thead>`;

  const body = state.rows.map((r, i) => {
    const k = keyStr(keyObj(r, m));
    const q = queued.get(k);
    return `<tr data-i="${i}" class="${sel.has(k) ? 'selected' : ''}">
      <td class="chk"><input type="checkbox" ${sel.has(k) ? 'checked' : ''}>${q ? `<span class="qmark" title="In queue: ${esc(q.join(', '))}">●</span>` : ''}</td>
      ${cols.map((c) => { const h = cellHtml(r[c.name], c); return `<td class="${h.cls}" data-col="${esc(c.name)}">${h.html}</td>`; }).join('')}
    </tr>`;
  }).join('');

  $('grid').innerHTML = head + `<tbody>${body || `<tr><td class="muted" colspan="${cols.length + 1}">No rows</td></tr>`}</tbody>`;

  const size = Number($('pageSize').value);
  const pages = Math.max(1, Math.ceil(state.total / size));
  const from = state.total ? (state.page - 1) * size + 1 : 0;
  $('pageInfo').textContent = `${from}–${Math.min(state.page * size, state.total)} of ${state.total.toLocaleString()} · page ${state.page}/${pages}`;
  $('prevPage').disabled = state.page <= 1;
  $('nextPage').disabled = state.page >= pages;
  renderSelectionBar();
}

function renderSelectionBar() {
  const n = state.table ? selection().size : 0;
  $('selectionBar').hidden = n === 0;
  $('selCount').textContent = n;
}

function toggleRow(i, on) {
  const r = state.rows[i];
  const k = keyObj(r, state.meta);
  const s = keyStr(k);
  const sel = selection();
  if (on ?? !sel.has(s)) sel.set(s, k); else sel.delete(s);
}

$('grid').addEventListener('click', (e) => {
  if (e.target.id === 'chkAll') {
    state.rows.forEach((_, i) => toggleRow(i, e.target.checked));
    renderGrid();
    return;
  }
  const th = e.target.closest('th[data-col]');
  if (th) {
    const c = th.dataset.col;
    if (state.order === c) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
    else { state.order = c; state.dir = 'asc'; }
    state.page = 1;
    loadRows();
    return;
  }
  const tr = e.target.closest('tr[data-i]');
  if (!tr) return;
  if (window.getSelection().toString()) return; // user is selecting text
  const i = Number(tr.dataset.i);
  if (e.shiftKey && state.lastClicked !== null) {
    const on = !selection().has(keyStr(keyObj(state.rows[i], state.meta)));
    const [a, b] = [Math.min(i, state.lastClicked), Math.max(i, state.lastClicked)];
    for (let j = a; j <= b; j++) toggleRow(j, on);
  } else {
    toggleRow(i);
  }
  state.lastClicked = i;
  renderGrid();
  if (!e.shiftKey && $('relAuto').checked && selection().has(keyStr(keyObj(state.rows[i], state.meta)))) {
    openRelated({ connId: state.connId, table: state.table, row: state.rows[i] });
    markRelActive($('grid').querySelector(`tr[data-i="${i}"]`));
  }
});

$('grid').addEventListener('dblclick', (e) => {
  const td = e.target.closest('td[data-col]');
  if (!td) return;
  const tr = td.closest('tr[data-i]');
  const v = state.rows[Number(tr.dataset.i)][td.dataset.col];
  let text = v === null ? 'NULL' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
  try { if (typeof v === 'string' && /^[[{]/.test(v.trim())) text = JSON.stringify(JSON.parse(v), null, 2); } catch { /* not JSON */ }
  $('cellTitle').textContent = td.dataset.col;
  $('cellOut').textContent = text;
  $('cellDialog').showModal();
  // (the two clicks of the double-click toggled the row twice, so its selection is unchanged)
});

$('filterForm').addEventListener('submit', (e) => { e.preventDefault(); state.page = 1; loadRows(); });
$('clearFilter').addEventListener('click', () => { $('idsInput').value = ''; $('whereInput').value = ''; state.page = 1; loadRows(); });
$('pageSize').addEventListener('change', () => { state.page = 1; loadRows(); });
$('prevPage').addEventListener('click', () => { state.page--; loadRows(); });
$('nextPage').addEventListener('click', () => { state.page++; loadRows(); });
$('selClear').addEventListener('click', () => { selection().clear(); renderGrid(); });

// ------------------------------------------------------------ columns dialog
function defaultColumns(meta, action) {
  return meta.columns
    .filter((c) => !c.generated)
    .filter((c) => action !== 'update' || !meta.primaryKey.includes(c.name))
    .map((c) => c.name);
}

function openColsDialog(op, mode) {
  const meta = op.meta;
  state.pending = { ...op, mode };
  const action = op.action;
  $('colsTitle').innerHTML = `<span class="badge ${action}">${ACTION_LABEL[action]}</span>${esc(meta.name)} · ${op.keys.length} row${op.keys.length > 1 ? 's' : ''}`;
  $('colsHint').textContent = {
    update: 'Tick the columns to SET. Primary key columns go in the WHERE clause.',
    insert: 'Tick the columns to include in the INSERT. Untick an auto-increment id to let the target generate it.',
    insert_ignore: 'Tick the columns to insert. Rows whose primary key already exists in the target are skipped.',
    upsert: 'Tick the columns to write. Existing rows (same primary key) get these columns updated.',
    delete: 'DELETE uses only the primary key.',
  }[action];
  const chosen = new Set(op.columns || defaultColumns(meta, action));
  $('colsList').innerHTML = meta.columns.map((c) => {
    const isPk = meta.primaryKey.includes(c.name);
    const disabled = c.generated || (action === 'update' && isPk) || action === 'delete';
    const note = c.generated ? 'generated' : isPk ? (action === 'update' ? 'key · WHERE' : 'key') : c.autoIncrement ? 'auto' : '';
    return `<label class="${disabled ? 'disabled' : ''}" title="${esc(c.type)}">
      <input type="checkbox" value="${esc(c.name)}" ${chosen.has(c.name) && !disabled ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
      <span>${esc(c.name)}</span> <span class="ct">${esc(note || c.type)}</span>
    </label>`;
  }).join('');
  $('targetName').value = op.targetName || '';
  $('colsOk').textContent = mode === 'export' ? 'Generate SQL' : mode === 'edit' ? 'Save' : 'Add to queue';
  $('colsDialog').showModal();
}

$('colsForm').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cols]');
  if (!b) return;
  $('colsList').querySelectorAll('input:not(:disabled)').forEach((i) => { i.checked = b.dataset.cols === 'all'; });
});

$('colsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const p = state.pending;
  const columns = p.action === 'delete'
    ? []
    : [...$('colsList').querySelectorAll('input:checked')].map((i) => i.value);
  if (p.action !== 'delete' && !columns.length) { toast('Pick at least one column'); return; }
  const op = { connId: p.connId, table: p.table, tableLabel: p.meta.name, action: p.action, keys: p.keys, columns, targetName: $('targetName').value.trim() };
  $('colsDialog').close();
  if (p.mode === 'export') {
    await runExport([op], `${p.meta.name}_${p.action}`);
  } else if (p.mode === 'edit') {
    state.queue[p.index] = { ...state.queue[p.index], ...op };
    saveQueue();
  } else {
    addToQueue(op);
    selection().clear();
    renderGrid();
    toast(`Added ${op.keys.length} row(s) as ${ACTION_LABEL[op.action]}`);
  }
});

function pendingFromSelection() {
  return {
    connId: state.connId,
    table: state.table,
    meta: state.meta,
    action: $('actionSelect').value,
    keys: [...selection().values()],
  };
}

$('addToQueue').addEventListener('click', () => openColsDialog(pendingFromSelection(), 'add'));
$('exportNow').addEventListener('click', () => openColsDialog(pendingFromSelection(), 'export'));

// ------------------------------------------------------------ queue
function saveQueue() {
  store.set('queue', state.queue);
  renderQueue();
  if (state.meta && !$('tableView').hidden) renderGrid();
}

function addToQueue(op) {
  const same = state.queue.find((q) => q.connId === op.connId && q.table === op.table && q.action === op.action
    && JSON.stringify(q.columns) === JSON.stringify(op.columns) && (q.targetName || '') === (op.targetName || ''));
  if (same) {
    const have = new Set(same.keys.map(keyStr));
    same.keys.push(...op.keys.filter((k) => !have.has(keyStr(k))));
  } else {
    state.queue.push({ id: Math.random().toString(36).slice(2, 9), ...op });
  }
  saveQueue();
  if (QUEUE_VIEWS.includes(store.get('view', 'browse'))) $('queuePanel').hidden = false;
}

function renderQueue() {
  $('queueCount').textContent = state.queue.reduce((n, q) => n + q.keys.length, 0);
  if (!state.queue.length) {
    $('queueList').innerHTML = '<li class="queue-empty">Empty. Select rows and choose “Add to queue”.</li>';
    return;
  }
  const connName = (id) => state.conns.find((c) => c.id === id)?.name || '?';
  const multiConn = new Set(state.queue.map((q) => q.connId)).size > 1;
  $('queueList').innerHTML = state.queue.map((q, i) => {
    const keyPreview = q.keys.slice(0, 6).map((k) => Object.values(k).join('/')).join(', ') + (q.keys.length > 6 ? ', …' : '');
    const colsTxt = q.action === 'delete' ? '' : ` · ${q.columns.length} col${q.columns.length > 1 ? 's' : ''}`;
    return `<li data-i="${i}">
      <span class="q-title"><span class="badge ${q.action}">${ACTION_LABEL[q.action]}</span>${esc(q.targetName || q.tableLabel)}</span>
      <span class="q-btns">
        <button class="ghost q-move" data-act="up" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button>
        <button class="ghost q-move" data-act="down" ${i === state.queue.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
        <button class="ghost q-move" data-act="edit" title="Change columns">Edit</button>
        <button class="ghost q-move danger" data-act="del" title="Remove">✕</button>
      </span>
      <span class="q-sub" title="${esc(keyPreview)}">${q.keys.length} row${q.keys.length > 1 ? 's' : ''}${colsTxt} · keys: ${esc(keyPreview)}${multiConn ? ' · ' + esc(connName(q.connId)) : ''}</span>
    </li>`;
  }).join('');
}

$('queueList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const i = Number(b.closest('li').dataset.i);
  const q = state.queue;
  if (b.dataset.act === 'up') [q[i - 1], q[i]] = [q[i], q[i - 1]];
  if (b.dataset.act === 'down') [q[i + 1], q[i]] = [q[i], q[i + 1]];
  if (b.dataset.act === 'del') q.splice(i, 1);
  if (b.dataset.act === 'edit') {
    try {
      const meta = await api(`/api/c/${encodeURIComponent(q[i].connId)}/describe?` + new URLSearchParams({ t: q[i].table }));
      openColsDialog({ ...q[i], meta, index: i }, 'edit');
      state.pending.index = i;
    } catch (err) { toast(err.message); }
    return;
  }
  saveQueue();
});

$('queueToggle').addEventListener('click', () => { $('queuePanel').hidden = !$('queuePanel').hidden; });
$('queueClose').addEventListener('click', () => { $('queuePanel').hidden = true; });
$('queueClear').addEventListener('click', () => {
  if (state.queue.length && confirm('Remove everything from the export queue?')) { state.queue = []; saveQueue(); }
});
$('queueGenerate').addEventListener('click', () => {
  if (!state.queue.length) { toast('The queue is empty'); return; }
  const tables = [...new Set(state.queue.map((q) => q.tableLabel))];
  runExport(state.queue, tables.length === 1 ? tables[0] : 'export');
});

['optTx', 'optMulti', 'optComments'].forEach((id) => {
  $(id).checked = store.get(id, $(id).checked);
  $(id).addEventListener('change', () => store.set(id, $(id).checked));
});

// ------------------------------------------------------------ export
async function runExport(ops, baseName) {
  try {
    const r = await api('/api/generate', {
      method: 'POST',
      body: {
        ops: ops.map(({ connId, table, action, keys, columns, targetName }) => ({ connId, table, action, keys, columns, targetName })),
        options: { transaction: $('optTx').checked, multiRowInsert: $('optMulti').checked, comments: $('optComments').checked },
      },
    });
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    $('fileName').value = `${baseName.replace(/[^\w.-]+/g, '_')}_${stamp}.sql`;
    $('sqlOut').textContent = r.sql;
    $('sqlMeta').textContent = `${r.count} row(s) · ${r.dialect}`;
    $('sqlWarnings').innerHTML = r.warnings.map((w) => `<li>${esc(w)}</li>`).join('');
    $('sqlDialog').showModal();
  } catch (err) {
    alert(err.message);
  }
}

$('sqlCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('sqlOut').textContent); toast('Copied to clipboard'); }
  catch { toast('Copy failed: select the text and copy manually'); }
});
$('sqlDownload').addEventListener('click', () => {
  const blob = new Blob([$('sqlOut').textContent], { type: 'application/sql' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = $('fileName').value.trim() || 'export.sql';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

document.querySelectorAll('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

// ------------------------------------------------------------ tabs
const QUEUE_VIEWS = ['browse', 'compare']; // tabs that show the Export queue

function setView(view) {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('[data-mode]').forEach((el) => {
    const on = el.dataset.mode.split(' ').includes(view);
    if (el.id === 'queuePanel') { if (!on) el.hidden = true; return; } // queue keeps its own open/closed state
    el.hidden = !on;
  });
  $('queueToggle').hidden = !QUEUE_VIEWS.includes(view);
  store.set('view', view);
  if (view === 'backup') loadBackups();
}
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-view]'); if (b) setView(b.dataset.view); });

function fillToolConnSelects() {
  for (const [id, key] of [['impConn', 'impConn'], ['migConn', 'migConn']]) {
    const sel = $(id);
    const keep = sel.value || store.get(key, '');
    sel.innerHTML = '<option value="">Choose…</option>' + state.conns.map((c) =>
      `<option value="${esc(c.id)}" ${c.allowWrites ? '' : 'disabled'}>${esc(c.name)} · ${esc(c.dialect)}${c.allowWrites ? '' : ' (read-only, enable “Allow writes”)'}</option>`).join('');
    const ok = state.conns.find((c) => c.id === keep && c.allowWrites);
    sel.value = ok ? keep : '';
  }
  importInvalidate();
  migUpdate();
  fillCompareSelects();
  fillBackupSelects();
}
const connById = (id) => state.conns.find((c) => c.id === id);

// ------------------------------------------------------------ import
const imp = { preview: null }; // { connId, sql, expected[] }

function importInvalidate() {
  imp.preview = null;
  $('impResult').hidden = true;
  $('impError').hidden = true;
}

$('impConn').addEventListener('change', () => { store.set('impConn', $('impConn').value); importInvalidate(); });
$('impSql').addEventListener('input', importInvalidate);
$('impFile').addEventListener('change', async () => {
  const f = $('impFile').files[0];
  if (!f) return;
  $('impSql').value = await f.text();
  importInvalidate();
});
$('impOnlyChanged').addEventListener('change', () => imp.last && renderImport(imp.last));
$('impConfirm').addEventListener('input', () => {
  const c = connById($('impConn').value);
  $('impExec').disabled = !imp.preview || !c || $('impConfirm').value.trim() !== c.name;
});

$('impDry').addEventListener('click', async () => {
  importInvalidate();
  const connId = $('impConn').value;
  const sql = $('impSql').value;
  if (!connId) return showImpError('Choose a target connection. Only connections with “Allow writes” turned on can be used.');
  if (!sql.trim()) return showImpError('Choose a .sql file or paste the SQL.');
  const btn = $('impDry');
  btn.disabled = true; btn.textContent = 'Running dry run…';
  try {
    const r = await api('/api/import/preview', { method: 'POST', body: { connId, sql } });
    imp.last = r;
    if (r.ok) imp.preview = { connId, sql, expected: r.results.map((x) => x.affected) };
    renderImport(r);
  } catch (err) {
    showImpError(err.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Dry run (preview)';
  }
});

$('impExec').addEventListener('click', async () => {
  const p = imp.preview;
  if (!p) return;
  const btn = $('impExec');
  btn.disabled = true; btn.textContent = 'Executing…';
  try {
    const r = await api('/api/import/execute', { method: 'POST', body: { ...p, confirm: $('impConfirm').value } });
    if (r.ok && r.committed) {
      const rows = r.results.reduce((n, x) => n + (x.affected || 0), 0);
      $('impConfirmBox').hidden = true;
      $('impDone').hidden = false;
      $('impDone').textContent = `Done. ${r.results.length} statement(s) committed to ${r.target}, ${rows} row(s) affected.`;
      imp.preview = null;
    } else {
      showImpError(r.error || 'Execution failed. Nothing was changed.');
    }
  } catch (err) {
    showImpError(err.message);
  } finally {
    btn.textContent = 'Execute';
    $('impConfirm').value = '';
    btn.disabled = true;
  }
});

function showImpError(msg) {
  $('impError').textContent = msg;
  $('impError').hidden = false;
}

const valKey = (v) => (v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));
const rowKey = (row, kc) => JSON.stringify(kc.map((c) => valKey(row[c])));

function diffCell(v) {
  const h = cellHtml(v);
  return { cls: h.cls === 'num' ? '' : h.cls, html: h.html };
}

function renderImport(r) {
  $('impResult').hidden = false;
  $('impDone').hidden = true;
  $('impConfirmBox').hidden = !r.ok;
  $('impTarget').textContent = r.target;
  $('impConfirm').value = '';
  $('impExec').disabled = true;
  if (!r.ok) showImpError(r.error + ' (Nothing was changed.)');

  const t = { inserted: 0, updated: 0, unchanged: 0, deleted: 0, flags: 0 };
  const onlyChanged = $('impOnlyChanged').checked;
  imp.relRows = [];

  $('impList').innerHTML = r.results.map((s) => {
    const kc = s.keyColumns;
    const before = new Map((s.before || []).map((x) => [rowKey(x, kc), x]));
    const after = new Map((s.after || []).map((x) => [rowKey(x, kc), x]));
    const keys = [...new Set([...before.keys(), ...after.keys()])];
    const cols = [...new Set([...(s.before || []), ...(s.after || [])].flatMap((x) => Object.keys(x)))];

    const pairs = keys.map((k) => {
      const b = before.get(k), a = after.get(k);
      const changed = b && a ? cols.filter((c) => valKey(b[c]) !== valKey(a[c])) : [];
      // a failed statement has no "after": show the row as it is now, not as deleted
      const kind = s.error ? 'failed' : b && a ? (changed.length ? 'update' : 'same') : a ? 'new' : 'gone';
      if (kind !== 'failed') t[{ update: 'updated', same: 'unchanged', new: 'inserted', gone: 'deleted' }[kind]]++;
      return { b, a, changed, kind };
    });
    t.flags += s.flags.length;

    const anyChanged = new Set(pairs.flatMap((p) => p.changed));
    const showCols = onlyChanged && pairs.every((p) => p.kind === 'update' || p.kind === 'same')
      ? cols.filter((c) => kc.includes(c) || anyChanged.has(c))
      : cols;

    const tr = (cls, label, row, changed = []) => `<tr class="${cls}" data-rel="${imp.relRows.push({ table: relTableId(s.table, r.dialect), row }) - 1}" title="Click to show related rows"><td class="lbl">${label}</td>${showCols.map((c) => {
      const h = diffCell(row[c]);
      return `<td class="${h.cls} ${changed.includes(c) ? 'chg' : ''}" title="${esc(valKey(row[c]) ?? 'NULL')}">${h.html}</td>`;
    }).join('')}</tr>`;

    const body = pairs.map((p) => {
      if (p.kind === 'failed') return tr('same', 'NOW', p.b || p.a);
      if (p.kind === 'new') return tr('new', 'NEW', p.a);
      if (p.kind === 'gone') return tr('gone', 'DELETE', p.b);
      if (p.kind === 'same') return tr('same', 'NO CHANGE', p.a);
      return tr('before', 'BEFORE', p.b, p.changed) + tr('after', 'AFTER', p.a, p.changed);
    }).join('');

    const flags = [...(s.error ? [`<li class="err">${esc(s.error)}</li>`] : []), ...s.flags.map((f) => `<li>${esc(f)}</li>`)].join('');
    return `<article class="imp-card">
      <header><span class="badge ${s.action}">${ACTION_LABEL[s.action]}</span><span class="t">${esc(s.table)}</span>
        <span class="muted">line ${s.line} · ${s.affected ?? '–'} row(s) affected</span></header>
      ${flags ? `<ul class="flags">${flags}</ul>` : ''}
      ${body ? `<div class="tbl-wrap"><table class="diff"><thead><tr><th></th>${showCols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`
        : (s.error ? '' : '<p class="muted" style="margin:8px 12px">No matching rows.</p>')}
    </article>`;
  }).join('');

  const chip = (n, label, warn) => (n ? `<span class="chip ${warn ? 'warn' : ''}">${n} ${label}</span>` : '');
  $('impSummary').innerHTML = `<span class="chip">${r.results.length} statement(s) · ${esc(r.dialect)} → ${esc(r.target)}</span>`
    + chip(t.inserted, 'new') + chip(t.updated, 'updated') + chip(t.deleted, 'deleted') + chip(t.unchanged, 'unchanged')
    + chip(t.flags, 'warning(s), read them below', true);
}

// ------------------------------------------------------------ migrate
const mig = { job: null };
['migCwd', 'migCmd', 'migEnv'].forEach((id) => {
  $(id).value = store.get(id, $(id).value);
  $(id).addEventListener('input', () => { store.set(id, $(id).value); migUpdate(); });
});
$('migConn').addEventListener('change', () => { store.set('migConn', $('migConn').value); $('migConfirm').value = ''; migUpdate(); });
$('migConfirm').addEventListener('input', migUpdate);

function migUpdate() {
  const c = connById($('migConn').value);
  $('migTarget').textContent = c ? `${c.name} (${c.dialect})` : '—';
  $('migRun').disabled = !!mig.job || !c || !$('migCwd').value.trim() || !$('migCmd').value.trim()
    || $('migConfirm').value.trim() !== c.name;
}

$('migRun').addEventListener('click', async () => {
  const out = $('migOut');
  out.hidden = false;
  out.textContent = '';
  mig.job = 'starting';
  migUpdate();
  $('migStop').hidden = false;
  try {
    const res = await fetch('/api/migrate/start', {
      method: 'POST',
      headers: apiHeaders(true),
      body: JSON.stringify({ connId: $('migConn').value, cwd: $('migCwd').value.trim(), command: $('migCmd').value.trim(), envVar: $('migEnv').value.trim(), confirm: $('migConfirm').value }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e.error || `HTTP ${res.status}`);
    }
    mig.job = res.headers.get('x-job-id');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 20;
      out.textContent += dec.decode(value, { stream: true });
      if (atBottom) out.scrollTop = out.scrollHeight;
    }
  } catch (err) {
    out.textContent += `\n[error] ${err.message}\n`;
  } finally {
    mig.job = null;
    $('migStop').hidden = true;
    $('migConfirm').value = '';
    migUpdate();
  }
});

$('migStop').addEventListener('click', () => {
  if (mig.job && mig.job !== 'starting' && confirm('Stop the running command? A migration stopped halfway may leave the database partly migrated.')) {
    api('/api/migrate/stop', { method: 'POST', body: { id: mig.job } });
  }
});

// folder picker (the browser can't reveal real folder paths, so the server lists them)
async function dirOpen(p) {
  try {
    const r = await api('/api/fs?' + new URLSearchParams({ path: p ?? '' }));
    dirState.cur = r;
    $('dirPath').value = r.path;
    $('dirUp').disabled = r.parent === null;
    $('dirHints').textContent = r.hints?.length ? `Found: ${r.hints.join(', ')}` : '';
    $('dirList').innerHTML = r.dirs.map((d) => `<li data-path="${esc(d.path)}">${esc(d.name)}</li>`).join('')
      || '<li class="muted" style="cursor:default">No subfolders</li>';
  } catch (err) { toast(err.message); }
}
const dirState = { cur: null };
$('migBrowse').addEventListener('click', async () => {
  $('dirDialog').showModal();
  const v = $('migCwd').value.trim();
  if (v) return dirOpen(v);
  await dirOpen('');
  if (dirState.cur?.home) dirOpen(dirState.cur.home);
});
$('dirList').addEventListener('click', (e) => { const li = e.target.closest('li[data-path]'); if (li) dirOpen(li.dataset.path); });
$('dirUp').addEventListener('click', () => dirOpen(dirState.cur?.parent ?? ''));
$('dirHome').addEventListener('click', () => dirOpen(dirState.cur?.home || ''));
$('dirDrives').addEventListener('click', () => dirOpen(''));
$('dirGo').addEventListener('click', () => dirOpen($('dirPath').value.trim()));
$('dirPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dirOpen($('dirPath').value.trim()); } });
$('dirUse').addEventListener('click', () => {
  if (!dirState.cur?.path) { toast('Open a folder first'); return; }
  $('migCwd').value = dirState.cur.path;
  store.set('migCwd', dirState.cur.path);
  $('dirDialog').close();
  migUpdate();
});

// ------------------------------------------------------------ compare
const cmp = { tables: [], results: new Map(), active: null, sel: new Set(), running: false, tableIgnore: store.get('cmpTableIgnore', {}) };

// Ignore list for all tables: "updated_at, *_at" -> regexes
function cmpGlobalPatterns() {
  return $('cmpIgnore').value.split(/[,\s]+/).map((p) => p.trim()).filter(Boolean);
}
const globToRe = (p) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
const cmpGloballyIgnored = (col) => cmpGlobalPatterns().some((p) => globToRe(p).test(col));
const cmpExcludeFor = (tableId) => [...cmpGlobalPatterns(), ...(cmp.tableIgnore[tableId] || [])];

function fillCompareSelects() {
  for (const id of ['cmpA', 'cmpB']) {
    const sel = $(id);
    const keep = sel.value || store.get(id, '');
    sel.innerHTML = '<option value="">Choose…</option>' + state.conns.map((c) =>
      `<option value="${esc(c.id)}">${esc(c.name)} · ${esc(c.dialect)}</option>`).join('');
    sel.value = state.conns.some((c) => c.id === keep) ? keep : '';
  }
  cmpLoadTables();
}

function cmpReset() {
  cmp.results.clear();
  cmp.active = null;
  cmp.sel.clear();
  $('cmpDetail').innerHTML = '<p class="muted">Pick a table, or compare all.</p>';
  $('cmpProgress').textContent = '';
}

async function cmpLoadTables() {
  cmpReset();
  $('cmpError').hidden = true;
  const a = $('cmpA').value, b = $('cmpB').value;
  cmp.tables = [];
  if (!a || !b) { renderCmpTables(); return; }
  if (a === b) { cmpShowError('A and B are the same connection. Choose two different ones.'); renderCmpTables(); return; }
  try {
    const get = (id) => api(`/api/c/${encodeURIComponent(id)}/tables`);
    const [ta, tb] = await Promise.all([get(a), get(b)]);
    const inB = new Map(tb.filter((t) => t.type !== 'view').map((t) => [t.id, t]));
    const list = ta.filter((t) => t.type !== 'view').map((t) => ({ ...t, side: inB.has(t.id) ? 'both' : 'A' }));
    const inA = new Set(list.map((t) => t.id));
    for (const t of inB.values()) if (!inA.has(t.id)) list.push({ ...t, side: 'B' });
    cmp.tables = list;
  } catch (err) {
    cmpShowError(err.message);
  }
  renderCmpTables();
}

function cmpShowError(msg) { $('cmpError').textContent = msg; $('cmpError').hidden = false; }
const cmpLabel = (t) => (t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name);
const cmpDiffCount = (r) => r.counts.changed + r.counts.onlyA + r.counts.onlyB;

function cmpStatus(t) {
  if (t.side === 'A') return '<span class="st miss">only in A</span>';
  if (t.side === 'B') return '<span class="st miss">only in B</span>';
  const r = cmp.results.get(t.id);
  if (!r) return '';
  if (r.running) return '<span class="st wait">comparing…</span>';
  if (r.error) return '<span class="st err">error</span>';
  const n = cmpDiffCount(r);
  return n ? `<span class="st has-diff">${n.toLocaleString()} diff</span>` : '<span class="st same">same</span>';
}

function renderCmpTables() {
  const f = $('cmpFilter').value.trim().toLowerCase();
  const onlyDiff = $('cmpOnlyDiff').checked;
  const list = cmp.tables.filter((t) => {
    if (f && !t.id.toLowerCase().includes(f)) return false;
    if (!onlyDiff || t.side !== 'both') return true;
    const r = cmp.results.get(t.id);
    return !r || r.error || r.running || cmpDiffCount(r) > 0;
  });
  $('cmpTables').innerHTML = list.map((t) => `<li data-id="${esc(t.id)}" class="${t.id === cmp.active ? 'active' : ''}" title="${esc(t.id)}">
      <span class="nm">${esc(cmpLabel(t))}</span>${cmpStatus(t)}</li>`).join('')
    || `<li class="muted" style="cursor:default">${$('cmpA').value && $('cmpB').value ? 'No tables' : 'Choose A and B'}</li>`;
}

async function cmpRun(tableId) {
  const t = cmp.tables.find((x) => x.id === tableId);
  if (!t || t.side !== 'both') return;
  cmp.results.set(tableId, { running: true });
  renderCmpTables();
  try {
    const r = await api('/api/compare', { method: 'POST', body: { a: $('cmpA').value, b: $('cmpB').value, table: tableId, where: $('cmpWhere').value, exclude: cmpExcludeFor(tableId) } });
    cmp.results.set(tableId, r);
  } catch (err) {
    cmp.results.set(tableId, { error: err.message });
  }
  renderCmpTables();
  if (cmp.active === tableId) renderCmpDetail();
}

$('cmpTables').addEventListener('click', async (e) => {
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  cmp.active = li.dataset.id;
  cmp.sel.clear();
  renderCmpTables();
  const r = cmp.results.get(cmp.active);
  renderCmpDetail();
  if (!r || r.error) await cmpRun(cmp.active);
});

$('cmpAll').addEventListener('click', async () => {
  if (cmp.running) return;
  const a = $('cmpA').value, b = $('cmpB').value;
  if (!a || !b || a === b) { cmpShowError('Choose two different connections for A and B.'); return; }
  cmp.running = true;
  $('cmpAll').disabled = true;
  const todo = cmp.tables.filter((t) => t.side === 'both');
  let i = 0;
  for (const t of todo) {
    $('cmpProgress').textContent = `Comparing ${++i} of ${todo.length}: ${cmpLabel(t)}`;
    await cmpRun(t.id);
  }
  const diffs = todo.filter((t) => { const r = cmp.results.get(t.id); return r && !r.error && cmpDiffCount(r); }).length;
  const errs = todo.filter((t) => cmp.results.get(t.id)?.error).length;
  const one = cmp.tables.filter((t) => t.side !== 'both').length;
  $('cmpProgress').textContent = `Done. ${todo.length} table(s) compared: ${diffs} with differences${errs ? `, ${errs} failed` : ''}${one ? `, ${one} exist on one side only` : ''}.`;
  cmp.running = false;
  $('cmpAll').disabled = false;
});

['cmpA', 'cmpB'].forEach((id) => $(id).addEventListener('change', () => { store.set(id, $(id).value); cmpLoadTables(); }));
$('cmpSwap').addEventListener('click', () => {
  const a = $('cmpA').value;
  $('cmpA').value = $('cmpB').value;
  $('cmpB').value = a;
  store.set('cmpA', $('cmpA').value);
  store.set('cmpB', $('cmpB').value);
  cmpLoadTables();
});
$('cmpWhere').addEventListener('change', () => { cmpReset(); renderCmpTables(); });
$('cmpIgnore').value = store.get('cmpIgnore', '');
$('cmpIgnore').addEventListener('change', () => {
  store.set('cmpIgnore', $('cmpIgnore').value);
  const active = cmp.active;
  cmpReset();
  renderCmpTables();
  if (active) { cmp.active = active; renderCmpTables(); renderCmpDetail(); cmpRun(active); }
});
$('cmpFilter').addEventListener('input', renderCmpTables);
$('cmpOnlyDiff').addEventListener('change', renderCmpTables);

function cmpCell(v, changed) {
  const h = cellHtml(v);
  const title = v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return `<td class="${h.cls === 'num' ? '' : h.cls} ${changed ? 'chg' : ''}" title="${esc(title)}">${h.html}</td>`;
}

function renderCmpDetail() {
  const el = $('cmpDetail');
  const t = cmp.tables.find((x) => x.id === cmp.active);
  if (!t) { el.innerHTML = '<p class="muted">Pick a table.</p>'; return; }
  const nameA = connById($('cmpA').value)?.name || 'A';
  const nameB = connById($('cmpB').value)?.name || 'B';
  const title = `<h3>${esc(cmpLabel(t))}`;
  if (t.side !== 'both') {
    el.innerHTML = `${title}</h3><p>This table exists only in <strong>${esc(t.side === 'A' ? nameA : nameB)}</strong>. Create it on the other side with a migration first.</p>`;
    return;
  }
  const r = cmp.results.get(t.id);
  if (!r || r.running) { el.innerHTML = `${title}</h3><p class="muted">Comparing…</p>`; return; }
  if (r.error) { el.innerHTML = `${title}</h3><div class="error">${esc(r.error)}</div><div><button class="ghost" data-recompare>Try again</button></div>`; return; }
  if (r.missingIn) { el.innerHTML = `${title}</h3><p>Table not found in ${esc(r.missingIn)}.</p>`; return; }

  const c = r.counts;
  const kc = r.keyColumns;
  const notes = [];
  if (r.columnsOnlyA.length) notes.push(`Columns only in A (${nameA}): ${r.columnsOnlyA.join(', ')}. They're ignored, so INSERTs into B leave them out.`);
  if (r.columnsOnlyB.length) notes.push(`Columns only in B (${nameB}): ${r.columnsOnlyB.join(', ')}. They're ignored.`);
  if (r.crossDialect) notes.push('A and B are different database types, so some values (dates, booleans) may show as different only because they are formatted differently.');
  if (r.truncated) notes.push(`Only the first ${r.maxShow} rows of each section are shown. Add a WHERE filter to narrow it down.`);

  const n = (x) => x.toLocaleString();
  let html = `${title} <span class="muted" style="font-size:13px;font-weight:400">A: ${esc(nameA)} · B: ${esc(nameB)}</span>
      <button class="ghost small" data-recompare>↻ Compare again</button></h3>
    <div class="summary">
      <span class="chip">A: ${n(c.a)} rows</span><span class="chip">B: ${n(c.b)} rows</span>
      <span class="chip">${n(c.identical)} identical</span>
      ${c.changed ? `<span class="chip warn">${n(c.changed)} changed</span>` : ''}
      ${c.onlyA ? `<span class="chip warn">${n(c.onlyA)} only in A</span>` : ''}
      ${c.onlyB ? `<span class="chip warn">${n(c.onlyB)} only in B</span>` : ''}
    </div>
    ${notes.length ? `<ul class="warnings">${notes.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}`;

  html += `<div class="cmp-cols"><span class="muted">Columns compared in this table. Untick to ignore a column here (remembered). Key columns are always used. Ignored columns aren't compared or updated, but INSERTs still copy whole rows.</span>
    <div class="col-toggles">${r.allColumns.map((col) => {
      const isKey = kc.includes(col);
      const global = !isKey && cmpGloballyIgnored(col);
      const on = !r.excluded.includes(col);
      const title = isKey ? 'Key column: always compared' : global ? 'Ignored by the all-tables list above' : on ? 'Click to ignore in this table' : 'Click to compare again';
      return `<label class="${on ? '' : 'off'} ${isKey || global ? 'locked' : ''}" title="${esc(title)}"><input type="checkbox" data-col="${esc(col)}" ${on ? 'checked' : ''} ${isKey || global ? 'disabled' : ''}>${esc(col)}${isKey ? ' 🔑' : ''}</label>`;
    }).join('')}</div></div>`;

  if (!cmpDiffCount(r)) {
    el.innerHTML = html + '<div class="success">No differences in the compared columns.</div>';
    return;
  }

  const sec = (key, label, hint, head, body, count) => `<section class="cmp-sec">
      <header><label class="inline"><input type="checkbox" data-all="${key}"> <strong>${label}</strong></label>
        <span class="muted">${n(count)} row(s)</span><span class="hint muted">${hint}</span></header>
      <div class="tbl-wrap"><table class="diff"><thead>${head}</thead><tbody>${body}</tbody></table></div>
    </section>`;
  const chk = (key, i, rowspan = 1) => `<td class="chk" rowspan="${rowspan}"><input type="checkbox" data-sel="${key}:${i}" ${cmp.sel.has(`${key}:${i}`) ? 'checked' : ''}></td>`;

  if (r.changed.length) {
    const cols = [...new Set(r.changed.flatMap((x) => x.cols))];
    const head = `<tr><th class="chk"></th><th></th>${[...kc, ...cols].map((x) => `<th>${esc(x)}</th>`).join('')}</tr>`;
    const body = r.changed.map((x, i) =>
      `<tr class="pair-a" data-rel="changed:${i}:a">${chk('changed', i, 2)}<td class="lbl">A</td>${kc.map((k) => cmpCell(x.a[k])).join('')}${cols.map((col) => cmpCell(x.a[col], x.cols.includes(col))).join('')}</tr>`
      + `<tr class="after" data-rel="changed:${i}:b"><td class="lbl">B</td>${kc.map((k) => cmpCell(x.b[k])).join('')}${cols.map((col) => cmpCell(x.b[col], x.cols.includes(col))).join('')}</tr>`).join('');
    html += sec('changed', 'Changed', "→ UPDATE B with A's values (changed columns only)", head, body, c.changed);
  }
  const plain = (key, rows, label, hint, cls, count) => {
    const cols = r.allColumns || r.columns;
    const head = `<tr><th class="chk"></th>${cols.map((x) => `<th>${esc(x)}</th>`).join('')}</tr>`;
    const body = rows.map((row, i) => `<tr class="${cls}" data-rel="${key}:${i}">${chk(key, i)}${cols.map((col) => cmpCell(row[col])).join('')}</tr>`).join('');
    return sec(key, label, hint, head, body, count);
  };
  if (r.onlyA.length) html += plain('onlyA', r.onlyA, 'Only in A (missing in B)', '→ INSERT into B', 'new', c.onlyA);
  if (r.onlyB.length) html += plain('onlyB', r.onlyB, 'Only in B (not in A)', '→ DELETE from B', 'gone', c.onlyB);

  html += `<div class="cmp-bar"><span><strong id="cmpSelCount">${cmp.sel.size}</strong> selected</span><span class="grow"></span>
    <button class="ghost" data-cmp="queue">Add to export queue</button>
    <button class="primary" data-cmp="export">Generate SQL…</button></div>`;
  el.innerHTML = html;
}

$('cmpDetail').addEventListener('change', (e) => {
  const r = cmp.results.get(cmp.active);
  if (e.target.dataset.col) {
    const set = new Set(cmp.tableIgnore[cmp.active] || []);
    if (e.target.checked) set.delete(e.target.dataset.col); else set.add(e.target.dataset.col);
    if (set.size) cmp.tableIgnore[cmp.active] = [...set]; else delete cmp.tableIgnore[cmp.active];
    store.set('cmpTableIgnore', cmp.tableIgnore);
    cmp.sel.clear();
    cmpRun(cmp.active);
    renderCmpDetail();
    return;
  }
  if (e.target.dataset.sel) {
    if (e.target.checked) cmp.sel.add(e.target.dataset.sel); else cmp.sel.delete(e.target.dataset.sel);
  } else if (e.target.dataset.all) {
    const key = e.target.dataset.all;
    for (let i = 0; i < r[key].length; i++) {
      if (e.target.checked) cmp.sel.add(`${key}:${i}`); else cmp.sel.delete(`${key}:${i}`);
    }
    $('cmpDetail').querySelectorAll(`input[data-sel^="${key}:"]`).forEach((x) => { x.checked = e.target.checked; });
  }
  const sc = $('cmpSelCount');
  if (sc) sc.textContent = cmp.sel.size;
});

$('cmpDetail').addEventListener('click', (e) => {
  if (e.target.closest('[data-recompare]')) {
    cmp.sel.clear();
    cmpRun(cmp.active);
    renderCmpDetail();
    return;
  }
  const b = e.target.closest('button[data-cmp]');
  if (!b) return;
  const ops = cmpOps();
  if (!ops.length) { toast('Tick some rows first'); return; }
  if (b.dataset.cmp === 'export') {
    runExport(ops, `${cmp.results.get(cmp.active).name}_sync`);
  } else {
    ops.forEach(addToQueue);
    toast(`Added ${cmp.sel.size} row(s) to the export queue`);
  }
});

// Turn the ticked rows into export operations that make B match A.
function cmpOps() {
  const r = cmp.results.get(cmp.active);
  const a = $('cmpA').value;
  const b = $('cmpB').value;
  const kc = r.keyColumns;
  const key = (row) => Object.fromEntries(kc.map((c) => [c, row[c] === null || row[c] === undefined ? null : String(row[c])]));
  const picked = (sec) => [...cmp.sel].filter((s) => s.startsWith(sec + ':')).map((s) => Number(s.split(':')[1]));
  const base = { table: cmp.active, tableLabel: r.name, targetName: '' };
  const ops = [];
  const ins = picked('onlyA').map((i) => r.onlyA[i]);
  if (ins.length) ops.push({ ...base, connId: a, action: 'insert', keys: ins.map(key), columns: r.allColumns || r.columns });
  const ch = picked('changed').map((i) => r.changed[i]);
  if (ch.length) {
    const cols = [...new Set(ch.flatMap((x) => x.cols))].filter((c) => !kc.includes(c));
    ops.push({ ...base, connId: a, action: 'update', keys: ch.map((x) => key(x.a)), columns: cols });
  }
  const del = picked('onlyB').map((i) => r.onlyB[i]);
  if (del.length) ops.push({ ...base, connId: b, action: 'delete', keys: del.map(key), columns: [] });
  return ops;
}

// ------------------------------------------------------------ backup & restore
const bk = { list: [], restoring: null, preview: null, busy: false };

function fillBackupSelects() {
  const keep = $('bkConn').value || store.get('bkConn', '');
  $('bkConn').innerHTML = '<option value="">Choose…</option>' + state.conns.map((c) =>
    `<option value="${esc(c.id)}">${esc(c.name)} · ${esc(c.dialect)}</option>`).join('');
  $('bkConn').value = state.conns.some((c) => c.id === keep) ? keep : '';
  const keepR = $('rsConn').value;
  $('rsConn').innerHTML = '<option value="">Choose…</option>' + state.conns.map((c) =>
    `<option value="${esc(c.id)}" ${c.allowWrites ? '' : 'disabled'}>${esc(c.name)} · ${esc(c.dialect)}${c.allowWrites ? '' : ' (read-only, enable “Allow writes”)'}</option>`).join('');
  $('rsConn').value = state.conns.some((c) => c.id === keepR && c.allowWrites) ? keepR : '';
}
$('bkConn').addEventListener('change', () => store.set('bkConn', $('bkConn').value));
['bkMode', 'bkClean', 'bkSchemas'].forEach((id) => {
  const el = $(id);
  const saved = store.get(id, null);
  if (saved !== null) { if (el.type === 'checkbox') el.checked = saved; else el.value = saved; }
  el.addEventListener('change', () => store.set(id, el.type === 'checkbox' ? el.checked : el.value));
});

const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${(b / 1024).toFixed(0)} KB` : `${b} B`);
const fmtDate = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString(); };
const MODE_LABEL = { full: 'schema + data', schema: 'schema only', data: 'data only' };

async function loadBackups() {
  try {
    const tools = await api('/api/backup/tools');
    $('bkFolder').textContent = tools.folder;
    const t = (n) => (tools[n] ? `<span title="${esc(tools[n])}">${n} ✓</span>` : `<span class="muted">${n} not found</span>`);
    $('bkTools').innerHTML = `Backups and restores are built in for PostgreSQL, MySQL and SQLite: nothing else to install. Optional, only for restoring files made by pg_dump / mysqldump: ${t('psql')} ${t('mysql')}`;
    bk.list = await api('/api/backup/list');
  } catch (err) { toast(err.message); return; }
  renderBackups();
}

function renderBackups() {
  if (!bk.list.length) {
    $('bkList').innerHTML = '<tbody><tr><td class="muted">No backups yet.</td></tr></tbody>';
    return;
  }
  $('bkList').innerHTML = `<thead><tr><th>File</th><th>Source</th><th>Type</th><th>Contents</th><th>Size</th><th>Created</th><th></th></tr></thead><tbody>${
    bk.list.map((f, i) => `<tr>
      <td title="${esc(f.name)}">${esc(f.name)}</td>
      <td>${esc(f.info?.source || '—')}</td>
      <td>${esc(f.dialect || 'unknown')}</td>
      <td>${esc(f.info ? MODE_LABEL[f.info.mode] + (f.info.clean ? ' + drops' : '') : '—')}</td>
      <td>${fmtSize(f.size)}</td>
      <td>${esc(fmtDate(f.info?.created || f.modified))}</td>
      <td class="bk-actions">
        <button class="ghost small" data-bk="download" data-i="${i}">Download</button>
        <button class="ghost small" data-bk="restore" data-i="${i}">Restore…</button>
        <button class="ghost small danger" data-bk="delete" data-i="${i}">Delete</button>
      </td></tr>`).join('')}</tbody>`;
}

// Runs a streaming job; returns { result } or { error }.
async function streamJob(url, body, out) {
  out.hidden = false;
  out.textContent = '';
  const res = await fetch(url, { method: 'POST', headers: apiHeaders(true), body: JSON.stringify(body) });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    out.textContent = e.error || `HTTP ${res.status}`;
    return { error: e.error || `HTTP ${res.status}` };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    out.textContent = text.replace(/\n@@(RESULT|ERROR) .*\n?$/, '');
    out.scrollTop = out.scrollHeight;
  }
  const m = text.match(/@@RESULT (.*)\s*$/);
  if (m) return { result: JSON.parse(m[1]) };
  const e = text.match(/@@ERROR (.*)\s*$/);
  const error = e ? e[1] : 'The job ended unexpectedly.';
  out.textContent += `\nFAILED: ${error}`;
  return { error };
}

$('bkRun').addEventListener('click', async () => {
  const connId = $('bkConn').value;
  if (!connId) { toast('Choose a connection to back up'); return; }
  if (bk.busy) return;
  bk.busy = true;
  $('bkRun').disabled = true; $('bkRun').textContent = 'Backing up…';
  const r = await streamJob('/api/backup/run', { connId, mode: $('bkMode').value, clean: $('bkClean').checked, schemas: $('bkSchemas').value }, $('bkLog'));
  bk.busy = false;
  $('bkRun').disabled = false; $('bkRun').textContent = 'Back up now';
  if (r.result) toast(`Backup saved: ${r.result.name}`);
  loadBackups();
});

$('bkUpload').addEventListener('change', async () => {
  const f = $('bkUpload').files[0];
  if (!f) return;
  try {
    const res = await fetch('/api/backup/upload?' + new URLSearchParams({ name: f.name }), { method: 'POST', headers: { 'x-dbx-token': TOKEN }, body: f });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    toast(`Uploaded as ${j.name}`);
    $('bkUpload').value = '';
    await loadBackups();
    const i = bk.list.findIndex((x) => x.name === j.name);
    if (i >= 0) openRestore(bk.list[i]);
  } catch (err) { toast(err.message); }
});

$('bkList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-bk]');
  if (!b) return;
  const f = bk.list[Number(b.dataset.i)];
  if (b.dataset.bk === 'download') {
    const res = await fetch('/api/backup/download?' + new URLSearchParams({ name: f.name }), { headers: { 'x-dbx-token': TOKEN } });
    if (!res.ok) { toast('Download failed'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = f.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } else if (b.dataset.bk === 'delete') {
    if (!confirm(`Delete the backup file ${f.name}? This can't be undone.`)) return;
    try { await api('/api/backup/delete', { method: 'POST', body: { name: f.name } }); } catch (err) { toast(err.message); }
    if (bk.restoring?.name === f.name) closeRestore();
    loadBackups();
  } else {
    openRestore(f);
  }
});

function openRestore(f) {
  bk.restoring = f;
  bk.preview = null;
  $('rsBox').hidden = false;
  $('rsName').textContent = f.name;
  $('rsLog').hidden = true;
  $('rsResult').innerHTML = '';
  $('rsConfirm').value = '';
  rsUpdate();
  rsPreview();
  $('rsBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closeRestore() { bk.restoring = null; $('rsBox').hidden = true; }
$('rsCancel').addEventListener('click', closeRestore);

function rsUpdate() {
  const c = connById($('rsConn').value);
  $('rsRun').disabled = bk.busy || !bk.preview || !c || $('rsConfirm').value.trim() !== c.name;
}
$('rsConfirm').addEventListener('input', rsUpdate);
$('rsConn').addEventListener('change', () => { $('rsConfirm').value = ''; rsPreview(); });

async function rsPreview() {
  bk.preview = null;
  rsUpdate();
  const connId = $('rsConn').value;
  const f = bk.restoring;
  if (!f) return;
  const info = f.info
    ? `From <strong>${esc(f.info.source)}</strong> (${esc(f.info.dialect)}) · ${esc(MODE_LABEL[f.info.mode])}${f.info.clean ? ' · drops and recreates objects' : ''} · made ${esc(fmtDate(f.info.created))} with ${esc(f.info.tool)}`
    : `Not made by this tool${f.dialect ? ` · looks like a ${esc(f.dialect)} dump` : ''}.`;
  if (!connId) { $('rsPreview').innerHTML = `<p class="muted">${info}</p><p class="muted">Choose the target connection.</p>`; return; }
  $('rsPreview').innerHTML = `<p class="muted">${info}</p><p class="muted">Reading the target…</p>`;
  try {
    const p = await api('/api/restore/preview', { method: 'POST', body: { connId, name: f.name } });
    bk.preview = p;
    const tables = Object.entries(p.counts);
    $('rsPreview').innerHTML = `<p class="muted">${info}</p>
      ${p.warnings.length ? `<ul class="warnings">${p.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      <p>Target <strong>${esc(p.target)}</strong> currently has ${tables.length} table(s)${tables.length ? ':' : '.'}</p>
      ${tables.length ? `<div class="tbl-wrap rs-counts"><table class="diff"><thead><tr><th>Table</th><th>Rows now</th></tr></thead><tbody>${
        tables.map(([t, n]) => `<tr><td>${esc(t)}</td><td>${n === null ? '?' : n.toLocaleString()}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  } catch (err) {
    $('rsPreview').innerHTML = `<p class="muted">${info}</p><div class="error">${esc(err.message)}</div>`;
  }
  rsUpdate();
}

$('rsRun').addEventListener('click', async () => {
  const f = bk.restoring;
  if (!f || bk.busy) return;
  bk.busy = true;
  $('rsRun').textContent = 'Restoring…';
  rsUpdate();
  $('rsResult').innerHTML = '';
  const r = await streamJob('/api/restore/run', { connId: $('rsConn').value, name: f.name, confirm: $('rsConfirm').value, safetyBackup: $('rsSafety').checked }, $('rsLog'));
  bk.busy = false;
  $('rsRun').textContent = 'Restore';
  $('rsConfirm').value = '';
  rsUpdate();
  if (r.result) {
    const { before, after, safety } = r.result;
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const fmt = (n) => (n === undefined ? '—' : n === null ? '?' : n.toLocaleString());
    $('rsResult').innerHTML = `<div class="success">Restore finished.${safety ? ` The target's previous state was saved as <strong>${esc(safety)}</strong>.` : ''}</div>
      <div class="tbl-wrap rs-counts"><table class="diff"><thead><tr><th>Table</th><th>Rows before</th><th>Rows after</th></tr></thead><tbody>${
        names.map((t) => {
          const b = before[t], a = after[t];
          const cls = b === undefined ? 'new' : a === undefined ? 'gone' : '';
          return `<tr class="${cls}"><td>${esc(t)}</td><td>${fmt(b)}</td><td class="${b !== a && b !== undefined && a !== undefined ? 'chg' : ''}">${fmt(a)}</td></tr>`;
        }).join('')}</tbody></table></div>`;
  } else {
    $('rsResult').innerHTML = `<div class="error">Restore failed: ${esc(r.error)}${connById($('rsConn').value)?.dialect === 'mysql' ? '' : ' Nothing was changed in the target.'}</div>`;
  }
  loadBackups();
});

// ------------------------------------------------------------ export / import connections
const cio = { file: null, read: null };

function cioTab(which) {
  document.querySelectorAll('#cioTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === which));
  $('cioExport').hidden = which !== 'export';
  $('cioImport').hidden = which !== 'import';
}
$('cioTabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) cioTab(b.dataset.tab); });

$('connIoBtn').addEventListener('click', () => {
  $('cioExpList').innerHTML = state.conns.map((c) => `<label class="cio-row"><input type="checkbox" value="${esc(c.id)}">
      <span class="cio-name">${esc(c.name)}</span><span class="muted">${esc(c.dialect)}${c.allowWrites ? ' · writes on' : ''}</span></label>`).join('')
    || '<p class="muted">No connections yet.</p>';
  ['cioPass', 'cioPass2'].forEach((id) => { $(id).value = ''; });
  $('cioOmit').checked = false;
  $('cioPlain').checked = false;
  $('cioExpError').hidden = true;
  cioImportReset();
  $('cioFile').value = '';
  cioTab('export');
  cioExpUpdate();
  $('connIoDialog').showModal();
});

function cioExpUpdate() {
  const n = $('cioExpList').querySelectorAll('input:checked').length;
  const pass = $('cioPass').value;
  const plainNeeded = !pass && !$('cioOmit').checked;
  $('cioPlainRow').hidden = !plainNeeded;
  $('cioExpCount').textContent = `${n} selected`;
  let why = '';
  if (!n) why = 'Tick at least one connection.';
  else if (pass && pass.length < 8) why = 'Use a file password of at least 8 characters.';
  else if (pass && pass !== $('cioPass2').value) why = 'The two passwords don\'t match.';
  else if (plainNeeded && !$('cioPlain').checked) why = 'Set a file password, leave the database passwords out, or confirm a plain-text export.';
  $('cioExpHint').textContent = why;
  $('cioExpBtn').disabled = !!why;
}
['cioPass', 'cioPass2'].forEach((id) => $(id).addEventListener('input', cioExpUpdate));
['cioOmit', 'cioPlain'].forEach((id) => $(id).addEventListener('change', cioExpUpdate));
$('cioExpList').addEventListener('change', cioExpUpdate);
$('cioExpAll').addEventListener('click', () => {
  const boxes = [...$('cioExpList').querySelectorAll('input')];
  const on = boxes.some((b) => !b.checked);
  boxes.forEach((b) => { b.checked = on; });
  cioExpUpdate();
});

$('cioExpBtn').addEventListener('click', async () => {
  $('cioExpError').hidden = true;
  try {
    const ids = [...$('cioExpList').querySelectorAll('input:checked')].map((i) => i.value);
    const file = await api('/api/connections/export', { method: 'POST', body: { ids, password: $('cioPass').value, omitPasswords: $('cioOmit').checked } });
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
    a.download = `db-sync-connections_${stamp}${file.encrypted ? '_encrypted' : ''}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`Exported ${ids.length} connection(s)${file.encrypted ? ', encrypted' : ''}`);
  } catch (err) {
    $('cioExpError').textContent = err.message;
    $('cioExpError').hidden = false;
  }
});

// ---- import
function cioImportReset() {
  cio.file = null;
  cio.read = null;
  $('cioImpPassRow').hidden = true;
  $('cioImpPass').value = '';
  $('cioImpError').hidden = true;
  $('cioImpBody').hidden = true;
  $('cioImpDone').hidden = true;
}

$('cioFile').addEventListener('change', async () => {
  cioImportReset();
  const f = $('cioFile').files[0];
  if (!f) return;
  cio.file = await f.text();
  cioRead();
});
$('cioImpUnlock').addEventListener('click', cioRead);
$('cioImpPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); cioRead(); } });

async function cioRead() {
  $('cioImpError').hidden = true;
  try {
    const res = await fetch('/api/connections/import/read', { method: 'POST', headers: apiHeaders(true), body: JSON.stringify({ content: cio.file, password: $('cioImpPass').value }) });
    const j = await res.json();
    if (!res.ok) {
      if (j.code === 'password_required' || j.code === 'wrong_password') {
        $('cioImpPassRow').hidden = false;
        $('cioImpPass').focus();
        if (j.code === 'wrong_password') throw new Error(j.error);
        return;
      }
      throw new Error(j.error);
    }
    cio.read = j;
    $('cioImpPassRow').hidden = true;
    cioRenderImport();
  } catch (err) {
    $('cioImpError').textContent = err.message;
    $('cioImpError').hidden = false;
  }
}

function cioRenderImport() {
  const r = cio.read;
  $('cioImpBody').hidden = false;
  $('cioImpMeta').textContent = `${r.connections.length} connection(s)${r.encrypted ? ' · was encrypted' : ''}${r.exported ? ` · exported ${new Date(r.exported).toLocaleString()}` : ''}`;
  $('cioImpList').innerHTML = `<thead><tr><th><input type="checkbox" id="cioImpAll" checked></th><th>Name</th><th>Type</th><th>URL</th><th>Notes</th><th>If the name exists here</th></tr></thead><tbody>${
    r.connections.map((c) => `<tr>
      <td><input type="checkbox" data-i="${c.index}" checked></td>
      <td>${esc(c.name)}</td><td>${esc(c.dialect || '?')}</td>
      <td class="mono" title="${esc(c.url)}">${esc(c.url)}</td>
      <td>${[c.passwordOmitted ? 'no password in file' : '', c.allowWrites ? 'writes on in file' : ''].filter(Boolean).map(esc).join(' · ') || '—'}</td>
      <td>${c.conflict
        ? `<select data-act="${c.index}">
            <option value="skip">Skip (keep mine)</option>
            <option value="replace">Replace mine</option>
            <option value="copy">Add as a copy</option>
          </select>${c.conflict.sameUrl ? ' <span class="muted">identical</span>' : ''}`
        : '<span class="muted">new</span>'}</td>
    </tr>`).join('')}</tbody>`;
  cioImpUpdate();
}

function cioImpUpdate() {
  const boxes = [...$('cioImpList').querySelectorAll('tbody input[type=checkbox]')];
  const n = boxes.filter((b) => b.checked).length;
  $('cioImpBtn').disabled = !n;
  $('cioImpBtn').textContent = n ? `Import ${n} connection(s)` : 'Import';
  const all = $('cioImpAll');
  if (all) all.checked = n === boxes.length;
}
$('cioImpList').addEventListener('change', (e) => {
  if (e.target.id === 'cioImpAll') $('cioImpList').querySelectorAll('tbody input[type=checkbox]').forEach((b) => { b.checked = e.target.checked; });
  cioImpUpdate();
});

$('cioImpBtn').addEventListener('click', async () => {
  const items = [...$('cioImpList').querySelectorAll('tbody input[type=checkbox]:checked')].map((b) => {
    const sel = $('cioImpList').querySelector(`select[data-act="${b.dataset.i}"]`);
    return { index: Number(b.dataset.i), action: sel ? sel.value : 'add' };
  });
  try {
    const r = await api('/api/connections/import/apply', { method: 'POST', body: { content: cio.file, password: $('cioImpPass').value, items, keepWrites: $('cioKeepWrites').checked } });
    const parts = [];
    if (r.added.length) parts.push(`Added: ${r.added.join(', ')}`);
    if (r.replaced.length) parts.push(`Replaced: ${r.replaced.join(', ')}`);
    if (r.skipped.length) parts.push(`Skipped: ${r.skipped.join(', ')}`);
    const noPass = cio.read.connections.filter((c) => c.passwordOmitted && items.some((i) => i.index === c.index)).length;
    $('cioImpDone').hidden = false;
    $('cioImpDone').textContent = `${parts.join('. ')}.${noPass ? ` ${noPass} connection(s) came without a password: use Edit to add it.` : ''}`;
    $('cioImpBody').hidden = true;
    await loadConns();
  } catch (err) {
    $('cioImpError').textContent = err.message;
    $('cioImpError').hidden = false;
  }
});

// ------------------------------------------------------------ related rows (foreign keys)
// A panel on the right showing, for one row:
//   ↑ the rows it points to (through its foreign keys)
//   ↓ the rows that point to it (other tables' foreign keys referencing it)
// Clicking a related row drills into that row; the breadcrumbs go back.
const rel = { stack: [], seq: 0 };

const relVal = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? (v.$bin !== undefined ? `<${v.$len} bytes>` : JSON.stringify(v)) : String(v));
function relRowLabel(name, pk, row) {
  if (!pk || !pk.length) return name;
  const v = pk.map((c) => relVal(row[c])).join(', ');
  return `${name} ${pk.length > 1 ? `(${v})` : `#${v}`}`;
}

// Table reference as written in SQL ("app"."users", `users`, users) -> table id used by the API.
function relTableId(ref, dialect) {
  const parts = [...String(ref).matchAll(/"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|([^."`\s]+)/g)]
    .map((m) => (m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2] !== undefined ? m[2].replace(/``/g, '`') : m[3]));
  if (dialect === 'postgres') return parts.length === 1 ? `public.${parts[0]}` : parts.slice(-2).join('.');
  return parts[parts.length - 1];
}

/** Opens the panel for a row. reset=false drills deeper (adds a breadcrumb). */
function openRelated({ connId, table, row, reset = true }) {
  if (!connId || !table || !row) return;
  if (reset) rel.stack = [];
  rel.stack.push({ connId, table, row, data: null });
  $('relPanel').hidden = false;
  renderRelated();
}
$('relClose').addEventListener('click', () => { $('relPanel').hidden = true; rel.stack = []; markRelActive(null); });

async function renderRelated() {
  const top = rel.stack[rel.stack.length - 1];
  if (!top) return;
  const seq = ++rel.seq;
  const conn = connById(top.connId);
  $('relConn').textContent = conn ? `${conn.name} · ${conn.dialect}` : '';
  renderRelCrumbs();
  if (!top.data) {
    $('relBody').innerHTML = '<p class="muted">Looking up foreign keys…</p>';
    try {
      top.data = await api(`/api/c/${encodeURIComponent(top.connId)}/related`, { method: 'POST', body: { table: top.table, row: top.row } });
    } catch (err) {
      if (seq === rel.seq) $('relBody').innerHTML = `<div class="error">${esc(err.message)}</div>`;
      return;
    }
    if (seq !== rel.seq) return; // a newer row was picked meanwhile
    renderRelCrumbs();
  }
  const d = top.data;
  const summary = Object.entries(top.row).slice(0, 12).map(([k, v]) =>
    `<span class="rel-kv"><span class="muted">${esc(k)}</span> ${esc(relVal(v).slice(0, 60))}</span>`).join('');
  const parents = d.groups.filter((g) => g.direction === 'parent');
  const children = d.groups.filter((g) => g.direction === 'child');
  let html = `<div class="rel-row">${summary}</div>`;
  if (!d.groups.length) {
    html += `<p class="muted">${d.foreignKeyCount ? `No foreign keys point from or to ${esc(d.tableName)}.` : 'This database has no foreign keys defined, so related rows can\'t be detected.'}</p>`;
  }
  if (parents.length) html += `<h4>↑ This row points to</h4>` + parents.map((g, i) => relGroup(g, `p${i}`)).join('');
  if (children.length) html += `<h4>↓ Rows pointing to this row</h4>` + children.map((g, i) => relGroup(g, `c${i}`)).join('');
  $('relBody').innerHTML = html;
}

function relGroup(g, gid) {
  const via = g.direction === 'parent'
    ? `${g.fkColumns.join(', ')} → ${g.tableName}.${g.refColumns.join(', ')}`
    : `${g.tableName}.${g.fkColumns.join(', ')} → ${g.refColumns.join(', ')}`;
  const head = `<header><strong>${esc(g.tableName)}</strong>
      <span class="muted">${g.direction === 'child' ? `${g.total.toLocaleString()} row(s)` : ''}</span>
      <span class="muted rel-via" title="Foreign key ${esc(g.fk)}">via ${esc(via)}</span></header>`;
  let body;
  if (g.error) body = `<div class="error">${esc(g.error)}</div>`;
  else if (g.nullKey) body = '<p class="muted rel-note">Not set (the foreign key is empty).</p>';
  else if (!g.rows.length) {
    body = g.direction === 'parent'
      ? `<p class="rel-missing">⚠ Missing: no ${esc(g.tableName)} row with ${esc(g.columns.map((c, i) => `${c} = ${g.values[i]}`).join(', '))} in this database.</p>`
      : '<p class="muted rel-note">None.</p>';
  } else {
    const cols = Object.keys(g.rows[0]);
    body = `<div class="tbl-wrap rel-tbl"><table class="diff"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${
      g.rows.map((row, i) => `<tr data-g="${gid}" data-i="${i}" title="Show rows related to this one">${cols.map((c) => {
        const h = cellHtml(row[c]);
        return `<td class="${h.cls === 'num' ? '' : h.cls} ${g.columns.includes(c) ? 'rel-key' : ''}">${h.html}</td>`;
      }).join('')}</tr>`).join('')}</tbody></table></div>`;
    if (g.total > g.rows.length) body += `<p class="muted rel-note">Showing the first ${g.rows.length} of ${g.total.toLocaleString()}.</p>`;
  }
  return `<section class="rel-group ${g.direction}">${head}${body}</section>`;
}

function renderRelCrumbs() {
  $('relCrumbs').innerHTML = rel.stack.map((s, i) => {
    const name = s.data ? relRowLabel(s.data.tableName, s.data.primaryKey, s.row) : s.table;
    return i === rel.stack.length - 1
      ? `<span class="rel-crumb cur">${esc(name)}</span>`
      : `<button class="rel-crumb" data-crumb="${i}">${esc(name)}</button><span class="muted">›</span>`;
  }).join('');
}

$('relCrumbs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-crumb]');
  if (!b) return;
  rel.stack = rel.stack.slice(0, Number(b.dataset.crumb) + 1);
  renderRelated();
});

$('relBody').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-g]');
  if (!tr || window.getSelection().toString()) return;
  const top = rel.stack[rel.stack.length - 1];
  const gid = tr.dataset.g;
  const groups = top.data.groups;
  const list = gid[0] === 'p' ? groups.filter((g) => g.direction === 'parent') : groups.filter((g) => g.direction === 'child');
  const g = list[Number(gid.slice(1))];
  openRelated({ connId: top.connId, table: g.table, row: g.rows[Number(tr.dataset.i)], reset: false });
});

// highlight the row whose relations are shown
function markRelActive(el) {
  document.querySelectorAll('tr.rel-active').forEach((x) => x.classList.remove('rel-active'));
  if (el) el.classList.add('rel-active');
}

// ---- Compare: click a row (A or B side) to see its related rows in that connection
$('cmpDetail').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-rel]');
  if (!tr || e.target.closest('input, select, button') || window.getSelection().toString()) return;
  const r = cmp.results.get(cmp.active);
  if (!r) return;
  const [sec, i, side] = tr.dataset.rel.split(':');
  const row = sec === 'changed' ? r.changed[Number(i)][side] : r[sec][Number(i)];
  const useA = sec === 'onlyA' || side === 'a';
  markRelActive(tr);
  openRelated({ connId: $(useA ? 'cmpA' : 'cmpB').value, table: cmp.active, row });
});

// ---- Import preview: click a before/after row to see its related rows in the target
$('impList').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-rel]');
  if (!tr || window.getSelection().toString()) return;
  const item = imp.relRows[Number(tr.dataset.rel)];
  if (!item) return;
  markRelActive(tr);
  openRelated({ connId: $('impConn').value, table: item.table, row: item.row });
});

// ------------------------------------------------------------ boot
setView(store.get('view', 'browse'));
renderQueue();
loadConns().catch((err) => toast(err.message));
