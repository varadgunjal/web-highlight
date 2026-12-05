// Local data model + conversion to/from the webhighlights backup format.
//
// Internal (compact) mark record, stored in chrome.storage.local under "p:<pageKey>":
//   id   _id                       hid  highlightSource.id
//   url  page url                  f    frame key (only when highlight lives in an iframe)
//   t    text (selection text)     q    highlightSource.text (omitted when === t)
//   c    color                     s/e  [parentTagName, parentIndex, textOffset] start/end meta
//   p/x  normalized prefix/suffix context (robust re-anchoring)
//   n    comment (plain text)      nh   original legacy `notes` HTML, kept for exact round-trips
//   tg   tags (omitted when empty)
//   ca/ua/mo  createdAt / updatedAt / modifiedAt
//   b    _bookmark id              pos  [domElementOffsetTop, domElementOffsetLeft]
//   tr/th/tt/ln  truncated-by-sync flag, normalized head/tail and length
//   ex   unknown legacy fields, preserved for round-tripping

export const PALETTE = ['#fdffb4', '#c5f5c5', '#bde3ff', '#ffcce6', '#ffd9a8'];
export const DEFAULT_SETTINGS = { showToolbar: true, defaultColor: PALETTE[0], ts: 0 };

const TRACKING = /^(utm_.*|fbclid|gclid|mc_cid|mc_eid|ref_src)$/i;

export function urlKey(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (TRACKING.test(k)) x.searchParams.delete(k);
    return x.toString();
  } catch { return String(u || ''); }
}
export function frameKey(u) {
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u || ''); }
}
export function cleanUrl(u) {
  try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return u; }
}

export function newId() {
  const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  const r = crypto.getRandomValues(new Uint8Array(8));
  return ts + [...r].map(b => b.toString(16).padStart(2, '0')).join('');
}
export const uuid = () => crypto.randomUUID();
export const rev = r => Math.max(r.ua || 0, r.mo || 0, r.ca || 0);

