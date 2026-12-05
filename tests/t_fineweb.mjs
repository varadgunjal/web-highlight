import { launch } from './lib.mjs';
const URL_ = 'https://huggingface.co/spaces/HuggingFaceFW/blogpost-fineweb-v1';
const { ctx, sw } = await launch();
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', e => errs.push(e.message));
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(7000);
const frame = () => page.frames().find(f => f.url().includes('static.hf.space'));
let f = frame();
const info = await f.evaluate(() => ({ dmath: document.querySelectorAll('d-math').length, sample: document.querySelector('d-math')?.shadowRoot?.textContent.slice(0, 80) }));
console.log('d-math', JSON.stringify(info));

// drag-select: find text in frame, return coordinates in frame viewport
async function dragSelect(f, findFn, arg) {
  const pts = await f.evaluate(findFn, arg);
  if (!pts) throw new Error('target not found');
  const iframeBox = await (await f.frameElement()).boundingBox();
  const x1 = iframeBox.x + pts.x1, y1 = iframeBox.y + pts.y1, x2 = iframeBox.x + pts.x2, y2 = iframeBox.y + pts.y2;
  await page.mouse.move(x1, y1); await page.mouse.down();
  await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 5 }); await page.mouse.move(x2, y2, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  return pts;
}
// scroll to + locate a phrase in a light-DOM text node
const findPhrase = (phrase) => {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n; while ((n = w.nextNode())) { const i = n.data.indexOf(phrase); if (i >= 0) {
    n.parentElement.scrollIntoView({ block: 'center' });
    const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1); const a = r.getBoundingClientRect();
    r.setStart(n, i + phrase.length - 1); r.setEnd(n, i + phrase.length); const b = r.getBoundingClientRect();
    return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
  } } return null;
};
const P1 = 'The performance of a large language model (LLM) depends heavily on the quality and size of its pretraining dataset';
let pts = await dragSelect(f, findPhrase, P1).catch(async e => { console.log('P1 missing; first para:', await f.evaluate(() => document.querySelector('d-article p')?.textContent.slice(0, 200))); throw e; });
console.log('selection:', JSON.stringify(await f.evaluate(() => getSelection().toString().slice(0, 80))));
const tbVisible = await f.locator('web-highlight-ui .tb').isVisible();
console.log('toolbar visible', tbVisible);
await f.locator('web-highlight-ui .tb .sw').nth(1).click();
await page.waitForTimeout(500);
const hls = () => f.evaluate(() => [...CSS.highlights].map(([k, h]) => [k, h.size, [...h].map(r => r.toString().slice(0, 50))]));
console.log('highlights after #1', JSON.stringify(await hls()));

// selection spanning an inline citation (d-cite renders inside a shadow root)
const findMath = () => {
  const ms = [...document.querySelectorAll('d-cite')].filter(m => m.previousSibling && m.previousSibling.nodeType === 3 && m.previousSibling.data.length > 15 && m.nextSibling && m.nextSibling.nodeType === 3 && m.nextSibling.data.length > 12 && m.getBoundingClientRect().width > 0);
  const m = ms[1] || ms[0]; if (!m) return null;
  m.scrollIntoView({ block: 'center' });
  const prev = m.previousSibling, next = m.nextSibling;
  const r = document.createRange();
  r.setStart(prev, prev.data.length - 12); r.setEnd(prev, prev.data.length - 11); const a = r.getBoundingClientRect();
  const k = 10; r.setStart(next, k - 1); r.setEnd(next, k); const b = r.getBoundingClientRect();
  return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2, src: m.shadowRoot.textContent.trim().slice(0,40), prev: prev.data.slice(-12), next: next.data.slice(0, k) };
};
pts = await dragSelect(f, findMath);
console.log('cite target', JSON.stringify({ src: pts.src, prev: pts.prev, next: pts.next }));
console.log('selection:', JSON.stringify(await f.evaluate(() => getSelection().toString())));
await f.locator('web-highlight-ui .tb .note').click();      // highlight + comment
await page.waitForTimeout(400);
console.log('popover visible', await f.locator('web-highlight-ui .pop').isVisible());
await f.locator('web-highlight-ui .pop textarea').fill('Formula check: $x^2$ ∑ ≤ ∞ — unicode & LaTeX 🙂');
await f.locator('web-highlight-ui .pop .save').click();
await page.waitForTimeout(800);
console.log('highlights after #2', JSON.stringify(await hls()));
const stored = await sw.evaluate(async () => { const o = await chrome.storage.local.get(null); return Object.entries(o).filter(([k]) => k.startsWith('p:')); });
console.log('stored', JSON.stringify(stored, null, 1).slice(0, 2500));
await page.screenshot({ path: (process.env.WH_OUT || '/tmp') + '/fineweb1.png' });

// reload and verify re-anchoring
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(9000);
f = frame();
console.log('after reload', JSON.stringify(await hls()));
console.log('badges', await f.locator('web-highlight-ui .badge').count());
// scroll to the math highlight and screenshot
await f.evaluate(() => { const h = CSS.highlights.get('wh-note'); const r = h && [...h][0]; r && (r.startContainer.parentElement || r.startContainer).scrollIntoView({ block: 'center' }); });
await page.waitForTimeout(600);
await page.screenshot({ path: (process.env.WH_OUT || '/tmp') + '/fineweb2.png' });
// sync payload check
console.log('sync', JSON.stringify(await sw.evaluate(async () => { const o = await chrome.storage.sync.get(null); return { keys: Object.keys(o), meta: o.wh_meta }; })));
console.log('page errors', errs.slice(0, 5));
await ctx.close();
