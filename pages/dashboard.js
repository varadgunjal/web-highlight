import { getFolder, setFolder, FILE as BACKUP_FILE } from '../src/backup.js';
const $ = s => document.querySelector(s);
const send = m => chrome.runtime.sendMessage(m);
const PALETTE = ['#fdffb4', '#c5f5c5', '#bde3ff', '#ffcce6', '#ffd9a8'];
const urlKey = u => { try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return u; } };

let data = { marks: [], bookmarks: {}, settings: {} };

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
const fmtBytes = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1024).toFixed(1) + ' KB';
function flash(t, warn) { const m = $('#msg'); m.textContent = t; m.className = warn ? 'warn' : 'muted'; }

async function refresh() {
  data = await send({ type: 'allData' });
  render();
  stats();
}

async function stats(res) {
  const s = res || await send({ type: 'stats' });
  const sy = s.sync;
  $('#stats').textContent = `${data.marks.length} highlights · ${data.marks.filter(m => m.n).length} comments · local ${fmtBytes(s.local)}`;
  const parts = [`sync ${fmtBytes(sy.used)} / ${fmtBytes(sy.quota)}`];
  if (sy.remoteTs) parts.push('last synced ' + new Date(sy.remoteTs).toLocaleString());
  if (sy.truncated || sy.remoteTruncated) parts.push(`${sy.truncated || sy.remoteTruncated} long texts synced as fingerprints`);
  $('#sync').textContent = parts.join(' · ');
  if (sy.error) flash(sy.error, true);
}

function render() {
  const q = $('#q').value.trim().toLowerCase();
  const byPage = new Map();
  for (const m of data.marks) {
    const k = urlKey(m.url);
    if (!byPage.has(k)) byPage.set(k, []);
    byPage.get(k).push(m);
  }
  const pages = [...byPage.entries()].map(([k, ms]) => {
    const bm = data.bookmarks[k] || {};
    return { k, ms, title: bm.title || (bm.meta && bm.meta.title) || k, last: Math.max(...ms.map(m => m.ua || m.ca)) };
  }).sort((a, b) => b.last - a.last);

  const list = $('#list');
  list.textContent = '';
  let shown = 0;
  for (const p of pages) {
    const pageHit = !q || p.title.toLowerCase().includes(q) || p.k.toLowerCase().includes(q);
    const ms = p.ms.filter(m => pageHit || (m.t || '').toLowerCase().includes(q) || (m.n || '').toLowerCase().includes(q))
      .sort((a, b) => ((a.pos && a.pos[0]) || 0) - ((b.pos && b.pos[0]) || 0) || a.ca - b.ca);
    if (!ms.length) continue;
    shown += ms.length;
    const sec = el('section', 'page');
    const h = el('h2');
    const a = el('a', '', p.title);
    a.href = p.k; a.target = '_blank';
    h.append(a);
    sec.append(h, el('div', 'url muted', p.k + ` · ${ms.length} highlight${ms.length > 1 ? 's' : ''}`));
    for (const m of ms) sec.append(markEl(m));
    list.append(sec);
  }
  if (!shown) list.append(el('p', 'muted', q ? 'No matches.' : 'No highlights yet. Select text on any page, or import a backup.'));
}

function markEl(m) {
  const d = el('div', 'mark');
  d.style.borderLeftColor = m.c;
  d.style.cursor = 'default';
  d.append(el('div', 'txt', (m.t || m.q || '').trim()));
  const ta = el('textarea');
  ta.placeholder = 'Comment…';
  ta.value = m.n || '';
  ta.hidden = !m.n;
  ta.onchange = async () => {
    await send({ type: 'updateMark', url: m.url, id: m.id, patch: { n: ta.value.trim() } });
    m.n = ta.value.trim();
    flash('Saved');
  };
  d.append(ta);
  const meta = el('div', 'meta');
  meta.append(el('span', '', new Date(m.ca).toLocaleString()));
  const acts = el('span', 'acts');
  for (const c of PALETTE) {
    const b = el('button', 'sw'); b.style.background = c; b.title = 'Change color';
    b.onclick = async () => { await send({ type: 'updateMark', url: m.url, id: m.id, patch: { c } }); m.c = c; d.style.borderLeftColor = c; };
    acts.append(b);
  }
  const cb = el('button', '', m.n ? 'Edit comment' : 'Add comment');
  cb.onclick = () => { ta.hidden = false; ta.focus(); };
  const del = el('button', '', 'Delete');
  del.onclick = async () => {
    if (!confirm('Delete this highlight?')) return;
    await send({ type: 'deleteMark', url: m.url, id: m.id });
    data.marks = data.marks.filter(x => x.id !== m.id);
    render(); stats();
  };
  acts.append(cb, del);
  meta.append(acts);
  d.append(meta);
  return d;
}