// ---------- serialized access ----------
let queue = Promise.resolve();
export function locked(fn) {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

const L = chrome.storage.local;
const pk = key => 'p:' + key;

export async function getPage(key) {
  const k = pk(key);
  return (await L.get(k))[k] || [];
}
async function setPage(key, arr) {
  if (arr.length) await L.set({ [pk(key)]: arr });
  else await L.remove(pk(key));
}
export async function getMeta() {
  const o = await L.get(['bm', 'tomb', 'settings', 'pc', 'cs']);
  return {
    bookmarks: o.bm || {},            // url key -> bookmark (legacy shape)
    tomb: o.tomb || {},               // mark id -> deletedAt
    settings: { ...DEFAULT_SETTINGS, ...(o.settings || {}) },
    pagecontents: o.pc || [],
    chromeSettings: o.cs || null,
  };
}
export async function dumpAll() {
  const all = await L.get(null);
  const marks = [];
  for (const [k, v] of Object.entries(all)) if (k.startsWith('p:')) marks.push(...v);
  return {
    marks,
    bookmarks: all.bm || {},
    tomb: all.tomb || {},
    settings: { ...DEFAULT_SETTINGS, ...(all.settings || {}) },
    pagecontents: all.pc || [],
    chromeSettings: all.cs || null,
  };
}

export async function setSettings(patch) {
  return locked(async () => {
    const { settings } = await getMeta();
    const s = { ...settings, ...patch, ts: Date.now() };
    await L.set({ settings: s });
    return s;
  });
}

export async function ensureBookmark(url, info = {}) {
  const key = urlKey(url);
  const { bookmarks } = await getMeta();
  let bm = bookmarks[key];
  if (!bm) {
    let origin = '';
    try { origin = new URL(url).hostname; } catch {}
    bm = {
      createdAt: Date.now(), updatedAt: 0, url: cleanUrl(url), tags: [], title: info.title || '',
      origin, language: info.language || '', permission: 'PRIVATE', type: 'normal', isStarred: false,
      meta: { title: info.title || '', description: info.description || '', url: cleanUrl(url), favicon: info.favicon || '' },
      canonicalLink: info.canonical || null, _id: newId(), _objectStore: 'bookmarks',
    };
    bookmarks[key] = bm;
    await L.set({ bm: bookmarks });
  } else if (info.title && !bm.title) {
    bm.title = info.title; bm.meta = { ...(bm.meta || {}), title: info.title };
    await L.set({ bm: bookmarks });
  }
  return bm;
}

export function addMark(rec) {
  return locked(async () => {
    const key = urlKey(rec.url);
    const arr = await getPage(key);
    arr.push(rec);
    await setPage(key, arr);
    return rec;
  });
}

const EDITABLE = new Set(['c', 'n', 't', 'q', 'tg', 's', 'e', 'p', 'x', 'pos']);  // nh stays; export re-derives it when n changes
export function updateMark(url, id, patch, { bump = true } = {}) {
  return locked(async () => {
    const key = urlKey(url);
    const arr = await getPage(key);
    const m = arr.find(r => r.id === id);
    if (!m) return null;
    for (const [k, v] of Object.entries(patch)) {
      if (!EDITABLE.has(k)) continue;
      if (v === '' || v == null || (Array.isArray(v) && !v.length && k === 'tg')) delete m[k]; else m[k] = v;
    }
    if (patch.t || patch.q) { delete m.tr; delete m.th; delete m.tt; delete m.ln; }
    if (m.q != null && m.q === m.t) delete m.q;
    if (bump) m.ua = Date.now();
    await setPage(key, arr);
    return m;
  });
}

export function deleteMark(url, id) {
  return locked(async () => {
    const key = urlKey(url);
    const arr = await getPage(key);
    const next = arr.filter(r => r.id !== id);
    await setPage(key, next);
    const { tomb } = await getMeta();
    tomb[id] = Date.now();
    await L.set({ tomb });
    return arr.length !== next.length;
  });
}

// ---------- merge (used by import + sync) ----------
// incoming: { marks: [...compact], bookmarks: {key: bm} | [bm], tomb: {} , settings }
export function mergeIn(incoming, { source = 'import' } = {}) {
  return locked(async () => {
    const all = await L.get(null);
    const pages = {};
    const byId = new Map();
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith('p:')) continue;
      pages[k] = v;
      for (const r of v) byId.set(r.id, { r, k });
    }
    const tomb = { ...(all.tomb || {}) };
    for (const [id, ts] of Object.entries(incoming.tomb || {})) tomb[id] = Math.max(tomb[id] || 0, ts);

    const changed = new Set();
    let added = 0, updated = 0, removed = 0;
    for (const r of incoming.marks || []) {
      if (!r || !r.id || !r.url) continue;
      if ((tomb[r.id] || 0) >= rev(r)) continue;
      const hit = byId.get(r.id);
      if (!hit) {
        const k = pk(urlKey(r.url));
        (pages[k] = pages[k] || []).push(r);
        byId.set(r.id, { r, k });
        changed.add(k); added++;
      } else if (rev(r) > rev(hit.r) || (hit.r.tr && !r.tr && rev(r) >= rev(hit.r))) {
        let next = r;
        // never replace full local text with a sync-truncated copy
        if (r.tr && !hit.r.tr) {
          next = { ...r, t: hit.r.t };
          if (hit.r.q != null) next.q = hit.r.q;
          delete next.tr; delete next.th; delete next.tt; delete next.ln;
        }
        if (hit.r.ex && !next.ex) next.ex = hit.r.ex;
        if (hit.r.pos && !next.pos) next.pos = hit.r.pos;
        const arr = pages[hit.k];
        arr[arr.indexOf(hit.r)] = next;
        hit.r = next;
        changed.add(hit.k); updated++;
      }
    }
    // apply tombstones
    for (const [k, arr] of Object.entries(pages)) {
      const next = arr.filter(r => !((tomb[r.id] || 0) >= rev(r)));
      if (next.length !== arr.length) { removed += arr.length - next.length; pages[k] = next; changed.add(k); }
    }
    // prune tombstones older than 120 days
    const cutoff = Date.now() - 120 * 864e5;
    for (const [id, ts] of Object.entries(tomb)) if (ts < cutoff) delete tomb[id];

    const bm = { ...(all.bm || {}) };
    const inBm = Array.isArray(incoming.bookmarks) ? incoming.bookmarks : Object.values(incoming.bookmarks || {});
    for (const b of inBm) {
      if (!b || !b.url) continue;
      const k = urlKey(b.url);
      if (!bm[k]) bm[k] = b;
      else if (source === 'import' && (b.updatedAt || b.createdAt) > (bm[k].updatedAt || bm[k].createdAt)) bm[k] = { ...bm[k], ...b };
    }

    const write = { tomb, bm };
    const del = [];
    for (const k of changed) {
      if (pages[k].length) write[k] = pages[k]; else del.push(k);
    }
    if (incoming.settings) {
      const cur = { ...DEFAULT_SETTINGS, ...(all.settings || {}) };
      if ((incoming.settings.ts || 0) > (cur.ts || 0)) write.settings = { ...cur, ...incoming.settings };
    }
    if (incoming.pagecontents) {
      const pc = all.pc || [];
      const have = new Set(pc.map(p => p._id));
      for (const p of incoming.pagecontents) if (!have.has(p._id)) pc.push(p);
      write.pc = pc;
    }
    if (incoming.chromeSettings) write.cs = incoming.chromeSettings;
    await L.set(write);
    if (del.length) await L.remove(del);
    return { added, updated, removed, changedUrls: [...changed].map(k => k.slice(2)) };
  });
}

