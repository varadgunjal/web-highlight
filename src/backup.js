// Automatic backup to ONE gzip-compressed file in a folder the user picks once (File System Access API):
//   <chosen folder>/webhighlights-backup.json.gz  — overwritten ~30 s after any change.
// It is the same JSON as "Export backup", gzipped (~5-8x smaller); the dashboard imports it directly.
// createWritable() writes to a temporary swap file and replaces the target only on close(),
// so the file is never left half-written. The folder handle lives in IndexedDB; per-device
// state lives in chrome.storage.local under "backup".
import * as S from './store.js';

const ALARM = 'wh-backup';
export const FILE = 'webhighlights-backup.json.gz';
const DEFAULTS = { enabled: true, last: 0, hash: '', folder: '', error: '', needsPermission: false };

// ---------- folder handle (IndexedDB) ----------
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('wh-backup', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
  });
}
export const getFolder = () => idb('readonly', s => s.get('dir'));
export const setFolder = h => idb('readwrite', s => s.put(h, 'dir'));

// ---------- state ----------
export async function getState() {
  const o = await chrome.storage.local.get('backup');
  return { ...DEFAULTS, ...(o.backup || {}) };
}
async function setState(patch) {
  const s = { ...(await getState()), ...patch };
  await chrome.storage.local.set({ backup: s });
  try { await chrome.action.setBadgeText({ text: s.enabled && (s.needsPermission || s.error) ? '!' : '' }); } catch (_) {}
  try { await chrome.action.setBadgeBackgroundColor({ color: '#d9822b' }); } catch (_) {}
  return s;
}

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + str.length.toString(36);
}

// ---------- scheduling ----------
export const isAlarm = a => a.name === ALARM;
export function soon() { chrome.alarms.create(ALARM, { delayInMinutes: 0.5 }); }   // debounced: re-creating resets it
export function isDataKey(k) { return k.startsWith('p:') || k === 'bm' || k === 'tomb'; }

// ---------- write ----------
export async function run({ force = false } = {}) {
  const st = await getState();
  if (!st.enabled && !force) return { skipped: 'disabled' };
  const dir = await getFolder();
  if (!dir) return { skipped: 'no folder chosen' };
  if ((await dir.queryPermission({ mode: 'readwrite' })) !== 'granted') {
    await setState({ needsPermission: true });
    return { error: 'Chrome needs you to re-allow access to the backup folder' };
  }
  const data = await S.exportLegacy();
  const json = JSON.stringify(data);
  const h = hash(json);
  if (!force && h === st.hash) return { skipped: 'unchanged' };
  try {
    const file = await dir.getFileHandle(FILE, { create: true });
    const gz = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
    const w = await file.createWritable();
    await gz.pipeTo(w);   // closes the writable, which atomically replaces the old file
  } catch (e) {
    const msg = String(e && e.message || e);
    await setState({ error: msg });
    return { error: msg };
  }
  const size = (await (await dir.getFileHandle(FILE)).getFile()).size;
  await setState({ last: Date.now(), hash: h, error: '', needsPermission: false, folder: dir.name, size, rawSize: json.length });
  return { ok: true, file: `${dir.name}/${FILE}`, count: data.marks.length, size, rawSize: json.length };
}

export async function configure(patch) {
  const p = {};
  if ('enabled' in patch) p.enabled = !!patch.enabled;
  if ('folder' in patch) { p.folder = String(patch.folder); p.needsPermission = false; p.error = ''; p.hash = ''; }
  if ('needsPermission' in patch) p.needsPermission = !!patch.needsPermission;
  return setState(p);
}
