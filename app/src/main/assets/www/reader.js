// The reader: an open book on a desk. Two pages side by side on a wide screen (one on a phone held
// upright), real page turns (drag a corner, or tap the edge of a page), the book's front cover
// first, and the place you were up to kept.
//
// Pages: each chapter is laid out once, as columns one page wide (CSS columns), in a hidden box;
// a page on screen is a window onto one column of a copy of that layout. A page turn is the
// right-hand sheet folding over along a line: the part still flat is clipped to one side of the
// line, the part that lifted is the next page's back, reflected across it, with shading.

import { imageUrl } from './native.js';
import { escapeHtml } from './shelf.js';

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'sentence' }) : null;

/** Sentences of a text: [start, end) pairs (without the spaces around them). */
export function sentenceRanges(text) {
  const out = [];
  const push = (a, b) => {
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    if (b > a) out.push([a, b]);
  };
  if (segmenter) {
    for (const s of segmenter.segment(text)) push(s.index, s.index + s.segment.length);
  } else {
    const re = /[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g;
    let m;
    while ((m = re.exec(text))) { push(m.index, m.index + m[0].length); if (!m[0]) re.lastIndex++; }
  }
  // "Mr." / "Dr." / initials are not the end of a sentence
  const merged = [];
  for (const r of out) {
    const prev = merged[merged.length - 1];
    if (prev && /\b(Mr|Mrs|Ms|Dr|St|Mt|Jr|Sr|Prof|Capt|Col|Gen|Lt|Sgt|Rev|vs|etc|No)\.$|\b[A-Z]\.$/.test(text.slice(prev[0], prev[1]))) prev[1] = r[1];
    else merged.push(r.slice());
  }
  return merged;
}

export function createReader(root, hooks) {
  root.innerHTML = `
    <div class="desk">
      <div class="r-top bar">
        <button class="icon r-close" title="Back to the shelf">‹</button>
        <div class="r-title"><b></b><span></span></div>
        <button class="icon r-toc" title="Contents">☰</button>
        <button class="icon r-font" title="Text size and colours">Aa</button>
      </div>
      <div class="stage"><div class="book"></div></div>
      <div class="r-bottom bar">
        <div class="r-progress"><input type="range" min="0" max="1000" value="0"><span class="r-page"></span></div>
        <div class="r-speech"></div>
      </div>
      <div class="r-panel" hidden></div>
      <div class="measure"></div>
    </div>`;
  const $ = s => root.querySelector(s);
  const stage = $('.stage'), bookEl = $('.book'), measure = $('.measure');

  let book = null;          // the book record
  let text = null;          // { chapters: [{ title, blocks }], pictures }
  let pictureUrls = {};
  // a PDF's pictures, drawn when their pages come up (pdfpictures.js): key → { page, box }
  let lazyPics = {};
  let lazyLib = null;
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  let chLen = [];           // characters per chapter, for progress
  let total = 1;
  let geo = null;           // page sizes
  let spread = true;        // two pages side by side
  let view = { ch: -1, pg: 0 };
  const flows = new Map();  // chapter -> { el, pages, sentences, sentPage }
  let turning = null;       // a page turn in progress
  let settings = loadSettings();

  // ---- settings (text size, line spacing, paper colour) ------------------------------------
  function loadSettings() {
    try { return Object.assign({ size: 19, leading: 1.5, theme: 'paper', font: 'serif' }, JSON.parse(localStorage.getItem('reader.settings') || '{}')); }
    catch (_) { return { size: 19, leading: 1.5, theme: 'paper', font: 'serif' }; }
  }
  function saveSettings() { try { localStorage.setItem('reader.settings', JSON.stringify(settings)); } catch (_) { /* fine */ } }

  // ---- page geometry ---------------------------------------------------------------------
  function measureGeo() {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    spread = sw > sh * 1.05 && sw > 560;
    const ratio = 1.45;                                   // page height : width
    let W, H;
    if (spread) {
      H = Math.min(sh - 24, (sw - 40) / 2 * ratio);
      W = H / ratio;
    } else {
      W = Math.min(sw - 18, (sh - 18) / 1.25);
      H = Math.min(sh - 18, W * 1.7);
    }
    W = Math.floor(W); H = Math.floor(H);
    const padX = Math.round(Math.max(18, W * 0.085)), padTop = 34, padBottom = 34;
    const cw = W - padX * 2, chh = H - padTop - padBottom;
    return { W, H, padX, padTop, padBottom, cw, chh, gap: padX * 2, step: cw + padX * 2 };
  }

  function applyGeo() {
    geo = measureGeo();
    bookEl.style.width = (spread ? geo.W * 2 : geo.W) + 'px';
    bookEl.style.height = geo.H + 'px';
    bookEl.classList.toggle('spread', spread);
    root.style.setProperty('--pw', geo.W + 'px');
    root.style.setProperty('--ph', geo.H + 'px');
    root.style.setProperty('--padx', geo.padX + 'px');
    root.style.setProperty('--padtop', geo.padTop + 'px');
    root.style.setProperty('--padbottom', geo.padBottom + 'px');
    root.style.setProperty('--cw', geo.cw + 'px');
    root.style.setProperty('--chh', geo.chh + 'px');
    root.style.setProperty('--fs', settings.size + 'px');
    root.style.setProperty('--lh', settings.leading);
    root.dataset.theme = settings.theme;
    root.dataset.font = settings.font;
    for (const f of flows.values()) f.el.remove();
    flows.clear();
    for (const s of Object.values(slots)) s.reset();
  }

  // ---- chapters laid out as pages --------------------------------------------------------
  function flow(ch) {
    let f = flows.get(ch);
    if (f) { flows.delete(ch); flows.set(ch, f); return f; }
    const el = document.createElement('div');
    el.className = 'flow';
    el.style.columnWidth = geo.cw + 'px';
    el.style.columnGap = geo.gap + 'px';
    const html = [];
    text.chapters[ch].blocks.forEach((b, i) => {
      if (b.tag === 'img') html.push(`<figure data-b="${i}"><img data-pic="${b.img}" alt="${escapeHtml(b.alt || '')}"></figure>`);
      else if (b.tag === 'hr') html.push(`<hr data-b="${i}">`);
      else html.push(`<${b.tag} data-b="${i}">${b.html}</${b.tag}>`);
    });
    el.innerHTML = html.join('');
    for (const img of el.querySelectorAll('img[data-pic]')) {
      const lazy = lazyPics[img.dataset.pic];
      if (!lazy) { img.src = pictureUrls[img.dataset.pic] || ''; continue; }
      // drawn later: its size now (from its box), so the pages don't move when it arrives
      const s = lazySize(lazy);
      img.style.width = s.w + 'px';
      img.style.height = s.h + 'px';
      img.classList.add('pending');
      img.src = (lazyLib && lazyLib.ready(img.dataset.pic)) || BLANK;
      if (img.src !== BLANK) img.classList.remove('pending');
    }
    const sentences = wrapSentences(el);
    measure.appendChild(el);
    const box = el.getBoundingClientRect();
    const pages = Math.max(1, Math.round((el.scrollWidth + geo.gap) / geo.step));
    const pageOf = node => {
      const r = node.getClientRects()[0] || node.getBoundingClientRect();
      return Math.max(0, Math.min(pages - 1, Math.floor((r.left - box.left + 2) / geo.step)));
    };
    const sentPage = new Int32Array(sentences.length);
    const firstSpan = new Map();
    for (const span of el.querySelectorAll('span.s')) {
      const k = +span.dataset.s;
      if (!firstSpan.has(k)) firstSpan.set(k, span);
    }
    for (const [k, span] of firstSpan) sentPage[k] = pageOf(span);
    // a picture's page, for chapters made only of pictures (and for drawing a PDF's when its page comes up)
    const lazy = [...el.querySelectorAll('img.pending')].map(img => ({ key: img.dataset.pic, pg: pageOf(img) }));
    f = { el, pages, sentences, sentPage, pageOf, lazy };
    flows.set(ch, f);
    while (flows.size > 6) {
      const [oldCh, old] = flows.entries().next().value;
      if (oldCh === ch) break;
      old.el.remove();
      flows.delete(oldCh);
    }
    return f;
  }

  /** Wraps every sentence in <span class="s" data-s="k"> (a sentence across styling gets several). */
  function wrapSentences(el) {
    const sentences = [];
    for (const blockEl of el.querySelectorAll('[data-b]')) {
      const b = +blockEl.dataset.b;
      const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      const full = nodes.map(n => n.nodeValue).join('');
      const ranges = sentenceRanges(full);
      if (!ranges.length) continue;
      const base = sentences.length;
      ranges.forEach(([a, z]) => sentences.push({ b, text: full.slice(a, z).replace(/\s+/g, ' ') }));
      let off = 0, ri = 0;
      for (const node of nodes) {
        const t = node.nodeValue, start = off, end = off + t.length;
        off = end;
        const frag = document.createDocumentFragment();
        let pos = start;
        while (pos < end) {
          while (ri < ranges.length && ranges[ri][1] <= pos) ri++;
          if (ri >= ranges.length || ranges[ri][0] >= end) { frag.appendChild(document.createTextNode(t.slice(pos - start))); pos = end; break; }
          const [a, z] = ranges[ri];
          if (pos < a) { frag.appendChild(document.createTextNode(t.slice(pos - start, a - start))); pos = a; }
          const stop = Math.min(z, end);
          const span = document.createElement('span');
          span.className = 's';
          span.dataset.s = base + ri;
          span.textContent = t.slice(pos - start, stop - start);
          frag.appendChild(span);
          pos = stop;
        }
        node.parentNode.replaceChild(frag, node);
      }
    }
    return sentences;
  }

  const pagesOf = ch => (ch < 0 ? 1 : flow(ch).pages);

  // ---- which pages a view shows ------------------------------------------------------------
  function norm(v) {
    if (v.ch < 0) return { ch: -1, pg: 0 };
    const n = pagesOf(v.ch);
    let pg = Math.max(0, Math.min(n - 1, v.pg));
    if (spread) pg -= pg % 2;
    return { ch: v.ch, pg };
  }
  function next(v) {
    if (v.ch < 0) return text.chapters.length ? { ch: 0, pg: 0 } : null;
    const step = spread ? 2 : 1;
    if (v.pg + step < pagesOf(v.ch)) return { ch: v.ch, pg: v.pg + step };
    return v.ch + 1 < text.chapters.length ? { ch: v.ch + 1, pg: 0 } : null;
  }
  function prev(v) {
    if (v.ch < 0) return null;
    const step = spread ? 2 : 1;
    if (v.pg - step >= 0) return { ch: v.ch, pg: v.pg - step };
    if (v.pg > 0) return { ch: v.ch, pg: 0 };
    if (v.ch === 0) return { ch: -1, pg: 0 };
    return norm({ ch: v.ch - 1, pg: pagesOf(v.ch - 1) - 1 });
  }
  /** The two pages of a view: [left, right] ({ch, pg} | 'cover' | 'blank' | null). */
  function pagesIn(v) {
    if (spread) {
      if (v.ch < 0) return [null, 'cover'];
      return [{ ch: v.ch, pg: v.pg }, v.pg + 1 < pagesOf(v.ch) ? { ch: v.ch, pg: v.pg + 1 } : 'blank'];
    }
    return [null, v.ch < 0 ? 'cover' : { ch: v.ch, pg: v.pg }];
  }

  // ---- a page on screen ---------------------------------------------------------------------
  function makeSlot(cls) {
    const el = document.createElement('div');
    el.className = 'page ' + cls;
    el.innerHTML = '<div class="p-head"></div><div class="p-body"></div><div class="p-foot"></div><div class="p-shade"></div>';
    bookEl.appendChild(el);
    const body = el.querySelector('.p-body');
    let clone = null, cloneCh = null, shown = undefined;
    return {
      el,
      reset() { clone = null; cloneCh = null; shown = undefined; body.textContent = ''; },
      /** Shows a page ({ch, pg}), the cover, a blank page, or nothing; `side` 'l' or 'r'. */
      show(p, side) {
        const key = p && typeof p === 'object' ? p.ch + ':' + p.pg + side : p + side;
        if (key === shown) return;
        shown = key;
        el.classList.toggle('left', side === 'l');
        el.classList.toggle('right', side === 'r');
        el.classList.toggle('cover-page', p === 'cover');
        el.classList.toggle('blank-page', p === 'blank' || p === 'paper' || p === 'endpaper');
        el.classList.toggle('endpaper', p === 'endpaper');
        el.hidden = !p;
        if (!p) return;
        const head = el.querySelector('.p-head'), foot = el.querySelector('.p-foot');
        if (p === 'cover') {
          body.textContent = ''; clone = null; cloneCh = null;
          head.textContent = ''; foot.textContent = '';
          body.appendChild(coverFace());
          return;
        }
        if (p === 'blank' || p === 'paper' || p === 'endpaper') {
          body.textContent = ''; clone = null; cloneCh = null;
          head.textContent = ''; foot.textContent = '';
          return;
        }
        const f = flow(p.ch);
        if (cloneCh !== p.ch || !clone) {
          clone = f.el.cloneNode(true);
          body.textContent = '';
          body.appendChild(clone);
          cloneCh = p.ch;
        }
        clone.style.transform = `translateX(${-p.pg * geo.step}px)`;
        head.textContent = side === 'l' && spread ? (book.title || '') : text.chapters[p.ch].title;
        foot.textContent = String(p.pg + 1) + ' · ' + f.pages;
        markSpeaking(el);
        if (f.lazy.length) wantPictures(p);
      },
    };
  }

  // ---- a PDF's pictures, drawn as their pages come up --------------------------------------
  /** A lazy picture's size on the page: its size in the PDF, made to fit (never more than twice as big). */
  function lazySize({ box }) {
    const w = Math.max(1, box[2] - box[0]), h = Math.max(1, box[3] - box[1]);
    const maxH = Math.max(60, geo.chh - 2 * settings.size);
    const s = Math.min(2, geo.cw / w, maxH / h);
    return { w: Math.round(w * s), h: Math.round(h * s) };
  }

  function showPicture(key, url) {
    for (const img of document.querySelectorAll(`img[data-pic="${CSS.escape(key)}"]`)) {
      img.src = url || BLANK;
      img.classList.toggle('pending', !url);
    }
  }

  /** The pictures on the page shown and the next few: drawn, the shown page's first. */
  function wantPictures(p) {
    if (!lazyLib) return;
    const f = flows.get(p.ch);
    if (!f) return;
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    for (const { key, pg } of f.lazy) {
      if (pg < p.pg - 1 || pg > p.pg + 3 || lazyLib.ready(key)) continue;
      const desc = lazyPics[key], s = lazySize(desc);
      const size = Math.min(2400, Math.round(Math.max(s.w, s.h) * dpr));
      lazyLib.want(key, desc, size, pg === p.pg || pg === p.pg + 1, k => showPicture(k, ''))
        .then(url => showPicture(key, url), e => { if (!/not needed|closed/.test(e && e.message)) console.warn('pdf picture', key, e); });
    }
  }

  let coverUrl = '';
  function coverFace() {
    const d = document.createElement('div');
    d.className = 'cover-face';
    if (coverUrl) {
      // the whole picture, never cropped; where its shape differs from the page, a blurred copy fills in
      d.classList.add('pictured');
      d.innerHTML = '<div class="cv-blur"></div><div class="cv-img"></div>';
      for (const el of d.children) el.style.backgroundImage = `url("${coverUrl}")`;
    } else {
      d.style.setProperty('--hue', book.hue != null ? book.hue : 210);
      d.innerHTML = `<div class="cv-title">${escapeHtml(book.title || 'Untitled')}</div><div class="cv-rule"></div><div class="cv-author">${escapeHtml(book.author || '')}</div>`;
    }
    return d;
  }

  const slots = {
    L: makeSlot('slot-l'),
    R: makeSlot('slot-r'),
    under: makeSlot('turn-under'),
    front: makeSlot('turn-front'),
    back: makeSlot('turn-back'),
  };
  const flapShade = document.createElement('div');
  flapShade.className = 'flap-shade';
  flapShade.innerHTML = '<i></i>';
  bookEl.appendChild(flapShade);
  for (const k of ['under', 'front', 'back']) slots[k].el.hidden = true;
  flapShade.hidden = true;

  function place(slot, x) {
    slot.el.style.left = x + 'px';
  }

  function paint() {
    const [l, r] = pagesIn(view);
    place(slots.L, 0);
    place(slots.R, spread ? geo.W : 0);
    slots.L.show(l, 'l');
    slots.R.show(r, 'r');
    bookEl.classList.toggle('closed', view.ch < 0);
    updateBars();
    hooks.onView && hooks.onView();
  }

  // ---- the page turn --------------------------------------------------------------------------

  /** Clips a w×h rectangle to the half-plane (X - m)·n <= 0 (sign -1) or >= 0 (sign 1). */
  function clipRect(w, h, m, n, sign) {
    const pts = [[0, 0], [w, 0], [w, h], [0, h]];
    const f = p => sign * ((p[0] - m[0]) * n[0] + (p[1] - m[1]) * n[1]);
    const out = [];
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const fa = f(a), fb = f(b);
      if (fa >= 0) out.push(a);
      if ((fa >= 0) !== (fb >= 0)) {
        const t = fa / (fa - fb);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
    return out;
  }
  const poly = pts => 'polygon(' + pts.map(p => `${p[0].toFixed(1)}px ${p[1].toFixed(1)}px`).join(',') + ')';

  /**
   * Draws the turning sheet with its corner (at `cornerY`, 0 or H) pulled to d = [x, y]
   * (in the sheet's own coordinates: x from the spine).
   */
  function drawCurl(t, d) {
    const W = geo.W, H = geo.H;
    const c = [W, t.cornerY];
    // the paper can't stretch: the corner stays within a page's width of the spine
    const s = [0, t.cornerY], so = [0, H - t.cornerY];
    let dx = d[0] - s[0], dy = d[1] - s[1];
    let len = Math.hypot(dx, dy);
    if (len > W) { d = [s[0] + dx / len * W, s[1] + dy / len * W]; }
    const diag = Math.hypot(W, H);
    dx = d[0] - so[0]; dy = d[1] - so[1]; len = Math.hypot(dx, dy);
    if (len > diag) { d = [so[0] + dx / len * diag, so[1] + dy / len * diag]; }
    let vx = c[0] - d[0], vy = c[1] - d[1];
    let vl = Math.hypot(vx, vy);
    if (vl < 0.5) { vx = 1; vy = 0; vl = 1; d = [c[0] - 0.5, c[1]]; }
    const n = [vx / vl, vy / vl];
    const m = [(c[0] + d[0]) / 2, (c[1] + d[1]) / 2];
    const front = clipRect(W, H, m, n, -1);
    const flap = clipRect(W, H, m, n, 1);
    t.d = d;

    slots.front.el.style.clipPath = poly(front);
    // the back of the sheet: the next left page, mirrored onto the sheet, then reflected across the fold
    const r00 = 1 - 2 * n[0] * n[0], r01 = -2 * n[0] * n[1], r11 = 1 - 2 * n[1] * n[1];
    const k = 2 * (m[0] * n[0] + m[1] * n[1]);
    // L = R * diag(-1, 1); offset = R * (W, 0) + k n
    const a = -r00, b = -r01, cc = r01, dd = r11;
    const e = r00 * W + k * n[0], f = r01 * W + k * n[1];
    const back = slots.back.el;
    back.style.transform = `matrix(${a},${b},${cc},${dd},${e},${f})`;
    back.style.clipPath = poly(flap.map(p => [W - p[0], p[1]]));
    // shading: dark along the fold on the page underneath, a soft curve on both sides of the sheet
    const theta = Math.atan2(n[1], n[0]) * 180 / Math.PI;
    const big = diag * 2.2;
    const sh = (el, deg, alpha, width) => {
      el.style.left = m[0] + 'px';
      el.style.top = (m[1] - big / 2) + 'px';
      el.style.width = big + 'px';
      el.style.height = big + 'px';
      el.style.transform = `rotate(${deg}deg)`;
      const depth = Math.min(1, vl / (W * 0.6));
      el.style.background = `linear-gradient(to right, rgba(0,0,0,${alpha * (0.4 + 0.6 * depth)}) 0, rgba(0,0,0,0) ${width}px)`;
    };
    sh(t.underShade, theta, 0.42, Math.max(18, vl * 0.22));
    sh(t.frontShade, theta + 180, 0.16, Math.max(10, vl * 0.08));
    const reflected = flap.map(p => {
      const q = (p[0] - m[0]) * n[0] + (p[1] - m[1]) * n[1];
      return [p[0] - 2 * q * n[0], p[1] - 2 * q * n[1]];
    });
    flapShade.style.clipPath = poly(reflected);
    sh(t.flapShade, theta + 180, 0.22, Math.max(14, vl * 0.25));
  }

  function shadeEl(parent) {
    let el = parent.querySelector(':scope > .fold-shade');
    if (!el) { el = document.createElement('i'); el.className = 'fold-shade'; parent.appendChild(el); }
    return el;
  }

  /**
   * Sets up a turn of the right-hand sheet from view `from` to view `to` (the next view, or
   * any later one when jumping). Going back is the same turn played backwards.
   */
  function beginTurn(from, to, cornerY, backwards) {
    const [fl, fr] = pagesIn(from);
    const [tl, tr] = pagesIn(to);
    const sheetX = spread ? geo.W : 0;
    // under everything: the left page of `from` stays, the right page of `to` is revealed
    slots.L.show(fl, 'l');
    place(slots.L, 0);
    slots.R.el.hidden = true;
    slots.under.show(tr || 'blank', 'r'); place(slots.under, sheetX); slots.under.el.hidden = false;
    slots.front.show(fr || 'blank', 'r'); place(slots.front, sheetX); slots.front.el.hidden = false;
    // the back of the sheet: the next left page (the cover's back is its marbled endpaper)
    slots.back.show(from.ch < 0 ? 'endpaper' : spread ? (tl || 'blank') : 'paper', 'l'); place(slots.back, sheetX); slots.back.el.hidden = false;
    slots.back.el.classList.add('is-back');
    flapShade.style.left = sheetX + 'px';
    flapShade.hidden = false;
    bookEl.classList.add('turning');
    bookEl.classList.toggle('closed', false);
    const t = {
      from, to, cornerY, backwards, sheetX,
      underShade: shadeEl(slots.under.el),
      frontShade: shadeEl(slots.front.el),
      flapShade: flapShade.querySelector('i'),
      d: null,
    };
    turning = t;
    drawCurl(t, backwards ? [-geo.W, cornerY] : [geo.W - 0.5, cornerY]);
    return t;
  }

  function endTurn(done) {
    const t = turning;
    turning = null;
    for (const k of ['under', 'front', 'back']) {
      slots[k].el.hidden = true;
      slots[k].el.style.clipPath = '';
      slots[k].el.style.transform = '';
    }
    slots.back.el.classList.remove('is-back');
    flapShade.hidden = true;
    bookEl.classList.remove('turning');
    slots.R.el.hidden = false;
    view = done ? (t.backwards ? t.from : t.to) : (t.backwards ? t.to : t.from);
    paint();
    savePosition();
  }

  /** Animates the corner from where it is to `target`, then calls back. */
  function animate(t, target, ms, lift) {
    return new Promise(resolve => {
      const start = t.d.slice();
      const t0 = performance.now();
      const ease = x => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
      const step = now => {
        if (turning !== t) return resolve();
        const p = Math.min(1, (now - t0) / ms);
        const e = ease(p);
        const up = t.cornerY > geo.H / 2 ? -1 : 1;
        const x = start[0] + (target[0] - start[0]) * e;
        const y = start[1] + (target[1] - start[1]) * e + up * Math.sin(Math.PI * e) * geo.H * lift;
        drawCurl(t, [x, y]);
        if (p < 1) requestAnimationFrame(step); else resolve();
      };
      requestAnimationFrame(step);
    });
  }

  let busy = false;
  /** Turns to the next view (dir 1) or the previous (-1), or to `target` if given. */
  async function turn(dir, target) {
    if (busy || turning) return false;
    const to = target || (dir > 0 ? next(view) : prev(view));
    if (!to) return false;
    busy = true;
    try {
      const cornerY = geo.H - 1;
      if (dir > 0) {
        const t = beginTurn(view, to, cornerY, false);
        await animate(t, [-geo.W, cornerY], 620, 0.1);
        endTurn(true);
      } else {
        const t = beginTurn(to, view, cornerY, true);
        await animate(t, [geo.W - 0.5, cornerY], 620, 0.1);
        endTurn(true);
      }
    } finally {
      busy = false;
    }
    return true;
  }

  // ---- touch: drag a corner, tap an edge, long-press a sentence -------------------------------
  let drag = null;
  bookEl.addEventListener('pointerdown', e => {
    if (busy || turning || e.button > 0) return;
    const r = bookEl.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    drag = { id: e.pointerId, x0: x, y0: y, t0: performance.now(), started: false, lastX: x, lastT: performance.now(), vx: 0 };
    drag.timer = setTimeout(() => { if (drag && !drag.started) { drag.long = true; longPress(e.clientX, e.clientY); } }, 560);
  });
  bookEl.addEventListener('pointermove', e => {
    if (!drag || drag.id !== e.pointerId || drag.long) return;
    const r = bookEl.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const now = performance.now();
    drag.vx = (x - drag.lastX) / Math.max(1, now - drag.lastT);
    drag.lastX = x; drag.lastT = now;
    if (!drag.started) {
      if (Math.abs(x - drag.x0) < 10) return;
      clearTimeout(drag.timer);
      const forward = x < drag.x0;
      const to = forward ? next(view) : prev(view);
      if (!to) { drag = null; return; }
      bookEl.setPointerCapture(e.pointerId);
      const cornerY = drag.y0 < geo.H / 2 ? 0.5 : geo.H - 0.5;
      drag.started = true;
      drag.forward = forward;
      drag.turn = forward ? beginTurn(view, to, cornerY, false) : beginTurn(to, view, cornerY, true);
    }
    const sheetX = spread ? geo.W : 0;
    drawCurl(drag.turn, [x - sheetX, Math.max(-geo.H * 0.2, Math.min(geo.H * 1.2, y))]);
  });
  const release = async e => {
    if (!drag || drag.id !== e.pointerId) return;
    const d = drag;
    drag = null;
    clearTimeout(d.timer);
    if (d.long) return;
    if (!d.started) {
      // a tap: the outer part of a page turns it, the middle shows or hides the bars
      const r = bookEl.getBoundingClientRect();
      const x = e.clientX - r.left;
      const w = r.width;
      if (x > w * 0.72) turn(1);
      else if (x < w * 0.28) turn(-1);
      else root.classList.toggle('bars-hidden');
      return;
    }
    const t = d.turn;
    busy = true;
    try {
      const W = geo.W;
      const fling = d.vx;
      const across = t.d[0] < W * 0.35;
      const complete = d.forward ? (fling < -0.35 || (across && fling < 0.35)) : (fling > 0.35 || (t.d[0] > -W * 0.35 && fling > -0.35));
      // forward: done = corner over to the left; backward: done = corner back on the right
      const doneTarget = d.forward ? [-W, t.cornerY] : [W - 0.5, t.cornerY];
      const undoTarget = d.forward ? [W - 0.5, t.cornerY] : [-W, t.cornerY];
      await animate(t, complete ? doneTarget : undoTarget, 300, 0.04);
      endTurn(d.forward ? complete : complete);
    } finally {
      busy = false;
    }
  };
  bookEl.addEventListener('pointerup', release);
  bookEl.addEventListener('pointercancel', release);

  function sentenceAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const span = el && el.closest && el.closest('span.s');
    const page = el && el.closest && el.closest('.page');
    if (!span || !page) return null;
    const p = page === slots.L.el ? pagesIn(view)[0] : pagesIn(view)[1];
    if (!p || typeof p !== 'object') return null;
    return { ch: p.ch, s: +span.dataset.s };
  }

  function longPress(x, y) {
    const at = sentenceAt(x, y);
    if (at && hooks.onSentenceMenu) hooks.onSentenceMenu(at, x, y);
  }

  // ---- reading aloud: the sentence being spoken -------------------------------------------
  let speaking = null;   // { ch, ids: [s...] }
  function markSpeaking(pageEl) {
    for (const old of pageEl.querySelectorAll('span.s.speaking')) old.classList.remove('speaking');
    if (!speaking) return;
    for (const s of speaking.ids) for (const span of pageEl.querySelectorAll(`span.s[data-s="${s}"]`)) span.classList.add('speaking');
  }
  function markAll() {
    for (const k of ['L', 'R']) {
      const [l, r] = pagesIn(view);
      const p = k === 'L' ? l : r;
      if (p && typeof p === 'object' && speaking && p.ch === speaking.ch) markSpeaking(slots[k].el);
      else for (const old of slots[k].el.querySelectorAll('span.s.speaking')) old.classList.remove('speaking');
    }
  }

  /** Shows the page with sentence `s` of chapter `ch` (turning to it) and highlights `ids`. */
  async function showSentence(ch, ids) {
    speaking = { ch, ids };
    const f = flow(ch);
    const target = norm({ ch, pg: f.sentPage[ids[0]] });
    if (target.ch !== view.ch || target.pg !== view.pg) {
      const n = next(view);
      if (!document.hidden && n && n.ch === target.ch && n.pg === target.pg) await turn(1);
      else { view = target; paint(); }
    }
    markAll();
    savePosition(ch, ids[0]);
  }

  function clearSpeaking() {
    speaking = null;
    for (const old of bookEl.querySelectorAll('span.s.speaking')) old.classList.remove('speaking');
  }

  // ---- position --------------------------------------------------------------------------
  /** The first sentence on the page(s) showing. */
  function firstSentence(v = view) {
    if (v.ch < 0) return { ch: 0, s: 0 };
    const f = flow(v.ch);
    for (let k = 0; k < f.sentPage.length; k++) if (f.sentPage[k] >= v.pg) return { ch: v.ch, s: k };
    return { ch: v.ch, s: Math.max(0, f.sentences.length - 1) };
  }

  let posTimer = 0;
  function savePosition(ch, s) {
    if (!book) return;
    const at = ch != null ? { ch, s } : view.ch < 0 ? { ch: -1, s: 0 } : firstSentence();
    book.position = at;
    clearTimeout(posTimer);
    const bk = book, progress = progressOf(at);
    posTimer = setTimeout(() => hooks.onPosition(bk, at, progress), 250);
  }
  function progressOf(at) {
    if (!at || at.ch < 0) return 0;
    let n = 0;
    for (let i = 0; i < at.ch; i++) n += chLen[i];
    const f = flows.get(at.ch);
    const frac = f && f.sentences.length ? at.s / f.sentences.length : 0;
    return Math.min(1, (n + chLen[at.ch] * frac) / total);
  }

  function updateBars() {
    const at = view.ch < 0 ? null : firstSentence();
    const p = progressOf(at);
    $('.r-progress input').value = Math.round(p * 1000);
    $('.r-page').textContent = view.ch < 0 ? 'Cover' : `${text.chapters[view.ch].title} · ${Math.round(p * 100)}%`;
  }

  $('.r-progress input').addEventListener('change', e => {
    const want = e.target.value / 1000 * total;
    let n = 0, ch = 0;
    while (ch < chLen.length - 1 && n + chLen[ch] < want) { n += chLen[ch]; ch++; }
    const f = flow(ch);
    const frac = chLen[ch] ? (want - n) / chLen[ch] : 0;
    view = norm({ ch, pg: Math.floor(frac * f.pages) });
    paint();
    savePosition();
  });

  // ---- contents and text settings -------------------------------------------------------------
  const panel = $('.r-panel');
  function closePanel() { panel.hidden = true; panel.textContent = ''; }
  $('.r-toc').onclick = () => {
    if (!panel.hidden) return closePanel();
    panel.innerHTML = '<h3>Contents</h3><ol class="toc"></ol>';
    const ol = panel.querySelector('ol');
    text.chapters.forEach((c, i) => {
      const li = document.createElement('li');
      li.textContent = c.title;
      if (i === view.ch) li.className = 'here';
      li.onclick = () => { closePanel(); view = norm({ ch: i, pg: 0 }); paint(); savePosition(); };
      ol.appendChild(li);
    });
    panel.hidden = false;
    ol.querySelector('.here')?.scrollIntoView({ block: 'center' });
  };
  $('.r-font').onclick = () => {
    if (!panel.hidden) return closePanel();
    panel.innerHTML = `
      <h3>Text</h3>
      <label>Size <input type="range" class="f-size" min="14" max="32" step="1"></label>
      <label>Line spacing <input type="range" class="f-lead" min="1.2" max="2" step="0.05"></label>
      <div class="chips f-font"><button data-v="serif">Serif</button><button data-v="sans">Sans</button><button data-v="dyslexic">Wide</button></div>
      <h3>Paper</h3>
      <div class="chips f-theme"><button data-v="paper">Paper</button><button data-v="sepia">Sepia</button><button data-v="night">Night</button></div>`;
    panel.querySelector('.f-size').value = settings.size;
    panel.querySelector('.f-lead').value = settings.leading;
    const relayout = () => { const at = view.ch < 0 ? null : firstSentence(); saveSettings(); applyGeo(); restore(at); };
    panel.querySelector('.f-size').onchange = e => { settings.size = +e.target.value; relayout(); };
    panel.querySelector('.f-lead').onchange = e => { settings.leading = +e.target.value; relayout(); };
    for (const [cls, key] of [['.f-font', 'font'], ['.f-theme', 'theme']]) {
      for (const b of panel.querySelectorAll(cls + ' button')) {
        b.classList.toggle('on', settings[key] === b.dataset.v);
        b.onclick = () => {
          settings[key] = b.dataset.v;
          for (const o of panel.querySelectorAll(cls + ' button')) o.classList.toggle('on', o === b);
          relayout();
        };
      }
    }
    panel.hidden = false;
  };

  function restore(at) {
    if (!at || at.ch < 0 || at.ch >= text.chapters.length) { view = { ch: -1, pg: 0 }; paint(); return; }
    const f = flow(at.ch);
    const s = Math.max(0, Math.min(f.sentences.length - 1, at.s || 0));
    view = norm({ ch: at.ch, pg: f.sentences.length ? f.sentPage[s] : 0 });
    paint();
  }

  let resizeTimer = 0;
  new ResizeObserver(() => {
    if (!book || root.hidden) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (turning) return;
      const at = view.ch < 0 ? null : firstSentence();
      applyGeo();
      restore(at);
    }, 120);
  }).observe(stage);

  // ---- opening and closing --------------------------------------------------------------------

  /** The closed book flies off the shelf, turns to show its cover, and opens where you left off. */
  async function open(b, t, fromEl) {
    book = b;
    text = t;
    for (const u of Object.values(pictureUrls)) URL.revokeObjectURL(u);
    pictureUrls = {};
    lazyPics = {};
    for (const [k, pic] of Object.entries(text.pictures || {})) {
      // a picture kept in the book's text, the address of its file, or (a PDF's) where it is in the PDF
      if (pic && pic.pdf) lazyPics[k] = pic.pdf;
      else if (typeof pic === 'string') pictureUrls[k] = await imageUrl(pic);
      else pictureUrls[k] = URL.createObjectURL(pic);
    }
    if (Object.keys(lazyPics).length) {
      lazyLib = await import('./pdfpictures.js');
      lazyLib.use(b);
    } else if (lazyLib) {
      lazyLib.close();
    }
    chLen = text.chapters.map(c => c.blocks.reduce((n, x) => n + (x.text || '').length, 0) || 1);
    total = chLen.reduce((a, x) => a + x, 0) || 1;
    coverUrl = await imageUrl(b.cover);
    root.querySelector('.r-title b').textContent = b.title || 'Untitled';
    root.querySelector('.r-title span').textContent = b.author || '';
    closePanel();
    root.classList.remove('bars-hidden');
    root.hidden = false;
    applyGeo();
    view = { ch: -1, pg: 0 };
    paint();
    if (fromEl) await flyIn(fromEl);
    const at = b.position;
    if (at && at.ch >= 0 && at.ch < text.chapters.length) {
      // a moment on the cover, then it swings open at the page you were on
      await new Promise(r => setTimeout(r, 260));
      const f = flow(at.ch);
      const target = norm({ ch: at.ch, pg: f.sentences.length ? f.sentPage[Math.min(f.sentences.length - 1, at.s || 0)] : 0 });
      await turn(1, target);
    }
  }

  async function flyIn(fromEl) {
    const from = fromEl.getBoundingClientRect();
    const target = (spread ? slots.R : slots.R).el.getBoundingClientRect();
    if (!from.width || !target.width) return;
    const fly = document.createElement('div');
    fly.className = 'fly-book';
    const depth = Math.max(18, Math.min(46, from.width));
    fly.style.cssText = `width:${target.width}px;height:${target.height}px;--depth:${depth}px`;
    fly.innerHTML = '<div class="fb-cover"></div><div class="fb-spine"></div><div class="fb-pages"></div>';
    fly.querySelector('.fb-cover').appendChild(coverFace());
    const sp = fly.querySelector('.fb-spine');
    sp.style.background = getComputedStyle(fromEl).background;
    if (fromEl.style.backgroundImage) sp.style.backgroundImage = fromEl.style.backgroundImage;
    sp.innerHTML = fromEl.innerHTML;
    document.body.appendChild(fly);
    bookEl.style.visibility = 'hidden';
    root.classList.add('opening');
    // start: the spine, where it stood on the shelf, facing us; end: the cover, where the page is
    const sx = from.left + from.width / 2 - (target.left + target.width / 2);
    const sy = from.top + from.height / 2 - (target.top + target.height / 2);
    const scale = from.height / target.height;
    const anim = fly.animate([
      { transform: `translate(${target.left}px, ${target.top}px) translate(${sx}px, ${sy}px) scale(${scale}) perspective(1600px) rotateY(90deg)` },
      { transform: `translate(${target.left}px, ${target.top}px) translate(${sx * 0.35}px, ${sy * 0.35 - 30}px) scale(${(scale + 1) / 2}) perspective(1600px) rotateY(40deg)`, offset: 0.55 },
      { transform: `translate(${target.left}px, ${target.top}px) scale(1) perspective(1600px) rotateY(0deg)` },
    ], { duration: 820, easing: 'cubic-bezier(.3,.7,.2,1)', fill: 'forwards' });
    await anim.finished.catch(() => {});
    bookEl.style.visibility = '';
    root.classList.remove('opening');
    fly.remove();
  }

  function close() {
    savePosition();
    clearSpeaking();
    closePanel();
    root.hidden = true;
    book = null;
    if (lazyLib) lazyLib.close();          // the PDF and its drawn pictures let go
  }

  // Text for reading aloud: the sentences of a chapter, as laid out (the same split the page uses).
  return {
    open,
    close,
    get book() { return book; },
    get isOpen() { return !!book && !root.hidden; },
    get chapters() { return text ? text.chapters.length : 0; },
    chapterTitle: ch => text.chapters[ch]?.title || '',
    sentences: ch => flow(ch).sentences,
    firstSentence: () => (view.ch < 0 ? { ch: 0, s: 0 } : firstSentence()),
    showSentence,
    clearSpeaking,
    turn,
    savePosition: () => savePosition(),
    speechBar: root.querySelector('.r-speech'),
    closePanel,
    panelOpen: () => !panel.hidden,
  };
}