// ---------- legacy (webhighlights) format ----------
const KNOWN_MARK = new Set(['createdAt', 'updatedAt', 'modifiedAt', 'url', 'tags', 'text', 'color', 'highlightSource',
  'domElementOffsetTop', 'domElementOffsetLeft', '_bookmark', '_id', '_objectStore', 'comment', 'note', 'notes', 'anchor', 'frameUrl']);

// The old tool stores comments as HTML in `notes` (e.g. "<p>text</p>").
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function notesToText(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>\s*/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e.toLowerCase()] ?? m))
    .replace(/\n{3,}/g, '\n\n').trim();
}
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function textToNotes(text) {
  return String(text).split(/\n/).map(l => `<p>${esc(l)}</p>`).join('');
}
function setNoteFrom(r, m) {
  if (typeof m.notes === 'string' && m.notes.trim()) {
    const t = notesToText(m.notes);
    if (t) { r.n = t; r.nh = m.notes; }
  } else {
    const note = m.comment ?? m.note;
    if (note) r.n = String(note);
  }
}
const KNOWN_HS = new Set(['startMeta', 'endMeta', 'text', 'id', '__isHighlightSource']);
const DEFAULT_EX = { type: 'normal', mediaType: 'blockquote' };

const metaArr = m => (m && m.parentTagName != null) ? [m.parentTagName, m.parentIndex | 0, m.textOffset | 0] : undefined;
const metaObj = a => a ? { parentTagName: a[0], parentIndex: a[1], textOffset: a[2] } : undefined;

export function fromLegacyMark(m) {
  const hs = m.highlightSource || {};
  const r = {
    id: m._id || newId(), hid: hs.id || uuid(), url: m.url,
    t: m.text ?? hs.text ?? '', c: m.color || PALETTE[0], ca: m.createdAt || Date.now(), ua: m.updatedAt || 0,
  };
  if (hs.text != null && hs.text !== r.t) r.q = hs.text;
  const s = metaArr(hs.startMeta), e = metaArr(hs.endMeta);
  if (s) r.s = s;
  if (e) r.e = e;
  if (m.modifiedAt) r.mo = m.modifiedAt;
  setNoteFrom(r, m);
  if (Array.isArray(m.tags) && m.tags.length) r.tg = m.tags;
  if (m._bookmark) r.b = m._bookmark;
  if (m.domElementOffsetTop != null) r.pos = [m.domElementOffsetTop, m.domElementOffsetLeft ?? 0];
  if (m.anchor) { if (m.anchor.prefix) r.p = m.anchor.prefix; if (m.anchor.suffix) r.x = m.anchor.suffix; }
  if (m.frameUrl) r.f = m.frameUrl;
  const ex = {};
  for (const [k, v] of Object.entries(m)) {
    if (KNOWN_MARK.has(k)) continue;
    if (k in DEFAULT_EX && DEFAULT_EX[k] === v) continue;
    ex[k] = v;
  }
  const hx = {};
  for (const [k, v] of Object.entries(hs)) if (!KNOWN_HS.has(k)) hx[k] = v;
  if (Object.keys(hx).length) ex.__hs = hx;
  if (Object.keys(ex).length) r.ex = ex;
  return r;
}

