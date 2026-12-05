const $ = s => document.querySelector(s);
const send = m => chrome.runtime.sendMessage(m);

$('#dash').onclick = () => chrome.runtime.openOptionsPage();
$('#bkLink').onclick = e => { e.preventDefault(); chrome.tabs.create({ url: chrome.runtime.getURL('pages/dashboard.html#backup') }); };
send({ type: 'backupState' }).then(r => {
  const b = r && r.backup;
  if (!b || !b.enabled) return;
  if (!b.folder) $('#bk').hidden = false;
  else if (b.needsPermission || b.error) { $('#bkLink').textContent = 'Backups paused — click to resume'; $('#bk').hidden = false; }
});

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const list = $('#list');
  if (!tab || !/^https?:|^file:/.test(tab.url || '')) { list.append(el('div', 'empty muted', 'Highlights are not available on this page.')); return; }
  const { marks, anchored } = await send({ type: 'pageMarks', url: tab.url, tabId: tab.id });
  const found = marks.filter(m => m.id in anchored).length;
  $('#count').textContent = marks.length ? `${found}/${marks.length} on page` : '';
  if (!marks.length) { list.append(el('div', 'empty muted', 'Select text on the page to highlight it.')); return; }
  marks.sort((a, b) => ((a.pos && a.pos[0]) || 0) - ((b.pos && b.pos[0]) || 0) || a.ca - b.ca);
  for (const m of marks) {
    const d = el('div', 'mark' + (m.id in anchored ? '' : ' orphan'));
    d.style.borderLeftColor = m.c;
    const t = (m.t || m.q || '').trim();
    d.append(el('div', 'txt', t.length > 280 ? t.slice(0, 280) + '…' : t));
    if (m.n) d.append(el('div', 'note', m.n));
    const meta = el('div', 'meta');
    meta.append(el('span', '', new Date(m.ca).toLocaleDateString()));
    if (!(m.id in anchored)) meta.append(el('span', '', 'not found on page'));
    d.append(meta);
    d.onclick = () => send({ type: 'scrollTo', tabId: tab.id, id: m.id });
    list.append(d);
  }
})();
