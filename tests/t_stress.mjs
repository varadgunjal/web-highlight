import { launch } from './lib.mjs';
import fs from 'node:fs';
const SC = process.env.WH_OUT || '/tmp';
const FIXTURE = new URL('./fixtures/stress.html', import.meta.url).pathname;
const BACKUP = process.env.WH_BACKUP; // path to a webhighlights backup JSON
const URL_ = 'https://example.com/wh-test/';
const { ctx, sw, extId } = await launch();
await ctx.route(URL_ + '**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: fs.readFileSync(FIXTURE, 'utf8') }));
const dash = await ctx.newPage();
await dash.goto(`chrome-extension://${extId}/pages/dashboard.html`);
// legacy marks from the real backup, re-pointed at the test page
const bk = JSON.parse(fs.readFileSync(BACKUP, 'utf8'));
const pick = bk.marks.filter(m => /2_1_data_acquisition/.test(m.url) && /Temperature sampling|languag|LLaMA 2|Data imbalance|Books are an important/.test(m.text));
const legacy = { marks: pick.map(m => ({ ...m, url: URL_ })), bookmarks: [] };
console.log('legacy marks used:', pick.length, pick.map(m => JSON.stringify(m.highlightSource.text.slice(0, 60))).join(' | '));
console.log('import:', JSON.stringify(await dash.evaluate(j => chrome.runtime.sendMessage({ type: 'import', json: j }), JSON.stringify(legacy))));

const page = await ctx.newPage();
const errs = []; page.on('pageerror', e => errs.push(e.message));
await page.goto(URL_, { waitUntil: 'load' });
await page.waitForFunction(() => document.querySelectorAll('mjx-container').length >= 3 && document.querySelector('.katex'), null, { timeout: 30000 });
await page.waitForTimeout(3500);
const tabId = await sw.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u)?.id, URL_);
async function report(label) {
  const r = await sw.evaluate(async k => (await chrome.storage.session.get(k))[k], 'r:' + tabId);
  const all = await dash.evaluate(async u => (await chrome.runtime.sendMessage({ type: 'pageMarks', url: u, tabId: 0 })).marks, URL_);
  const ids = r.f0 || [], meth = r.m0 || [];
  const lines = all.map(m => { const i = ids.indexOf(m.id); return `${i >= 0 ? meth[i].padEnd(4) : 'MISS'} ${JSON.stringify((m.q ?? m.t).slice(0, 70))}`; });
  console.log(`--- ${label}: ${ids.length}/${all.length} anchored\n  ` + lines.join('\n  '));
}
await report('legacy marks on load (incl. lazy content)');

async function drag(findFn, arg) {
  const p = await page.evaluate(findFn, arg);
  if (!p) throw new Error('target not found ' + arg);
  await page.mouse.move(p.x1, p.y1); await page.mouse.down();
  await page.mouse.move(p.x2, p.y2, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(250);
  return p;
}
// select from `a` (inside first text node containing it) to `b` (first text node after containing it), possibly across math
const between = ([a, b, rootSel]) => {
  const root = rootSel ? document.querySelector(rootSel) : document.body;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n, s = null, e = null;
  while ((n = w.nextNode())) { if (!s && n.data.includes(a)) s = [n, n.data.indexOf(a)]; else if (s && !e && n.data.includes(b)) { e = [n, n.data.indexOf(b) + b.length]; break; } if (s && !e && n === s[0] && n.data.indexOf(b, s[1]) > s[1]) { e = [n, n.data.indexOf(b, s[1]) + b.length]; break; } }
  if (!s || !e) return null;
  s[0].parentElement.scrollIntoView({ block: 'center' });
  const r = document.createRange(); r.setStart(s[0], s[1]); r.setEnd(s[0], s[1] + 1); const A = r.getBoundingClientRect();
  r.setStart(e[0], e[1] - 1); r.setEnd(e[0], e[1]); const B = r.getBoundingClientRect();
  return { x1: A.left + 1, y1: A.top + A.height / 2, x2: B.right - 1, y2: B.top + B.height / 2 };
};
const cases = [
  ['KaTeX inline+display', ['rule of thumb', 'fitted constants', '#katex']],
  ['MathJax fraction', ['softmax with temperature', 'sharpens the']],
  ['Symbols/emoji/CJK/RTL', ['Unicode:', 'combining é ñ']],
  ['Across shadow DOM', ['Before the card', 'After the card']],
  ['Re-render target', ['This paragraph is re-rendered', 'identical text']],
];
for (const [label, arg] of cases) {
  await drag(between, arg);
  const sel = await page.evaluate(() => getSelection().toString());
  await page.locator('web-highlight-ui .tb .sw').nth(cases.findIndex(c => c[0] === label) % 5).click();
  await page.waitForTimeout(300);
  console.log(`new: ${label} | selection ${JSON.stringify(sel.slice(0, 90))}`);
}
await page.waitForTimeout(500);
await report('after creating new highlights');
await page.click('#rerender');
await page.waitForTimeout(1500);
await report('after framework re-render');
await page.evaluate(() => window.scrollTo(0, 0));
await page.screenshot({ path: SC + '/stress-1.png', fullPage: true });
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => document.querySelectorAll('mjx-container').length >= 3 && document.querySelector('.katex'), null, { timeout: 30000 });
await page.waitForTimeout(3500);
await report('after reload');
await page.screenshot({ path: SC + '/stress-2.png', fullPage: true });
console.log('page errors:', errs);
await ctx.close();
