// The bookshelf: one long wooden bookcase, a section after another (each with its name and
// description), books standing on shelves, spine out.
//
// It never holds the whole library. The layout is worked out from how many books each section
// has (counts only); while you scroll, only the shelves on screen and a few either side exist,
// and their books are fetched a shelf at a time (kept in a small cache, the oldest dropped).
// Pictures load as their shelf appears and go when it does.
//
// Two fingers pinch the bookcase bigger or smaller (remembered). Only the shelf zooms: the books
// re-flow onto the shelves at the new size, and a book always opens at its own size.

import * as db from './db.js';
import { imageUrl } from './native.js';

const ROW_CACHE = 160;     // shelves of books kept in memory
const OVERSCAN = 2;        // shelves built above and below the screen
const ZOOM_MIN = 0.6, ZOOM_MAX = 3;

function savedZoom() {
  try { const z = parseFloat(localStorage.getItem('shelfZoom')); return z >= ZOOM_MIN && z <= ZOOM_MAX ? z : 1; } catch (_) { return 1; }
}

/** A number from a string, for steady per-book variety (height, colour, bands). */
export function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function createShelf(scroller, { onOpen, onMenu, onSection }) {
  const content = document.createElement('div');
  content.className = 'case';
  scroller.appendChild(content);

  let sections = [];       // [{ id, name, description, count }]
  let items = [];          // layout: [{ kind: 'head'|'row'|'empty', section, row, y, h }]
  let height = 0;
  let geo = null;          // sizes for this screen width
  const built = new Map(); // item index -> element
  const rows = new Map();  // `${section}|${row}` -> Promise<books[]> (insertion order = age)
  let pending = 0;
  let zoom = savedZoom();
  let pinchedAt = 0;       // when the last pinch ended (a pinch is not a tap on a book)
  const pinching = () => pinch !== null || Date.now() - pinchedAt < 350;
  let pinch = null;

  function geometry() {
    const w = scroller.clientWidth;
    const big = Math.min(w, scroller.clientHeight || w) > 600;
    const spine = (big ? 54 : 42) * zoom;        // slot per book
    const rowH = (big ? 250 : 196) * zoom;       // one shelf, board included
    const side = big ? 22 : 12;                  // the bookcase's sides
    const inner = w - side * 2 - 16;
    return { w, spine, rowH, side, inner, perRow: Math.max(1, Math.floor(inner / spine)), headH: (big ? 104 : 92) * zoom };
  }

  async function load() {
    const cats = await db.categories();
    const list = [...cats, { id: '', name: 'Unsorted', description: 'Books without a section yet. Tag one with a section and it moves there by itself.' }];
    const counts = await Promise.all(list.map(c => db.countIn(c.id)));
    sections = list.map((c, i) => ({ ...c, count: counts[i] }))
      // "Unsorted" only shows when it has books (or when there is nothing else)
      .filter(s => s.id !== '' || s.count > 0 || cats.length === 0);
    layout();
  }

  function layout() {
    geo = geometry();
    items = [];
    let y = 0;
    for (const s of sections) {
      items.push({ kind: 'head', section: s, y, h: geo.headH });
      y += geo.headH;
      const n = Math.max(1, Math.ceil(s.count / geo.perRow));
      for (let r = 0; r < n; r++) {
        items.push({ kind: s.count ? 'row' : 'empty', section: s, row: r, y, h: geo.rowH });
        y += geo.rowH;
      }
    }
    // empty shelves below the last book, so the bookcase always reaches the bottom of the screen
    while (y < scroller.clientHeight - geo.rowH * 0.3) {
      items.push({ kind: 'blank', section: sections[sections.length - 1] || { id: '' }, row: -1, y, h: geo.rowH });
      y += geo.rowH;
    }
    height = y + geo.rowH * 0.6;
    content.style.height = height + 'px';
    content.style.setProperty('--side', geo.side + 'px');
    content.style.setProperty('--z', zoom);
    for (const el of built.values()) el.remove();
    built.clear();
    render();
  }

  /** First item whose bottom is below `y`. */
  function find(y) {
    let lo = 0, hi = items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].y + items[mid].h <= y) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function render() {
    if (!items.length) return;
    const top = scroller.scrollTop, bottom = top + scroller.clientHeight;
    const first = Math.max(0, find(top) - OVERSCAN);
    let last = find(bottom);
    last = Math.min(items.length - 1, last + OVERSCAN);
    for (const [i, el] of built) {
      if (i < first || i > last) { el.remove(); built.delete(i); }
    }
    for (let i = first; i <= last; i++) {
      if (built.has(i)) continue;
      const el = build(items[i]);
      el.style.transform = `translateY(${items[i].y}px)`;
      el.style.height = items[i].h + 'px';
      content.appendChild(el);
      built.set(i, el);
    }
    // the section whose heading is above the middle of the screen, for the section chips
    const mid = find(top + 40);
    const it = items[mid];
    if (it && onSection) onSection(it.section.id);
  }

  function build(it) {
    const el = document.createElement('div');
    if (it.kind === 'head') {
      el.className = 'shelf-head';
      el.innerHTML = `<div class="plaque"><h2></h2><span class="count"></span></div><p class="desc"></p>`;
      el.querySelector('h2').textContent = it.section.name;
      el.querySelector('.count').textContent = it.section.count === 1 ? '1 book' : it.section.count + ' books';
      el.querySelector('.desc').textContent = it.section.description || '';
      return el;
    }
    el.className = 'shelf-row';
    el.innerHTML = '<div class="books"></div><div class="board"></div>';
    if (it.kind === 'blank') return el;
    if (it.kind === 'empty') {
      el.querySelector('.books').innerHTML = `<div class="empty-note">Tag a book with “${escapeHtml(it.section.name)}” and it will stand here.</div>`;
      return el;
    }
    fillRow(el.querySelector('.books'), it);
    return el;
  }

  async function fillRow(box, it) {
    const key = it.section.id + '|' + it.row;
    let p = rows.get(key);
    if (p) { rows.delete(key); rows.set(key, p); }   // most recently used goes last
    else {
      p = db.booksIn(it.section.id, it.row * geo.perRow, geo.perRow);
      rows.set(key, p);
      while (rows.size > ROW_CACHE) rows.delete(rows.keys().next().value);
    }
    const books = await p;
    if (!box.isConnected) return;
    box.textContent = '';
    const els = books.map(b => spine(b));
    // a full shelf is filled edge to edge: each book's own thickness, scaled to fit
    if (books.length === geo.perRow) {
      const sum = els.reduce((n, e) => n + parseFloat(e.style.width) + 2, 0);
      const k = Math.min(1.25, (geo.inner - 2) / sum);
      for (const e of els) e.style.width = (parseFloat(e.style.width) * k + 2 * (k - 1)).toFixed(2) + 'px';
    }
    for (const e of els) box.appendChild(e);
  }

  function spine(b) {
    const h = hash(b.id);
    const el = document.createElement('button');
    el.className = 'spine';
    el.dataset.id = b.id;
    const height = 0.8 + (h % 1000) / 1000 * 0.18;                         // 80–98 % of the shelf
    const width = geo.spine * (0.8 + ((h >> 10) % 100) / 100 * 0.17);       // a little thicker or thinner
    const hue = b.hue != null ? b.hue : h % 360;
    const style = (h >> 17) % 4;                                            // band pattern
    el.style.cssText = `--hh:${height};width:${width}px;--hue:${hue};--sat:${b.sat != null ? b.sat : 38 + (h >> 7) % 30}%;--lit:${b.lit != null ? b.lit : 24 + (h >> 13) % 18}%`;
    el.classList.add('bands' + style);
    if (b.spine) {
      el.classList.add('pictured');
      imageUrl(b.spine).then(u => { if (u) el.style.backgroundImage = `url("${u}")`; });
    }
    const t = document.createElement('span');
    t.className = 'spine-title';
    t.textContent = b.title || 'Untitled';
    const a = document.createElement('span');
    a.className = 'spine-author';
    a.textContent = shortAuthor(b.author);
    if (!b.spine) { el.appendChild(t); el.appendChild(a); }
    if (b.series && b.seriesNo !== '' && b.seriesNo != null) {
      const n = document.createElement('span');
      n.className = 'spine-no';
      n.textContent = String(b.seriesNo);
      el.title = `${b.series} ${b.seriesNo}`;
      el.appendChild(n);
    }
    if (b.progress > 0.002 && b.progress < 0.995) {
      const r = document.createElement('span');
      r.className = 'ribbon';
      el.appendChild(r);
    }
    // tap opens; a long press shows the book's details
    let timer = null, long = false, sx = 0, sy = 0;
    el.addEventListener('pointerdown', e => {
      long = false; sx = e.clientX; sy = e.clientY;
      el.classList.add('pressed');
      timer = setTimeout(() => { if (pinching()) return; long = true; el.classList.remove('pressed'); onMenu(b, el); }, 520);
    });
    const cancel = () => { clearTimeout(timer); el.classList.remove('pressed'); };
    el.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('pointerleave', cancel);
    el.addEventListener('contextmenu', e => e.preventDefault());
    el.addEventListener('click', e => {
      if (long || pinching()) { e.preventDefault(); return; }
      onOpen(b, el);
    });
    return el;
  }

  let raf = 0;
  scroller.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }, { passive: true });
  // pinching: the bookcase is stretched as the fingers move, then laid out again at the new size
  // with the place between the fingers kept where it was
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  scroller.addEventListener('touchstart', e => {
    if (e.touches.length !== 2 || !sections.length) return;
    const r = scroller.getBoundingClientRect();
    const fx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
    const fy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
    pinch = { d0: dist(e.touches), z0: zoom, z: zoom, fy, at: (scroller.scrollTop + fy) / height };
    for (const s of content.querySelectorAll('.spine.pressed')) s.classList.remove('pressed');
    content.style.transformOrigin = `${fx}px ${scroller.scrollTop + fy}px`;
  }, { passive: true });
  scroller.addEventListener('touchmove', e => {
    if (!pinch || e.touches.length < 2) return;
    e.preventDefault();
    pinch.z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, pinch.z0 * dist(e.touches) / pinch.d0));
    content.style.transform = `scale(${pinch.z / pinch.z0})`;
  }, { passive: false });
  const endPinch = e => {
    if (!pinch || e.touches.length >= 2) return;
    const p = pinch;
    pinch = null;
    pinchedAt = Date.now();
    content.style.transform = '';
    if (Math.abs(p.z - zoom) < 0.02) return;
    zoom = Math.round(p.z * 100) / 100;
    try { localStorage.setItem('shelfZoom', String(zoom)); } catch (_) { /* not kept */ }
    rows.clear();
    layout();
    scroller.scrollTop = Math.max(0, p.at * height - p.fy);
    render();
  };
  scroller.addEventListener('touchend', endPinch);
  scroller.addEventListener('touchcancel', endPinch);

  let lastW = 0;
  new ResizeObserver(() => {
    if (scroller.clientWidth === lastW) { render(); return; }
    lastW = scroller.clientWidth;
    rows.clear();
    if (sections.length) layout();
  }).observe(scroller);

  return {
    /** Re-reads the sections and counts (after books or sections change). */
    async refresh() {
      rows.clear();
      const keep = scroller.scrollTop;
      await load();
      scroller.scrollTop = keep;
      render();
    },
    sections: () => sections,
    scrollToSection(id) {
      const it = items.find(i => i.kind === 'head' && i.section.id === id);
      if (it) scroller.scrollTo({ top: it.y, behavior: 'smooth' });
    },
    /** Scrolls to a book and makes it glow for a moment. */
    async scrollToBook(book) {
      const idx = await db.indexInSection(book);
      const row = Math.floor(idx / geo.perRow);
      const it = items.find(i => i.kind === 'row' && i.section.id === book.category && i.row === row);
      if (!it) return;
      scroller.scrollTo({ top: Math.max(0, it.y - scroller.clientHeight / 3) });
      for (let tries = 0; tries < 30; tries++) {
        await new Promise(r => setTimeout(r, 50));
        const el = content.querySelector(`.spine[data-id="${CSS.escape(book.id)}"]`);
        if (el) { el.classList.add('glow'); setTimeout(() => el.classList.remove('glow'), 2400); return; }
      }
    },
    spineOf: id => content.querySelector(`.spine[data-id="${CSS.escape(id)}"]`),
  };
}

function shortAuthor(a) {
  if (!a) return '';
  const first = a.split(/,|&| and /)[0].trim();
  const parts = first.split(/\s+/);
  return parts.length > 1 ? parts[parts.length - 1] : first;
}

export function escapeHtml(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
