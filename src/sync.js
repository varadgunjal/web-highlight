// Cross-device sync through chrome.storage.sync (follows the signed-in Chrome profile).
//
// chrome.storage.sync allows ~100 KB total and 8 KB per item, so the whole dataset is
// serialized compactly, deflate-compressed, base64-encoded and split into <=8 KB chunks:
//   wh_meta = { ver, n, hash, ts, dev, bytes, truncated }
//   wh_0 .. wh_{n-1} = "<ver>|<base64 slice>"
// If the compressed payload would exceed the budget, the longest highlight texts are
// truncated to a head/tail fingerprint in the synced copy only (full text stays local and
// is recovered from the page when the highlight re-anchors on another device).
import * as S from './store.js';

const SY = chrome.storage.sync;
const CHUNK = 7800;
const BUDGET = 94000;
const META = 'wh_meta';

let pushTimer = null;
let pulling = false;
export const status = { lastPush: 0, lastPull: 0, bytes: 0, truncated: 0, dropped: 0, error: '' };

async function deviceId() {
  const o = await chrome.storage.local.get('device');
  if (o.device) return o.device;
  const d = S.uuid();
  await chrome.storage.local.set({ device: d });
  return d;
}

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + str.length.toString(36);
}

async function deflate(str) {
  const cs = new Blob([str]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const buf = new Uint8Array(await new Response(cs).arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function inflate(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  const ds = new Blob([buf]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return await new Response(ds).text();
}

const STRIP = c => c <= 32 || c === 0xa0 || c === 0xad || (c >= 0x2000 && c <= 0x200d) || c === 0x2028 || c === 0x2029 ||
  c === 0x202f || c === 0x205f || c === 0x2060 || c === 0x3000 || c === 0xfeff;
function norm(s) { let o = ''; for (let i = 0; i < s.length; i++) if (!STRIP(s.charCodeAt(i))) o += s[i]; return o; }

// Replace the quote with a fingerprint (normalized head/tail + length). Enough to re-anchor;
// the receiving device restores the full text from the page itself.
function truncate(r) {
  const full = norm(r.q ?? r.t);
  if (full.length <= 90 || r.tr) return false;
  r.th = full.slice(0, 28); r.tt = full.slice(-28); r.ln = full.length; r.tr = 1;
  r.t = r.t.slice(0, 36).trimEnd() + ' … ' + r.t.slice(-24).trimStart();
  delete r.q;
  if (r.p) r.p = r.p.slice(-16);
  if (r.x) r.x = r.x.slice(0, 16);
  return true;
}

export async function buildPayload() {
  const d = await S.dumpAll();
  const marks = d.marks.map(r => { const o = { ...r }; delete o.ex; delete o.pos; return o; });
  const bookmarks = Object.values(d.bookmarks).map(b => ({ url: b.url, title: b.title, _id: b._id, createdAt: b.createdAt, origin: b.origin }));
  const obj = { v: 1, marks, bookmarks, tomb: d.tomb, settings: d.settings };
  let json = JSON.stringify(obj);
  let b64 = await deflate(json);
  let truncated = 0;
  if (b64.length > BUDGET) {
    const order = marks.slice().sort((a, b) => (b.q ?? b.t).length - (a.q ?? a.t).length);
    let i = 0;
    while (b64.length > BUDGET && i < order.length) {
      const step = Math.max(5, Math.ceil(order.length * 0.1));
      for (const end = Math.min(order.length, i + step); i < end; i++) if (truncate(order[i])) truncated++;
      json = JSON.stringify(obj);
      b64 = await deflate(json);
    }
  }
  let dropped = 0;
  if (b64.length > BUDGET) {
    // Still too big: sync only the most recently touched highlights. Safe because merging is
    // additive (deletions travel as tombstones), so absent records are never deleted remotely.
    const all = marks.slice().sort((a, b) => S.rev(b) - S.rev(a));
    let lo = 0, hi = all.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      obj.marks = all.slice(0, mid);
      const sz = (await deflate(JSON.stringify(obj))).length;
      if (sz <= BUDGET) lo = mid; else hi = mid - 1;
    }
    obj.marks = all.slice(0, lo);
    dropped = all.length - lo;
    json = JSON.stringify(obj);
    b64 = await deflate(json);
  }
  return { json, b64, truncated, dropped, fits: b64.length <= BUDGET, hash: hash(json) };
}

export function schedulePush(delay = 2500) {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => push().catch(e => { status.error = String(e && e.message || e); }), delay);
}

export async function push() {
  const p = await buildPayload();
  status.truncated = p.truncated;
  status.dropped = p.dropped;
  if (!p.fits) { status.error = 'Sync storage full (local copy is intact).'; return; }
  const cur = (await SY.get(META))[META];
  if (cur && cur.hash === p.hash) { status.bytes = p.b64.length; return; }
  const ver = Math.random().toString(36).slice(2, 10);
  const items = {};
  let n = 0;
  for (let i = 0; i < p.b64.length; i += CHUNK, n++) items['wh_' + n] = ver + '|' + p.b64.slice(i, i + CHUNK);
  items[META] = { ver, n, hash: p.hash, ts: Date.now(), dev: await deviceId(), bytes: p.b64.length, truncated: p.truncated };
  await SY.set(items);
  if (cur && cur.n > n) {
    const stale = [];
    for (let i = n; i < cur.n; i++) stale.push('wh_' + i);
    await SY.remove(stale);
  }
  status.lastPush = Date.now(); status.bytes = p.b64.length;
  status.error = p.dropped ? `Sync quota reached: ${p.dropped} oldest highlights stay on this device only (export a backup to move them).` : '';
}

// Returns list of changed page keys.
export async function pull() {
  if (pulling) return [];
  pulling = true;
  try {
    const meta = (await SY.get(META))[META];
    if (!meta) { schedulePush(500); return []; }
    const keys = Array.from({ length: meta.n }, (_, i) => 'wh_' + i);
    const got = await SY.get(keys);
    let b64 = '';
    for (const k of keys) {
      const v = got[k];
      if (typeof v !== 'string' || !v.startsWith(meta.ver + '|')) return []; // mid-write from another device; a later onChanged will retry
      b64 += v.slice(meta.ver.length + 1);
    }
    const remote = JSON.parse(await inflate(b64));
    const res = await S.mergeIn(remote, { source: 'sync' });
    status.lastPull = Date.now();
    // if we hold anything the remote copy lacks, push the merged state back
    const mine = await buildPayload();
    if (mine.hash !== meta.hash) schedulePush(1500);
    return res.changedUrls;
  } catch (e) {
    status.error = 'Sync read failed: ' + (e && e.message || e);
    return [];
  } finally { pulling = false; }
}

export async function isOwnChange(changes) {
  const m = changes[META] && changes[META].newValue;
  return !!(m && m.dev === await deviceId());
}

export async function usage() {
  let used = 0;
  try { used = await SY.getBytesInUse(null); } catch {}
  const meta = (await SY.get(META))[META];
  return { used, quota: SY.QUOTA_BYTES || 102400, ...status, remoteTs: meta ? meta.ts : 0, remoteTruncated: meta ? meta.truncated : 0 };
}
