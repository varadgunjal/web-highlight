// Generates icons/{16,32,48,128}.png — a yellow highlighter stroke on a dark rounded tile.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
function png(S) {
  const raw = Buffer.alloc((S * 4 + 1) * S);
  const r = S * 0.22;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const o = y * (S * 4 + 1) + 1 + x * 4;
    const cx = Math.min(Math.max(x + .5, r), S - r), cy = Math.min(Math.max(y + .5, r), S - r);
    const inTile = Math.hypot(x + .5 - cx, y + .5 - cy) <= r;
    let c = [0, 0, 0, 0];
    if (inTile) c = [31, 35, 40, 255];
    const u = (x + .5) / S, v = (y + .5) / S;
    if (inTile && v > 0.36 && v < 0.64 && u > 0.16 && u < 0.84) c = [253, 230, 90, 255];      // highlight band
    if (inTile && v > 0.70 && v < 0.78 && u > 0.16 && u < 0.62) c = [200, 205, 212, 255];     // text line
    raw.set(c, o);
  }
  for (let y = 0; y < S; y++) raw[y * (S * 4 + 1)] = 0;
  const ih = Buffer.alloc(13); ih.writeUInt32BE(S, 0); ih.writeUInt32BE(S, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
for (const s of [16, 32, 48, 128]) writeFileSync(new URL(`../icons/${s}.png`, import.meta.url), png(s));
