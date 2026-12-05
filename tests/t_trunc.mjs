import { launch } from './lib.mjs';
import fs from 'node:fs';
const FIXTURE = new URL('./fixtures/stress.html', import.meta.url).pathname, URL_ = 'https://example.com/wh-test/';
const B = await launch();
await B.ctx.route(URL_ + '**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: fs.readFileSync(FIXTURE, 'utf8') }));
const d = await B.ctx.newPage(); await d.goto(`chrome-extension://${B.extId}/pages/dashboard.html`);
// a record exactly as sync.js truncates it (fingerprint only)
await d.evaluate(async () => { const S = await import('/src/store.js');
  const full = 'Temperature sampling is a more refined method. Set a temperature parameter T, where the sampling probability for language L is pL∝nL1/T, where nL is the original data volume for that language.';
  const n = full.replace(/\s+/g, '');
  await S.mergeIn({ marks: [{ id: 'trunc1', hid: 'h', url: 'https://example.com/wh-test/', t: full.slice(0, 36) + ' … ' + full.slice(-24), th: n.slice(0, 28), tt: n.slice(-28), ln: n.length, tr: 1, c: '#ffd9a8', ca: 1, ua: 1 }] }); });
const p = await B.ctx.newPage();
await p.goto(URL_, { waitUntil: 'load' });
await p.waitForFunction(() => document.querySelectorAll('mjx-container').length >= 3, null, { timeout: 30000 });
await p.waitForTimeout(3000);
const rec = (await d.evaluate(u => chrome.runtime.sendMessage({ type: 'pageMarks', url: u, tabId: 0 }), URL_)).marks[0];
console.log('after visit:', JSON.stringify({ tr: rec.tr || 0, ua: rec.ua, t: rec.t }));
console.log('painted:', JSON.stringify(await p.evaluate(() => [...(CSS.highlights.get('wh-o') || [])].map(r => r.toString()).join('').slice(0, 120))));
await B.ctx.close();
