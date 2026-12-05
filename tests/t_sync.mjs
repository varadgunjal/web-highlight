import { launch } from './lib.mjs';
import fs from 'node:fs';
const SC = process.env.WH_OUT || '/tmp';
const FIXTURE = new URL('./fixtures/stress.html', import.meta.url).pathname;
const BACKUP = process.env.WH_BACKUP; // path to a webhighlights backup JSON
const URL_ = 'https://example.com/wh-test/';
const route = ctx => ctx.route(URL_ + '**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: fs.readFileSync(FIXTURE, 'utf8') }));
const A = await launch(), B = await launch();
await route(A.ctx); await route(B.ctx);
const dashA = await A.ctx.newPage(); await dashA.goto(`chrome-extension://${A.extId}/pages/dashboard.html`);
const dashB = await B.ctx.newPage(); await dashB.goto(`chrome-extension://${B.extId}/pages/dashboard.html`);
const msg = (d, m) => d.evaluate(m => chrome.runtime.sendMessage(m), m);
const syncCopy = async (from, to) => { const items = await from.sw.evaluate(() => chrome.storage.sync.get(null)); await to.sw.evaluate(async items => { await chrome.storage.sync.clear(); await chrome.storage.sync.set(items); }, items); };

// Device A: import the real backup + create a highlight with a comment via the UI
await dashA.setInputFiles('#file', BACKUP);
await dashA.waitForTimeout(1000);
const pA = await A.ctx.newPage();
await pA.goto(URL_, { waitUntil: 'load' }); await pA.waitForTimeout(2500);
const box = await pA.evaluate(() => { const p = document.getElementById('mj2'); p.scrollIntoView({ block: 'center' }); const t = p.firstChild; const r = document.createRange(); r.setStart(t, 4); r.setEnd(t, 24); const b = r.getBoundingClientRect(); return { x1: b.left + 1, y: b.top + b.height / 2, x2: b.right - 1 }; });
await pA.mouse.move(box.x1, box.y); await pA.mouse.down(); await pA.mouse.move(box.x2, box.y, { steps: 6 }); await pA.mouse.up();
await pA.waitForTimeout(200);
await pA.locator('web-highlight-ui .tb .note').click();
await pA.locator('web-highlight-ui .pop textarea').fill('note from device A');
await pA.keyboard.press('Meta+Enter');
await pA.waitForTimeout(300);
// click the highlight → popover → recolor
await pA.mouse.click((box.x1 + box.x2) / 2, box.y);
await pA.waitForTimeout(200);
console.log('popover on click:', await pA.locator('web-highlight-ui .pop').isVisible(), 'comment shown:', await pA.locator('web-highlight-ui .pop textarea').inputValue());
await pA.locator('web-highlight-ui .pop .sw').nth(2).click();
await pA.locator('web-highlight-ui .pop .save').click();
await pA.waitForTimeout(3500);   // debounced push
const metaA = await A.sw.evaluate(async () => (await chrome.storage.sync.get('wh_meta')).wh_meta);
console.log('A pushed:', JSON.stringify(metaA));

// Device B receives A's sync data
await syncCopy(A, B);
await dashB.waitForTimeout(2500);
const statsB = await msg(dashB, { type: 'allData' });
const mine = statsB.marks.find(m => m.url === URL_);
console.log('B after sync:', statsB.marks.length, 'marks; test-page mark:', JSON.stringify(mine && { t: mine.t, n: mine.n, c: mine.c }));
const pB = await B.ctx.newPage();
await pB.goto(URL_, { waitUntil: 'load' }); await pB.waitForTimeout(3000);
console.log('B renders highlight:', JSON.stringify(await pB.evaluate(() => [...CSS.highlights].filter(([, h]) => h.size).map(([k, h]) => [k, [...h].map(r => r.toString())]))));
console.log('B badge:', await pB.locator('web-highlight-ui .badge').count());

// B deletes it; A should drop it after sync
await msg(dashB, { type: 'deleteMark', url: URL_, id: mine.id });
await dashB.waitForTimeout(3500);
await syncCopy(B, A);
await pA.waitForTimeout(3000);
const leftA = (await msg(dashA, { type: 'allData' })).marks.filter(m => m.url === URL_).length;
console.log('A after B deleted:', leftA, 'marks on test page; highlights painted:', await pA.evaluate(() => [...CSS.highlights].reduce((n, [, h]) => n + h.size, 0)));

// Over-quota: 1200 long synthetic marks on A → payload must truncate and still fit
const big = [];
const lorem = 'Large language models trained on deduplicated, filtered web data generalize better; ';
for (let i = 0; i < 1200; i++) big.push({ _id: 'f' + String(i).padStart(23, '0'), url: 'https://example.org/p' + (i % 40), text: `#${i} ` + Array.from({length: 40 + (i % 30)}, () => Math.random().toString(36).slice(2, 2 + 3 + (Math.random()*6|0))).join(' '), createdAt: Date.now(), updatedAt: 0, color: '#fdffb4', highlightSource: { id: 'x' + i, text: null } });
for (const m of big) m.highlightSource.text = m.text;
await msg(dashA, { type: 'import', json: JSON.stringify({ marks: big, bookmarks: [] }) });
await dashA.waitForTimeout(5000);
const st = await msg(dashA, { type: 'stats' });
console.log('A with', 273 + 1200, 'marks → sync used', st.sync.used, 'bytes of', st.sync.quota, '| truncated:', st.sync.truncated, '| error:', JSON.stringify(st.sync.error), '| local bytes', st.local);
// truncated record round trip: put the long test-page paragraph on A, force truncation, sync to B, check B recovers full text
await dashA.evaluate(async () => { const S = await import('/src/store.js'); await S.mergeIn({ marks: [{ id: 'trunc000000000000000001', hid: 'h', url: 'https://example.com/wh-test/', t: 'Data imbalance leads to uneven model capabilities. If simply mixing according to original proportions, English will dominate overwhelmingly and minor languages will barely be learned.', c: '#ffd9a8', ca: Date.now(), ua: Date.now() }] }); });
await msg(dashA, { type: 'syncNow' });
await syncCopy(A, B);
await pB.waitForTimeout(3000);
const recB = (await msg(dashB, { type: 'pageMarks', url: URL_, tabId: 0 })).marks.find(m => m.id === 'trunc000000000000000001');
console.log('B got record truncated?', JSON.stringify(recB && { tr: recB.tr, t: recB.t.slice(0, 60) }));
await pB.reload({ waitUntil: 'load' }); await pB.waitForTimeout(3000);
const recB2 = (await msg(dashB, { type: 'pageMarks', url: URL_, tabId: 0 })).marks.find(m => m.id === 'trunc000000000000000001');
console.log('B after visiting page:', JSON.stringify(recB2 && { tr: recB2.tr || 0, len: recB2.t.length, t: recB2.t.slice(0, 60) }));
await A.ctx.close(); await B.ctx.close();
