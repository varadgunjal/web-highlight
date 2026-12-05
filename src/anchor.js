// Anchoring: turn stored highlights back into DOM Ranges, and serialize new selections.
//
// Text index: the page's *flat tree* (light DOM + open/closed shadow roots + slotted content,
// in rendered order), whitespace-insensitive. Hidden MathML/annotation text (KaTeX, MathJax
// assistive MML) is included, so quotes captured from the DOM always match the same way.
//
// Re-anchoring strategy, in order:
//  1. Legacy web-highlighter meta {parentTagName, parentIndex, textOffset} — exact when the
//     page is unchanged; accepted only if the range text equals the stored quote.
//  2. Quote search in the index, disambiguated by prefix/suffix context + the meta position.
//  3. Case-insensitive search, then head/tail fuzzy match (edits inside the quote, re-rendered
//     math, records truncated by sync).
// A highlight may span several DOM trees (e.g. text + a formula inside a shadow root), so it is
// painted as one Range per tree segment.
(() => {
  'use strict';
  if (window.WHAnchor) return;

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'script', 'style', 'WEB-HIGHLIGHT-UI', 'web-highlight-ui']);

  const isStrip = c => c <= 32 || c === 0xa0 || c === 0xad || (c >= 0x2000 && c <= 0x200d) || c === 0x2028 ||
    c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x2060 || c === 0x3000 || c === 0xfeff;
  // fold typographic variants so “smart” and "dumb" quotes still match
  const canon = (c, ch) => (c === 0x2018 || c === 0x2019 || c === 0x2032) ? "'" :
    (c === 0x201c || c === 0x201d || c === 0x2033) ? '"' : ch;

  function normalize(s) {
    if (!s) return '';
    const out = [];
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (!isStrip(c)) out.push(canon(c, s[i]));
    }
    return out.join('');
  }

  const openOrClosed = (globalThis.chrome && chrome.dom && chrome.dom.openOrClosedShadowRoot) || null;
  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    if (openOrClosed && el.localName.includes('-')) { try { return openOrClosed(el); } catch (_) {} }
    return null;
  }

  // Visit text nodes in flat-tree order. onRoot(shadowRoot) is called for every shadow root met.
  function walkFlat(node, onText, onRoot) {
    const t = node.nodeType;
    if (t === 3) { if (onText(node) === false) return false; return; }
    if (t === 1) {
      if (SKIP.has(node.nodeName)) return;
      if (node.localName === 'slot') {
        const as = node.assignedNodes();
        if (as.length) { for (const a of as) if (walkFlat(a, onText, onRoot) === false) return false; return; }
      }
      const sr = shadowOf(node);
      if (sr) {
        if (onRoot) onRoot(sr);
        for (let c = sr.firstChild; c; c = c.nextSibling) if (walkFlat(c, onText, onRoot) === false) return false;
        return;
      }
    } else if (t !== 9 && t !== 11) return;
    for (let c = node.firstChild; c; c = c.nextSibling) if (walkFlat(c, onText, onRoot) === false) return false;
  }

  function buildIndex(root, onRoot) {
    root = root || document.body || document.documentElement;
    const nodes = [], nodeStart = [], nodeOf = [], offOf = [], parts = [], roots = [];
    let ni = 0, len = 0;
    walkFlat(root, n => {
      const d = n.data;
      nodeStart.push(len);
      for (let i = 0; i < d.length; i++) {
        const c = d.charCodeAt(i);
        if (isStrip(c)) continue;
        parts.push(canon(c, d[i])); nodeOf.push(ni); offOf.push(i); len++;
      }
      nodes.push(n); ni++;
    }, sr => { roots.push(sr); if (onRoot) onRoot(sr); });
    const map = new Map();
    nodes.forEach((n, i) => map.set(n, i));
    return { text: parts.join(''), nodes, nodeStart, nodeOf, offOf, map, roots, _lower: undefined };
  }

  function lower(idx) {
    if (idx._lower === undefined) {
      const l = idx.text.toLowerCase();
      idx._lower = l.length === idx.text.length ? l : null;
    }
    return idx._lower;
  }

  // ---------- boundary points <-> index positions ----------
  function firstText(node, idx) {
    let hit = null;
    walkFlat(node, t => { if (idx.map.has(t)) { hit = t; return false; } });
    return hit;
  }
  function lastText(node, idx) {
    let hit = null;
    walkFlat(node, t => { if (idx.map.has(t)) hit = t; });
    return hit;
  }
  const up = n => n.parentNode || (n.host || null);

  // (container, offset) -> [indexedTextNode, offset] at/after (start) or at/before (end) the point
  function resolve(container, offset, isStart, idx) {
    if (container.nodeType === 3) {
      if (idx.map.has(container)) return [container, offset];
      offset = isStart ? 0 : 0; // skipped text (e.g. inside <style>): fall through to siblings
      const n = container;
      return climb(n, isStart, idx);
    }
    const kids = container.childNodes;
    if (isStart) {
      for (let i = offset; i < kids.length; i++) { const t = firstText(kids[i], idx); if (t) return [t, 0]; }
    } else {
      for (let i = Math.min(offset, kids.length) - 1; i >= 0; i--) { const t = lastText(kids[i], idx); if (t) return [t, t.data.length]; }
    }
    return climb(container, isStart, idx);
  }
  function climb(n, isStart, idx) {
    for (let guard = 0; n && guard < 200; guard++) {
      for (let s = isStart ? n.nextSibling : n.previousSibling; s; s = isStart ? s.nextSibling : s.previousSibling) {
        const t = isStart ? firstText(s, idx) : lastText(s, idx);
        if (t) return isStart ? [t, 0] : [t, t.data.length];
      }
      n = up(n);
    }
    return null;
  }

  // index position of a boundary point: first normalized char at/after it
  function boundaryToNorm(idx, container, offset, isStart) {
    const p = resolve(container, offset, isStart, idx);
    if (!p) return -1;
    const [node, off] = p;
    const k = idx.map.get(node);
    let c = idx.nodeStart[k];
    const d = node.data;
    for (let i = 0; i < off && i < d.length; i++) if (!isStrip(d.charCodeAt(i))) c++;
    return c;
  }

  // One Range per run of consecutive index nodes that share a DOM tree.
  function rangesFromSpan(idx, s, e) {
    if (s < 0 || e > idx.text.length || e <= s) return null;
    const k0 = idx.nodeOf[s], k1 = idx.nodeOf[e - 1];
    let endOff = idx.offOf[e - 1] + 1;
    const last = idx.nodes[k1];
    const cc = last.data.charCodeAt(endOff - 1);
    if (cc >= 0xd800 && cc <= 0xdbff && endOff < last.data.length) endOff++; // keep surrogate pairs whole
    const out = [];
    let segStart = k0, segRoot = idx.nodes[k0].getRootNode();
    const flush = (a, b) => {
      const r = document.createRange();
      r.setStart(idx.nodes[a], a === k0 ? idx.offOf[s] : 0);
      r.setEnd(idx.nodes[b], b === k1 ? endOff : idx.nodes[b].data.length);
      if (!r.collapsed) out.push(r);
    };
    for (let k = k0 + 1; k <= k1; k++) {
      const root = idx.nodes[k].getRootNode();
      if (root !== segRoot) { flush(segStart, k - 1); segStart = k; segRoot = root; }
    }
    flush(segStart, k1);
    return out.length ? out : null;
  }

  // raw (un-normalized) text of an index span, in flat-tree order
  function rawText(idx, s, e) {
    if (e <= s) return '';
    const k0 = idx.nodeOf[s], k1 = idx.nodeOf[e - 1];
    const o0 = idx.offOf[s], o1 = idx.offOf[e - 1] + 1;
    if (k0 === k1) return idx.nodes[k0].data.slice(o0, o1);
    let out = idx.nodes[k0].data.slice(o0);
    for (let k = k0 + 1; k < k1; k++) out += idx.nodes[k].data;
    return out + idx.nodes[k1].data.slice(0, o1);
  }

  // ---------- legacy meta (web-highlighter compatible) ----------
  function precedingText(parent, node) {
    let off = 0;
    const w = document.createTreeWalker(parent, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = w.nextNode())) { if (t === node) break; off += t.data.length; }
    return off;
  }
  // light-DOM boundary -> [textNode, offset]
  function lightText(container, offset, isStart) {
    if (container.nodeType === 3) return [container, offset];
    const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    const deepestLast = n => { while (n.lastChild) n = n.lastChild; return n; };
    if (isStart) {
      const ref = container.childNodes[offset];
      if (ref && ref.nodeType === 3) return [ref, 0];
      w.currentNode = ref || deepestLast(container);
      const t = w.nextNode();
      return t ? [t, 0] : null;
    }
    const ref = offset > 0 ? container.childNodes[offset - 1] : null;
    if (ref) {
      const last = deepestLast(ref);
      if (last.nodeType === 3) return [last, last.data.length];
      w.currentNode = last;
    } else w.currentNode = container;
    const t = w.previousNode();
    return t ? [t, t.data.length] : null;
  }
  function toMeta(container, offset, isStart) {
    if (!container || container.getRootNode() !== document) return null;
    const p = lightText(container, offset, isStart);
    if (!p) return null;
    const [node, off] = p;
    const parent = node.parentNode;
    if (!parent || parent.nodeType !== 1) return null;
    const tag = parent.tagName;
    const index = Array.prototype.indexOf.call(document.getElementsByTagName(tag), parent);
    if (index < 0) return null;
    return [tag, index, precedingText(parent, node) + off];
  }
  function metaPoint(meta) {
    if (!meta || meta[0] == null) return null;
    const el = document.getElementsByTagName(meta[0])[meta[1]];
    if (!el) return null;
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let rem = meta[2] | 0, t, last = null;
    while ((t = w.nextNode())) {
      if (rem <= t.data.length) return { node: t, offset: rem };
      rem -= t.data.length; last = t;
    }
    return last ? { node: last, offset: last.data.length } : { node: el, element: true };
  }

  // ---------- quote search ----------
  function commonSuffix(a, b) { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; }
  function commonPrefix(a, b) { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; }
  function score(text, s, e, m, hint) {
    let sc = 0;
    if (m.p) sc += commonSuffix(text.slice(Math.max(0, s - m.p.length), s), m.p);
    if (m.x) sc += commonPrefix(text.slice(e, e + m.x.length), m.x);
    if (hint >= 0) sc -= Math.min(30, Math.abs(s - hint) / 200);
    return sc;
  }
  function exact(text, q, m, hint) {
    const hits = [];
    let i = text.indexOf(q);
    while (i >= 0 && hits.length < 500) { hits.push(i); i = text.indexOf(q, i + 1); }
    if (!hits.length) return null;
    let best = hits[0], bs = -Infinity;
    if (hits.length > 1) for (const h of hits) { const sc = score(text, h, h + q.length, m, hint); if (sc > bs) { bs = sc; best = h; } }
    return [best, best + q.length];
  }
  function fuzzy(text, head, tail, len, m, hint) {
    if (!head || !tail) return null;
    const maxLen = Math.ceil(len * 1.35) + 40, minLen = Math.floor(len * 0.65) - 40;
    let best = null, bs = -Infinity;
    let h = text.indexOf(head), guard = 0;
    while (h >= 0 && guard++ < 300) {
      let t = text.indexOf(tail, h + Math.max(0, head.length - tail.length));
      while (t >= 0 && t + tail.length - h <= maxLen) {
        const L = t + tail.length - h;
        if (L >= minLen) {
          const sc = score(text, h, t + tail.length, m, hint) - Math.abs(L - len) / 10;
          if (sc > bs) { bs = sc; best = [h, t + tail.length]; }
          break;
        }
        t = text.indexOf(tail, t + 1);
      }
      h = text.indexOf(head, h + 1);
    }
    return best;
  }
  function findQuote(idx, nq, m, hint) {
    if (m.tr) return fuzzy(idx.text, m.th, m.tt, m.ln, m, hint);
    if (!nq) return null;
    let span = exact(idx.text, nq, m, hint);
    if (span) return span;
    const lt = lower(idx);
    if (lt) { span = exact(lt, nq.toLowerCase(), m, hint); if (span) return span; }
    if (nq.length >= 16) {
      const k = Math.max(6, Math.min(40, Math.floor(nq.length / 3)));
      span = fuzzy(idx.text, nq.slice(0, k), nq.slice(-k), nq.length, m, hint);
      if (span) return span;
      if (lt) return fuzzy(lt, nq.slice(0, k).toLowerCase(), nq.slice(-k).toLowerCase(), nq.length, m, hint);
    }
    return null;
  }

  // m: compact mark record. Returns { ranges: Range[], method, span? } or null.
  function anchorMark(m, idx) {
    const nq = m.tr ? '' : normalize(m.q ?? m.t);
    let hint = -1;
    try {
      const a = metaPoint(m.s), b = metaPoint(m.e);
      if (a && b) {
        const r = document.createRange();
        if (a.element) r.setStartBefore(a.node); else r.setStart(a.node, a.offset);
        if (b.element) r.setEndBefore(b.node); else r.setEnd(b.node, b.offset);
        if (!r.collapsed && !m.tr && normalize(r.toString()) === nq) return { ranges: [r], method: 'meta' };
      }
      if (a && !a.element) hint = boundaryToNorm(idx, a.node, a.offset, true);
    } catch (_) { /* stale meta */ }
    const span = findQuote(idx, nq, m, hint);
    if (!span) return null;
    const ranges = rangesFromSpan(idx, span[0], span[1]);
    return ranges ? { ranges, method: 'text', span } : null;
  }

  // Current selection as composed (shadow-piercing) endpoints.
  function selectionPoints(idx) {
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return null;
    const light = sel.getRangeAt(0);
    let sc = light.startContainer, so = light.startOffset, ec = light.endContainer, eo = light.endOffset;
    if (sel.getComposedRanges && idx.roots.length) {
      try {
        let cr;
        try { cr = sel.getComposedRanges({ shadowRoots: idx.roots }); } catch (_) { cr = sel.getComposedRanges(...idx.roots); }
        if (cr && cr[0] && !cr[0].collapsed) ({ startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = cr[0]);
      } catch (_) {}
    }
    return { sc, so, ec, eo, light };
  }

  function context(idx, s, e, n = 32) {
    return { p: idx.text.slice(Math.max(0, s - n), s), x: idx.text.slice(e, e + n) };
  }

  window.WHAnchor = { normalize, buildIndex, anchorMark, toMeta, context, boundaryToNorm, rangesFromSpan, rawText, selectionPoints };
})();
