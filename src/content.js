(() => {
  'use strict';
  if (window.__webHighlightLoaded) return;
  window.__webHighlightLoaded = true;
  if (!document.documentElement || !(window.CSS && CSS.highlights && window.Highlight)) return;

  const A = window.WHAnchor;
  const IS_TOP = window === window.top;
  const PALETTE = ['#fdffb4', '#c5f5c5', '#bde3ff', '#ffcce6', '#ffd9a8'];
  const NAMED = { '#fdffb4': 'wh-y', '#c5f5c5': 'wh-g', '#bde3ff': 'wh-b', '#ffcce6': 'wh-p', '#ffd9a8': 'wh-o' };

  let settings = { showToolbar: true, defaultColor: PALETTE[0] };
  let marks = [];
  const ranges = new Map();          // id -> Range[] (one per DOM tree the highlight spans)
  const sigs = new Map();            // id -> normalized text at anchoring time (staleness check)
  const methods = {};                // id -> 'meta' | 'text' (diagnostics for the popup)
  let index = null, indexDirty = true;
  let activeId = null;
  let alive = true;

  const send = msg => new Promise(res => {
    try {
      chrome.runtime.sendMessage(msg, r => { void chrome.runtime.lastError; res(r && !r.error ? r : null); });
    } catch (_) { alive = false; res(null); }   // extension reloaded: go quiet
  });

  // shadow roots: observe them for re-renders and give them the ::highlight styles
  const seenRoots = new WeakSet();
  let sheet = null;
  function onRoot(sr) {
    if (seenRoots.has(sr)) return;
    seenRoots.add(sr);
    try { mo.observe(sr, MO_OPTS); } catch (_) {}
  }
  const styledRoots = new WeakSet();
  function styleRoot(root) {
    if (!(root instanceof ShadowRoot) || styledRoots.has(root)) return;
    styledRoots.add(root);
    try {
      if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(HL_CSS + (dynRules || '')); }
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    } catch (_) {
      const st = document.createElement('style'); st.textContent = HL_CSS + (dynRules || ''); root.appendChild(st);
    }
  }
  function getIndex() {
    if (!index || indexDirty) { index = A.buildIndex(null, onRoot); indexDirty = false; }
    return index;
  }

  // ---------- painting ----------
  const HL = new Map();
  let dynStyle = null, dynRules = '';
  const HL_CSS = `::highlight(wh-y){background-color:#fdffb4;color:#111}::highlight(wh-g){background-color:#c5f5c5;color:#111}
::highlight(wh-b){background-color:#bde3ff;color:#111}::highlight(wh-p){background-color:#ffcce6;color:#111}
::highlight(wh-o){background-color:#ffd9a8;color:#111}::highlight(wh-active){background-color:#ffb84d;color:#000}
::highlight(wh-flash){background-color:#ff9933;color:#000}
::highlight(wh-note){text-decoration:underline dotted #c27c00;text-decoration-thickness:2px;text-underline-offset:3px}`;
  function hl(name, priority = 0) {
    let h = HL.get(name);
    if (!h) { h = new Highlight(); h.priority = priority; CSS.highlights.set(name, h); HL.set(name, h); }
    return h;
  }
  function colorHL(color) {
    const c = String(color || '').toLowerCase();
    if (NAMED[c]) return hl(NAMED[c], 1);
    const safe = /^#[0-9a-f]{3,8}$/.test(c) ? c : PALETTE[0];
    const name = 'wh-x' + safe.slice(1);
    if (!HL.has(name)) {
      if (!dynStyle) { dynStyle = document.createElement('style'); (document.head || document.documentElement).appendChild(dynStyle); }
      const rule = `::highlight(${name}){background-color:${safe};color:#111}`;
      dynStyle.textContent += rule;
      dynRules += rule;
      if (sheet) try { sheet.insertRule(rule); } catch (_) {}
    }
    return hl(name, 1);
  }
  function paint() {
    for (const h of HL.values()) h.clear();
    for (const m of marks) {
      const rs = ranges.get(m.id);
      if (!rs) continue;
      for (const r of rs) {
        styleRoot(r.startContainer.getRootNode());
        colorHL(m.c).add(r);
        if (m.n) hl('wh-note', 2).add(r);
      }
    }
    const ar = activeId && ranges.get(activeId);
    if (ar) for (const r of ar) hl('wh-active', 5).add(r);
    collectMath();
    positionBadges();
  }

  // ---------- anchoring ----------
  let orphanTries = 0;
  const sigOf = rs => rs.map(r => A.normalize(r.toString())).join('');
  function valid(m) {
    const rs = ranges.get(m.id);
    if (!rs) return false;
    for (const r of rs) if (r.collapsed || !r.startContainer.isConnected || !r.endContainer.isConnected) return false;
    return sigOf(rs) === sigs.get(m.id);
  }
  function setRanges(id, rs) { ranges.set(id, rs); sigs.set(id, sigOf(rs)); }
  const rangesText = rs => rs.map(r => r.toString()).join('');
  function anchorAll() {
    let idx = null;
    for (const m of marks) {
      if (valid(m)) continue;
      ranges.delete(m.id);
      idx = idx || getIndex();
      const res = A.anchorMark(m, idx);
      if (!res) continue;
      setRanges(m.id, res.ranges);
      methods[m.id] = res.method;
      if (m.tr) {
        // record arrived truncated through sync: recover the full text from the page (local only)
        m.q = res.span ? A.rawText(idx, res.span[0], res.span[1]) : rangesText(res.ranges); m.t = m.q;
        delete m.tr; delete m.th; delete m.tt; delete m.ln;
        send({ type: 'updateMark', url: m.url, id: m.id, patch: { t: m.t }, bump: false });
      }
    }
    paint();
    report();
  }
  let reportTimer = null, lastReport = '';
  function report() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      const ids = [...ranges.keys()];
      const key = ids.join(',');
      if (key === lastReport && ids.length) return;
      lastReport = key;
      send({ type: 'anchorReport', ids, methods: ids.map(id => methods[id] || 'new') });
    }, 200);
  }

  async function load() {
    const res = await send({ type: 'getMarks', pageUrl: location.href });
    if (!res) return;
    settings = { ...settings, ...(res.settings || {}) };
    marks = res.marks || [];
    ranges.clear();
    orphanTries = 0;
    indexDirty = true;
    anchorAll();
  }

  // Re-anchor when the page mutates (SPAs, lazy-loaded content, re-rendered math)
  let checkTimer = null;
  const MO_OPTS = { childList: true, subtree: true, characterData: true };
  const mo = new MutationObserver(() => {
    indexDirty = true;
    if (checkTimer) return;
    const delay = orphanTries > 25 ? 4000 : 600;
    checkTimer = setTimeout(() => {
      checkTimer = null;
      if (!alive) return;
      if (!host.isConnected) document.documentElement.appendChild(host);
      if (!paintHost.isConnected) document.documentElement.appendChild(paintHost);
      if (marks.some(m => !valid(m))) { orphanTries++; anchorAll(); } else { collectMath(); positionBadges(); }
    }, delay);
  });

  // ---------- UI (shadow DOM, outside <body> so it never shifts legacy element indices) ----------
  const host = document.createElement('web-highlight-ui');
  host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
  const ui = host.attachShadow({ mode: 'open' });
  const swatches = PALETTE.map(c => `<button class="sw" data-color="${c}" style="background:${c}" title="Highlight"></button>`).join('');
  const ICON_NOTE = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2zm2 4v2h12V8H6zm0 4v2h8v-2H6z"/></svg>';
  ui.innerHTML = `<style>
    :host{all:initial}
    *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
    .tb,.pop{position:fixed;background:#1f2328;color:#f0f0f0;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.28);padding:6px;display:flex;gap:6px;align-items:center}
    .tb[hidden],.pop[hidden],.tip[hidden]{display:none}
    .sw{width:20px;height:20px;border-radius:50%;border:2px solid rgba(255,255,255,.25);cursor:pointer;padding:0}
    .sw:hover,.sw.on{border-color:#fff;transform:scale(1.12)}
    .ib{background:transparent;color:#f0f0f0;border:0;border-radius:6px;padding:4px 6px;cursor:pointer;display:flex;align-items:center;gap:4px;font-size:12px}
    .ib:hover{background:rgba(255,255,255,.12)}
    .sep{width:1px;height:18px;background:rgba(255,255,255,.2)}
    .pop{flex-direction:column;align-items:stretch;width:300px;padding:10px;gap:8px}
    .row{display:flex;gap:6px;align-items:center}
    .row.end{justify-content:flex-end}
    textarea{width:100%;min-height:70px;max-height:240px;resize:vertical;border-radius:6px;border:1px solid #444;background:#111418;color:#f0f0f0;padding:6px 8px;font-size:13px;line-height:1.4}
    textarea:focus{outline:2px solid #4c8dff;border-color:transparent}
    .btn{border:0;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;background:#2f353d;color:#f0f0f0}
    .btn:hover{background:#3a414b}
    .btn.primary{background:#2f6fde}.btn.primary:hover{background:#3b7cf0}
    .btn.danger{color:#ff8a80}
    .hint{font-size:11px;color:#9aa4ae;margin-right:auto}
    .badge{position:fixed;width:18px;height:18px;border-radius:50%;background:#f5a623;color:#1f2328;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.3)}
    .badge svg{width:11px;height:11px}
    .tip{position:fixed;max-width:320px;background:#1f2328;color:#f0f0f0;font-size:13px;line-height:1.4;padding:8px 10px;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.28);white-space:pre-wrap;word-break:break-word;pointer-events:none}
  </style>
  <div class="tb" hidden>${swatches}<span class="sep"></span><button class="ib note" title="Highlight and comment">${ICON_NOTE}</button></div>
  <div class="pop" hidden>
    <div class="row">${swatches}<span style="flex:1"></span><button class="ib copy" title="Copy text">Copy</button></div>
    <textarea placeholder="Add a comment…"></textarea>
    <div class="row end"><span class="hint">⌘/Ctrl+Enter to save</span><button class="btn danger del">Delete</button><button class="btn primary save">Save</button></div>
  </div>
  <div class="badges"></div>
  <div class="tip" hidden></div>`;
  // Formula renderers that draw glyphs with CSS (MathJax CHTML/SVG) have no text nodes for the
  // Highlight API to paint, so those boxes get a multiply-blended overlay instead.
  const paintHost = document.createElement('web-highlight-paint');
  paintHost.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;mix-blend-mode:multiply;';
  const paintRoot = paintHost.attachShadow({ mode: 'open' });
  paintRoot.innerHTML = '<style>div{position:fixed;border-radius:2px}</style>';
  const MATH_SEL = 'mjx-container, .MathJax_SVG, .MathJax_CHTML, svg[role="img"][aria-label]';
  const mathBoxes = new Map();   // id -> Element[]
  function collectMath() {
    mathBoxes.clear();
    for (const m of marks) {
      const rs = ranges.get(m.id);
      if (!rs) continue;
      const els = [];
      for (const r of rs) {
        let c = r.commonAncestorContainer;
        if (c.nodeType !== 1) c = c.parentElement;
        const up = c && c.closest && c.closest(MATH_SEL);
        if (up) { els.push(up); continue; }
        if (!c || !c.querySelectorAll) continue;
        for (const el of c.querySelectorAll(MATH_SEL)) if (r.intersectsNode(el) && !el.parentElement.closest(MATH_SEL)) els.push(el);
      }
      if (els.length) mathBoxes.set(m.id, els);
    }
  }
  const tb = ui.querySelector('.tb');
  const pop = ui.querySelector('.pop');
  const ta = pop.querySelector('textarea');
  const badgeBox = ui.querySelector('.badges');
  const tip = ui.querySelector('.tip');

  const inUI = e => e.composedPath().includes(host);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function inEditable(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return !!(el && el.closest && el.closest('input,textarea,[contenteditable=""],[contenteditable="true"]'));
  }
  function currentRange() {
    const s = getSelection();
    if (!s || !s.rangeCount || s.isCollapsed) return null;
    const r = s.getRangeAt(0);
    if (!r.toString().trim() && !s.toString().trim()) return null;
    if (inEditable(r.commonAncestorContainer)) return null;
    if (r.commonAncestorContainer.getRootNode({ composed: true }) !== document) return null;
    if (host.contains(r.commonAncestorContainer)) return null;
    return r;
  }

  // selection toolbar
  let tbRange = null;
  function showToolbar(r) {
    tbRange = r.cloneRange();
    const rects = r.getClientRects();
    const last = rects[rects.length - 1] || r.getBoundingClientRect();
    tb.hidden = false;
    const w = tb.offsetWidth || 170, h = tb.offsetHeight || 34;
    let top = last.bottom + 8;
    if (top + h > innerHeight - 4) top = (rects[0] || last).top - h - 8;
    tb.style.top = clamp(top, 4, innerHeight - h - 4) + 'px';
    tb.style.left = clamp(last.right - w / 2, 4, innerWidth - w - 4) + 'px';
  }
  function hideToolbar() { tb.hidden = true; tbRange = null; }

  tb.addEventListener('mousedown', e => e.preventDefault());   // keep the page selection alive
  tb.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.classList.contains('sw')) createFromSelection(b.dataset.color, false);
    else if (b.classList.contains('note')) createFromSelection(settings.defaultColor, true);
  });

  function onSelectionEnd() {
    if (!alive) return;
    const r = currentRange();
    if (!r) { hideToolbar(); return; }
    if (settings.showToolbar !== false) showToolbar(r);
  }
  document.addEventListener('mouseup', e => { if (!inUI(e) && e.button === 0) setTimeout(onSelectionEnd, 10); }, true);
  document.addEventListener('keyup', e => { if (e.shiftKey || e.key === 'Shift') setTimeout(onSelectionEnd, 10); }, true);
  document.addEventListener('mousedown', e => {
    if (inUI(e)) return;
    hideToolbar();
    if (!pop.hidden) closePopover(true);
  }, true);
  addEventListener('scroll', () => { if (!tb.hidden) hideToolbar(); }, { passive: true });

  function pageInfo() {
    const meta = n => { const el = document.querySelector(`meta[name="${n}"],meta[property="${n}"]`); return el ? el.content : ''; };
    const icon = document.querySelector('link[rel~="icon"]');
    const canon = document.querySelector('link[rel="canonical"]');
    return {
      title: document.title, language: document.documentElement.lang || '',
      description: meta('description') || meta('og:description'),
      favicon: icon ? icon.href : '', canonical: canon ? canon.href : null,
    };
  }

  let creating = false;
  async function createFromSelection(color, withComment) {
    if (creating) return;
    const sel = getSelection();
    if (!currentRange() && tbRange && sel) { sel.removeAllRanges(); sel.addRange(tbRange); }
    if (!currentRange()) return;
    creating = true;
    try {
      indexDirty = true;
      const idx = getIndex();
      const pt = A.selectionPoints(idx);
      if (!pt) return;
      const si = A.boundaryToNorm(idx, pt.sc, pt.so, true);
      const ei = A.boundaryToNorm(idx, pt.ec, pt.eo, false);
      if (si < 0 || ei <= si) return;
      const segs = A.rangesFromSpan(idx, si, ei);
      if (!segs) return;
      const s = A.toMeta(pt.light.startContainer, pt.light.startOffset, true);
      const e = A.toMeta(pt.light.endContainer, pt.light.endOffset, false);
      const quote = A.rawText(idx, si, ei);
      const text = (sel && sel.toString()) || quote;
      const ctx = A.context(idx, si, ei);
      const rect = segs[0].getBoundingClientRect();
      const rec = { t: text, c: color || settings.defaultColor, pos: [Math.round(rect.top + scrollY), Math.round(rect.left + scrollX)] };
      if (quote !== text) rec.q = quote;
      if (s) rec.s = s;
      if (e) rec.e = e;
      if (ctx.p) rec.p = ctx.p;
      if (ctx.x) rec.x = ctx.x;
      if (sel) sel.removeAllRanges();
      hideToolbar();
      const res = await send({ type: 'createMark', mark: rec, pageUrl: location.href, page: IS_TOP ? pageInfo() : null });
      if (!res || !res.mark) return;
      marks.push(res.mark);
      setRanges(res.mark.id, segs);
      paint();
      report();
      if (withComment) {
        const rs = segs[segs.length - 1].getClientRects();
        const l = rs[rs.length - 1] || rect;
        openPopover(res.mark.id, l.right, l.bottom, true);
      }
    } finally { creating = false; }
  }

  // ---------- popover for an existing highlight ----------
  function hitTest(x, y) {
    let best = null, bestArea = Infinity;
    for (const [id, rs] of ranges) for (const r of rs) {
      for (const rc of r.getClientRects()) {
        if (x >= rc.left - 1 && x <= rc.right + 1 && y >= rc.top - 1 && y <= rc.bottom + 1) {
          const area = rc.width * rc.height;
          if (area < bestArea) { bestArea = area; best = id; }
        }
      }
    }
    return best;
  }

  function openPopover(id, x, y, focus) {
    const m = marks.find(k => k.id === id);
    if (!m) return;
    activeId = id;
    pop.dataset.id = id;
    ta.value = m.n || '';
    pop.querySelectorAll('.sw').forEach(b => b.classList.toggle('on', b.dataset.color.toLowerCase() === String(m.c).toLowerCase()));
    pop.hidden = false;
    const w = pop.offsetWidth || 300, h = pop.offsetHeight || 170;
    let top = y + 10;
    if (top + h > innerHeight - 4) top = y - h - 14;
    pop.style.top = clamp(top, 4, innerHeight - h - 4) + 'px';
    pop.style.left = clamp(x - w / 2, 4, innerWidth - w - 4) + 'px';
    paint();
    if (focus) setTimeout(() => ta.focus(), 0);
  }
  function closePopover(save) {
    if (save) saveComment();
    pop.hidden = true;
    activeId = null;
    paint();
  }
  async function updateMark(m, patch) {
    Object.assign(m, patch);
    for (const k of Object.keys(patch)) if (patch[k] === '' || patch[k] == null) delete m[k];
    paint();
    const res = await send({ type: 'updateMark', url: m.url, id: m.id, patch });
    if (res && res.mark) Object.assign(m, res.mark);
  }
  function saveComment() {
    const m = marks.find(k => k.id === pop.dataset.id);
    if (!m) return;
    const v = ta.value.trim();
    if (v !== (m.n || '')) updateMark(m, { n: v });
  }

  pop.addEventListener('click', async e => {
    const b = e.target.closest('button');
    const m = marks.find(k => k.id === pop.dataset.id);
    if (!b || !m) return;
    if (b.classList.contains('sw')) {
      pop.querySelectorAll('.sw').forEach(x => x.classList.toggle('on', x === b));
      updateMark(m, { c: b.dataset.color });
    } else if (b.classList.contains('save')) {
      closePopover(true);
    } else if (b.classList.contains('del')) {
      marks = marks.filter(k => k.id !== m.id);
      ranges.delete(m.id); sigs.delete(m.id);
      closePopover(false);
      report();
      send({ type: 'deleteMark', url: m.url, id: m.id });
    } else if (b.classList.contains('copy')) {
      const rs = ranges.get(m.id);
      try { await navigator.clipboard.writeText(rs ? rangesText(rs) : m.t); b.textContent = 'Copied'; } catch (_) { b.textContent = 'Failed'; }
      setTimeout(() => { b.textContent = 'Copy'; }, 1200);
    }
  });
  ta.addEventListener('keydown', e => {
    e.stopPropagation();   // don't trigger page shortcuts while typing
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); closePopover(true); }
    if (e.key === 'Escape') closePopover(false);
  });
  ta.addEventListener('keyup', e => e.stopPropagation());
  ta.addEventListener('keypress', e => e.stopPropagation());

  document.addEventListener('click', e => {
    if (!alive || inUI(e)) return;
    const s = getSelection();
    if (s && !s.isCollapsed) return;
    const id = hitTest(e.clientX, e.clientY);
    if (id) openPopover(id, e.clientX, e.clientY, false);
  }, true);

  // ---------- comment badges ----------
  let badgeRaf = 0;
  function positionBadges() {
    if (badgeRaf) return;
    badgeRaf = requestAnimationFrame(() => {
      badgeRaf = 0;
      const want = marks.filter(m => m.n && ranges.has(m.id));
      while (badgeBox.children.length > want.length) badgeBox.lastChild.remove();
      while (badgeBox.children.length < want.length) {
        const b = document.createElement('div');
        b.className = 'badge';
        b.innerHTML = ICON_NOTE;
        badgeBox.appendChild(b);
      }
      // math overlays
      const boxes = [];
      for (const [id, els] of mathBoxes) {
        const m = marks.find(k => k.id === id);
        if (!m) continue;
        const color = id === activeId ? '#ffb84d' : m.c;
        for (const el of els) {
          if (!el.isConnected) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom < 0 || r.top > innerHeight || !r.width) continue;
          boxes.push([r, color]);
        }
      }
      const divs = paintRoot.querySelectorAll('div');
      for (let i = boxes.length; i < divs.length; i++) divs[i].remove();
      boxes.forEach(([r, color], i) => {
        const d = divs[i] || paintRoot.appendChild(document.createElement('div'));
        d.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;background:${color}`;
      });
      want.forEach((m, i) => {
        const b = badgeBox.children[i];
        const seg = ranges.get(m.id);
        const rs = seg[seg.length - 1].getClientRects();
        const l = rs[rs.length - 1];
        b.dataset.id = m.id;
        if (!l || l.bottom < 0 || l.top > innerHeight) { b.style.display = 'none'; return; }
        b.style.display = 'flex';
        b.style.left = clamp(l.right + 2, 0, innerWidth - 20) + 'px';
        b.style.top = (l.top - 10) + 'px';
      });
    });
  }
  badgeBox.addEventListener('mouseover', e => {
    const b = e.target.closest('.badge');
    const m = b && marks.find(k => k.id === b.dataset.id);
    if (!m) return;
    tip.textContent = m.n;
    tip.hidden = false;
    const r = b.getBoundingClientRect();
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = clamp(r.left - w / 2, 4, innerWidth - w - 4) + 'px';
    tip.style.top = (r.top - h - 6 < 4 ? r.bottom + 6 : r.top - h - 6) + 'px';
  });
  badgeBox.addEventListener('mouseout', () => { tip.hidden = true; });
  badgeBox.addEventListener('click', e => {
    const b = e.target.closest('.badge');
    if (!b) return;
    tip.hidden = true;
    const r = b.getBoundingClientRect();
    openPopover(b.dataset.id, r.left, r.bottom, true);
  });
  addEventListener('scroll', positionBadges, { passive: true, capture: true });
  addEventListener('resize', positionBadges, { passive: true });

  // ---------- messages from background / popup ----------
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    switch (msg.type) {
      case 'refresh':
      case 'urlChanged':
        load();
        break;
      case 'settings':
        settings = { ...settings, ...msg.settings };
        break;
      case 'highlightSelection':
        if (currentRange()) createFromSelection(settings.defaultColor, !!msg.comment);
        break;
      case 'scrollTo': {
        const rs = ranges.get(msg.id);
        if (!rs) { reply({ ok: false }); return; }
        const r0 = rs[0];
        const el = r0.startContainer.nodeType === 1 ? r0.startContainer : r0.startContainer.parentElement;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const f = hl('wh-flash', 9);
        f.clear(); for (const r of rs) f.add(r);
        setTimeout(() => f.clear(), 1600);
        reply({ ok: true });
        return;
      }
    }
    reply({ ok: true });
  });

  function start() {
    document.documentElement.appendChild(paintHost);
    document.documentElement.appendChild(host);
    if (document.body) mo.observe(document.body, MO_OPTS);
    load();
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