export function toLegacyMark(r) {
  const ex = { ...(r.ex || {}) };
  const hx = ex.__hs || {};
  delete ex.__hs;
  const m = {
    createdAt: r.ca, updatedAt: r.ua || 0, url: r.url, tags: r.tg || [], text: r.t,
    type: 'normal', mediaType: 'blockquote', color: r.c,
    highlightSource: {
      startMeta: metaObj(r.s), endMeta: metaObj(r.e), text: r.q ?? r.t, id: r.hid, __isHighlightSource: {}, ...hx,
    },
  };
  if (r.pos) { m.domElementOffsetTop = r.pos[0]; m.domElementOffsetLeft = r.pos[1]; }
  if (r.b) m._bookmark = r.b;
  if (r.mo) m.modifiedAt = r.mo;
  // written in the old tool's own field so it shows the comment too
  if (r.n) m.notes = (r.nh && notesToText(r.nh) === r.n) ? r.nh : textToNotes(r.n);
  if (r.p || r.x) m.anchor = { prefix: r.p || '', suffix: r.x || '' };
  if (r.f) m.frameUrl = r.f;
  Object.assign(m, ex);
  m._id = r.id;
  m._objectStore = 'marks';
  return m;
}

export function parseLegacy(json) {
  const o = typeof json === 'string' ? JSON.parse(json) : json;
  if (!o || !Array.isArray(o.marks)) throw new Error('Not a highlights backup: missing "marks" array');
  const marks = o.marks.filter(m => m && m.url).map(fromLegacyMark);
  const bookmarks = (o.bookmarks || []).filter(b => b && b.url);
  // link marks to bookmarks when the backup lacks _bookmark
  const bmByUrl = new Map(bookmarks.map(b => [urlKey(b.url), b]));
  for (const m of marks) if (!m.b) { const b = bmByUrl.get(urlKey(m.url)); if (b) m.b = b._id; }
  return { marks, bookmarks, pagecontents: o.pagecontents || [], chromeSettings: o.chromeSettings || null };
}

export async function exportLegacy() {
  const d = await dumpAll();
  const cs = {
    ...(d.chromeSettings || { _id: newId(), createdAt: Date.now(), updatedAt: 0, _objectStore: 'chromesettings' }),
    showMarkerPopup: d.settings.showToolbar, defaultHighlightColor: d.settings.defaultColor,
  };
  const marks = d.marks.slice().sort((a, b) => a.ca - b.ca).map(toLegacyMark);
  return { marks, bookmarks: Object.values(d.bookmarks), chromeSettings: cs, pagecontents: d.pagecontents, aichats: [] };
}

// One-time fix-up: records imported before `notes` was understood kept it in `ex.notes`.
export function migrateNotes() {
  return locked(async () => {
    const all = await L.get(null);
    const write = {};
    let fixed = 0;
    for (const [k, arr] of Object.entries(all)) {
      if (!k.startsWith('p:')) continue;
      let touched = false;
      for (const r of arr) {
        if (!r.ex || !('notes' in r.ex)) continue;
        if (!r.n) setNoteFrom(r, { notes: r.ex.notes });
        else if (typeof r.ex.notes === 'string') r.nh = r.ex.notes;
        delete r.ex.notes;
        if (!Object.keys(r.ex).length) delete r.ex;
        touched = true; fixed++;
      }
      if (touched) write[k] = arr;
    }
    if (fixed) await L.set(write);
    return fixed;
  });
}