$('#q').oninput = render;
$('#import').onclick = () => $('#file').click();
// plain .json or gzip-compressed .json.gz (detected by content, not name)
async function readBackup(f) {
  const head = new Uint8Array(await f.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) return new Response(f.stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return f.text();
}
async function importFiles(files) {
  files = [...files].filter(f => /\.json(\.gz)?$/i.test(f.name) || /json|gzip/.test(f.type));
  if (!files.length) return;
  let added = 0, updated = 0, ok = 0;
  const failed = [];
  for (const [i, f] of files.entries()) {
    flash(`Importing ${i + 1}/${files.length}: ${f.name}…`);
    try {
      const res = await send({ type: 'import', json: await readBackup(f) });
      if (!res || res.error) throw new Error(res ? res.error : 'no response');
      added += res.added; updated += res.updated; ok++;
    } catch (err) { failed.push(`${f.name} (${err.message})`); }
  }
  const summary = `Imported ${ok}/${files.length} file${files.length > 1 ? 's' : ''}: ${added} new, ${updated} updated.`;
  flash(failed.length ? `${summary} Failed: ${failed.join('; ')}` : summary, failed.length > 0);
  await refresh();
}
$('#file').onchange = async e => { await importFiles(e.target.files); e.target.value = ''; };
let dragDepth = 0;
addEventListener('dragenter', e => { if (e.dataTransfer.types.includes('Files')) { dragDepth++; document.body.classList.add('drop'); } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('drop'); } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); dragDepth = 0; document.body.classList.remove('drop'); importFiles(e.dataTransfer.files); });
$('#export').onclick = async () => {
  const { json } = await send({ type: 'export' });
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const name = `webhighlights-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$('#syncNow').onclick = async () => { flash('Syncing…'); const r = await send({ type: 'syncNow' }); await refresh(); stats({ local: (await send({ type: 'stats' })).local, sync: r.sync }); flash('Synced'); };
$('#showToolbar').onchange = e => send({ type: 'settings', patch: { showToolbar: e.target.checked } });

function settingsUI() {
  $('#showToolbar').checked = data.settings.showToolbar !== false;
  const box = $('#colors');
  box.textContent = '';
  for (const c of PALETTE) {
    const b = el('button', 'sw');
    b.style.background = c;
    if (c === data.settings.defaultColor) b.style.outline = '2px solid var(--accent)';
    b.onclick = async () => { data.settings = (await send({ type: 'settings', patch: { defaultColor: c } })).settings; settingsUI(); };
    box.append(b);
  }
}

chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && Object.keys(ch).some(k => k.startsWith('p:'))) refresh(); });
// ---------- automatic backup (one gzip file in a folder you choose) ----------

function backupUI(b) {
  $('#bkOn').checked = b.enabled;
  const when = b.last ? new Date(b.last).toLocaleString() : 'not yet';
  let text, warn = false;
  if (!b.folder) { text = `Choose a folder (e.g. Documents or iCloud Drive) to keep ${BACKUP_FILE} up to date automatically.`; warn = b.enabled; }
  else if (b.needsPermission) { text = `Paused: Chrome needs you to re-allow access to "${b.folder}".`; warn = true; }
  else if (b.error) { text = `Last backup failed: ${b.error}`; warn = true; }
  else text = `Kept current in "${b.folder}/${BACKUP_FILE}" · ${b.size ? fmtBytes(b.size) + ' (from ' + fmtBytes(b.rawSize) + ')' : ''} · last saved ${when}`;
  $('#bkInfo').textContent = text;
  $('#bkInfo').className = warn ? 'warn' : 'muted';
  $('#bkResume').hidden = !(b.folder && b.needsPermission);
  $('#bkPick').textContent = b.folder ? 'Change folder…' : 'Choose folder…';
  if (b.folder) $('#backupBar').classList.remove('attn');
  else if (location.hash === '#backup') { $('#backupBar').classList.add('attn'); $('#backupBar').scrollIntoView({ block: 'center' }); }
}
async function backupNow() {
  const r = await send({ type: 'backupNow' });
  backupUI(r.backup);
  flash(r.ok ? `Backed up ${r.count} highlights to ${r.file}` : `Backup: ${r.error || r.skipped}`, !r.ok);
}
$('#bkOn').onchange = async e => backupUI((await send({ type: 'backupConfig', patch: { enabled: e.target.checked } })).backup);
$('#bkPick').onclick = async () => {
  let dir;
  try { dir = await showDirectoryPicker({ id: 'wh-backup', mode: 'readwrite', startIn: 'documents' }); }
  catch (e) { if (e.name !== 'AbortError') flash('Could not open folder: ' + e.message, true); return; }
  await setFolder(dir);
  await send({ type: 'backupConfig', patch: { folder: dir.name } });
  await backupNow();
};
$('#bkResume').onclick = async () => {
  const dir = await getFolder();
  if (dir && (await dir.requestPermission({ mode: 'readwrite' })) === 'granted') {
    await send({ type: 'backupConfig', patch: { needsPermission: false } });
    await backupNow();
  }
};
$('#bkNow').onclick = backupNow;
send({ type: 'backupState' }).then(r => backupUI(r.backup));
// re-check permission whenever the dashboard is opened, so a lapsed grant is visible immediately
getFolder().then(async dir => {
  if (dir && (await dir.queryPermission({ mode: 'readwrite' })) !== 'granted') backupUI((await send({ type: 'backupConfig', patch: { needsPermission: true } })).backup);
});

refresh().then(settingsUI);
