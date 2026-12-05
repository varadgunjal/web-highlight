import * as S from './store.js';
import * as Sync from './sync.js';
import * as Backup from './backup.js';

// ---------- lifecycle ----------
function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'wh-highlight', title: 'Highlight selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'wh-comment', title: 'Highlight && add comment', contexts: ['selection'] });
  });
}
chrome.runtime.onInstalled.addListener(async () => {
  setupMenus();
  const fixed = await S.migrateNotes();
  if (fixed) Sync.schedulePush();
  await Sync.pull();
  Backup.soon();
  // first run (or no folder chosen yet): open the dashboard at the backup setup row
  if (!(await Backup.getFolder())) chrome.tabs.create({ url: chrome.runtime.getURL('pages/dashboard.html#backup') });
});
chrome.runtime.onStartup.addListener(async () => { await S.migrateNotes(); await Sync.pull(); Backup.soon(); });

// Automatic backup: any change to highlight data re-arms a 30 s timer, then one file is rewritten.
chrome.alarms.onAlarm.addListener(a => { if (Backup.isAlarm(a)) Backup.run(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some(Backup.isDataKey)) Backup.soon();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: 'highlightSelection', comment: info.menuItemId === 'wh-comment' },
    { frameId: info.frameId || 0 }).catch(() => {});
});

chrome.commands.onCommand.addListener(async (cmd, tab) => {
  tab = tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) return;
  // every frame checks whether it owns the current selection
  chrome.tabs.sendMessage(tab.id, { type: 'highlightSelection', comment: cmd === 'comment-selection' }).catch(() => {});
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'sync' || !changes.wh_meta) return;
  if (await Sync.isOwnChange(changes)) return;
  const changed = await Sync.pull();
  if (changed.length) notifyPages(changed);
});

// SPA navigations: tell the content scripts to reload their highlights
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) chrome.tabs.sendMessage(tabId, { type: 'urlChanged' }).catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => chrome.storage.session.remove('r:' + tabId).catch(() => {}));

async function notifyPages(keys, exceptTabId) {
  const set = new Set(keys);
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.id === exceptTabId || !t.url || !set.has(S.urlKey(t.url))) continue;
    chrome.tabs.sendMessage(t.id, { type: 'refresh' }).catch(() => {});
  }
}

function changed(url, senderTabId) {
  Sync.schedulePush();
  notifyPages([S.urlKey(url)], senderTabId);
}

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target === 'offscreen') return false;
  handle(msg, sender).then(reply, e => reply({ error: String(e && e.message || e) }));
  return true;
});

function pageOf(sender, msg) {
  return (sender.tab && sender.tab.url) || msg.pageUrl || sender.url;
}
function frameOf(sender) {
  return sender.frameId ? S.frameKey(sender.url) : null;
}

async function handle(msg, sender) {
  switch (msg.type) {
    // ---- from content scripts ----
    case 'getMarks': {
      const page = pageOf(sender, msg);
      const frame = frameOf(sender);
      const all = await S.getPage(S.urlKey(page));
      const marks = all.filter(m => frame ? m.f === frame : !m.f);
      const { settings } = await S.getMeta();
      return { marks, settings };
    }
    case 'createMark': {
      const page = pageOf(sender, msg);
      const now = Date.now();
      const info = msg.page || { title: sender.tab && sender.tab.title, favicon: sender.tab && sender.tab.favIconUrl };
      const bm = await S.ensureBookmark(page, info);
      const rec = { ...msg.mark, id: S.newId(), hid: S.uuid(), url: S.cleanUrl(page), ca: now, ua: now, b: bm._id };
      const frame = frameOf(sender);
      if (frame) rec.f = frame;
      await S.addMark(rec);
      changed(page, sender.tab && sender.tab.id);
      return { mark: rec };
    }
    case 'updateMark': {
      const m = await S.updateMark(msg.url, msg.id, msg.patch || {}, { bump: msg.bump !== false });
      if (m && msg.bump !== false) changed(msg.url, sender.tab && sender.tab.id);
      return { mark: m };
    }
    case 'deleteMark': {
      const ok = await S.deleteMark(msg.url, msg.id);
      if (ok) changed(msg.url, sender.tab && sender.tab.id);
      return { ok };
    }
    case 'anchorReport': {
      if (!sender.tab) return {};
      const k = 'r:' + sender.tab.id;
      const cur = (await chrome.storage.session.get(k))[k] || {};
      if (cur.url !== S.urlKey(sender.tab.url)) { for (const f of Object.keys(cur)) delete cur[f]; cur.url = S.urlKey(sender.tab.url); }
      cur['f' + sender.frameId] = msg.ids;
      cur['m' + sender.frameId] = msg.methods || [];
      await chrome.storage.session.set({ [k]: cur });
      return {};
    }

    // ---- from popup / dashboard ----
    case 'pageMarks': {
      const marks = await S.getPage(S.urlKey(msg.url));
      const r = (await chrome.storage.session.get('r:' + msg.tabId))['r:' + msg.tabId] || {};
      const anchored = {};
      if (r.url === S.urlKey(msg.url)) {
        for (const [f, ids] of Object.entries(r)) if (f[0] === 'f') for (const id of ids) anchored[id] = +f.slice(1);
      }
      return { marks, anchored };
    }
    case 'scrollTo': {
      const r = (await chrome.storage.session.get('r:' + msg.tabId))['r:' + msg.tabId] || {};
      let frameId = 0;
      for (const [f, ids] of Object.entries(r)) if (f[0] === 'f' && ids.includes(msg.id)) frameId = +f.slice(1);
      return chrome.tabs.sendMessage(msg.tabId, { type: 'scrollTo', id: msg.id }, { frameId }).catch(() => ({ ok: false }));
    }
    case 'allData': {
      const d = await S.dumpAll();
      return { marks: d.marks, bookmarks: d.bookmarks, settings: d.settings };
    }
    case 'settings': {
      const s = await S.setSettings(msg.patch || {});
      Sync.schedulePush();
      const tabs = await chrome.tabs.query({});
      for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'settings', settings: s }).catch(() => {});
      return { settings: s };
    }
    case 'export':
      return { json: JSON.stringify(await S.exportLegacy()) };
    case 'import': {
      const parsed = S.parseLegacy(msg.json);
      const res = await S.mergeIn(parsed, { source: 'import' });
      if (parsed.chromeSettings) {
        const { settings } = await S.getMeta();
        if (!settings.ts) {
          await S.setSettings({
            defaultColor: parsed.chromeSettings.defaultHighlightColor || settings.defaultColor,
            showToolbar: parsed.chromeSettings.showMarkerPopup !== false,
          });
        }
      }
      Sync.schedulePush(500);
      notifyPages(res.changedUrls);
      return res;
    }
    case 'backupState':
      return { backup: await Backup.getState() };
    case 'backupConfig':
      return { backup: await Backup.configure(msg.patch || {}) };
    case 'backupNow': {
      const res = await Backup.run({ force: true });
      return { ...res, backup: await Backup.getState() };
    }
    case 'stats': {
      let local = 0;
      try { local = await chrome.storage.local.getBytesInUse(null); } catch {}
      return { local, sync: await Sync.usage() };
    }
    case 'syncNow': {
      const ch = await Sync.pull();
      if (ch.length) notifyPages(ch);
      await Sync.push();
      return { sync: await Sync.usage() };
    }
    default:
      return { error: 'unknown message ' + msg.type };
  }
}
