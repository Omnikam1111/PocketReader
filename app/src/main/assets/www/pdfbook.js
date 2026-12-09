// Reading a PDF into the same shape as the other books: a title, an author, a cover picture and
// chapters of plain blocks. A PDF is pages of positioned words, not paragraphs, so the words are
// put back into lines, the lines into paragraphs (by their spacing, indents and short last lines),
// running heads and page numbers are left out, words broken across lines are joined, and headings
// are found by their size. Chapters come from the PDF's bookmarks when it has them, otherwise from
// its "Chapter 3"-style headings, otherwise every few pages. The first page is the cover; pages that
// are only a picture (a map, a photo) are kept as pictures, and so are pictures among the text,
// each between the paragraphs it sits between.
//
// Scanned books work when they carry a text layer (an "OCR'd" PDF, as most scanned books online do).
// The PDF is read with Mozilla's pdf.js (vendor/pdfjs, Apache-2.0).

const VENDOR = new URL('./vendor/pdfjs/', import.meta.url).href;
let lib = null;
let vendorOverride = '';

async function pdfjs() {
  if (lib) return lib;
  lib = await import('./vendor/pdfjs/pdf.min.mjs');
  lib.GlobalWorkerOptions.workerSrc = VENDOR + 'pdf.worker.min.mjs';
  return lib;
}

/** For trying this outside the app (tests): use this pdf.js instead of the bundled one. */
export function usePdfjs(other, vendorUrl) { lib = other; vendorOverride = vendorUrl || ''; }

function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const quantile = (a, q) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

// a picture's caption: "■ Diagram of…" (a ■ in a font that doesn't say what it is comes out as "n"), "Figure 3", "Plate 40"
const CAPTION = /^(■|▪|◼|•\s|n\s+(?=[A-Z])|fig(ure)?\.?\s*\d|plate\s+\d|table\s+\d)/i;

const CHAPTER_LINE = /^\s*((chapter|book|part|volume|act|section)\s+([0-9ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|twenty[a-z-]*|thirty[a-z-]*)\b.{0,60}|prologue|epilogue|preface|introduction|foreword|afterword|acknowledge?ments|appendix\b.{0,40}|glossary|index|bibliography|contents|table of contents)\s*\.?\s*$/i;

// ---- words into lines --------------------------------------------------------------------------

/** One page's text items as lines: [{ text, x0, x1, y, h, chars }] in reading order, y downwards. */
function linesOf(items, vt, Util) {
  const words = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const t = Util.transform(vt, it.transform);
    if (Math.abs(t[1]) > Math.abs(t[0]) * 0.5) continue;          // turned sideways: a margin note, a spine
    const scale = Math.hypot(t[0], t[1]) / (Math.hypot(it.transform[0], it.transform[1]) || 1);
    const h = Math.hypot(t[2], t[3]) || it.height || 10;
    words.push({ str: it.str, x: t[4], y: t[5], w: (it.width || 0) * scale, h });
  }
  const lines = [];
  let line = null, last = null;
  for (const w of words) {
    const hh = Math.max(w.h, last ? last.h : 0);
    const same = line && Math.abs(w.y - last.y) < 0.55 * hh && w.x > last.x + 0.2 * hh && w.x < last.x + last.w + 5 * hh;
    if (!same) {
      line = { parts: [], x0: w.x, x1: w.x + w.w };
      lines.push(line);
    } else {
      const gap = w.x - (last.x + last.w);
      const prev = line.parts[line.parts.length - 1];
      if ((gap > 0.12 * hh || gap < -0.3 * hh) && !/\s$/.test(prev.str) && !/^\s/.test(w.str)) line.parts.push({ str: ' ', h: 0 });
    }
    line.parts.push(w);
    line.x1 = Math.max(line.x1, w.x + w.w);
    line.x0 = Math.min(line.x0, w.x);
    last = w;
  }
  return lines.map(made).filter(l => l.text);
}

/** A line from its words. */
function made(l) {
  const ws = l.parts.filter(p => p.h);
  const text = l.parts.map(p => p.str).join('').replace(/\s+/g, ' ').trim();
  return {
    text, x0: Math.min(...ws.map(p => p.x)), x1: Math.max(...ws.map(p => p.x + p.w)),
    y: median(ws.map(p => p.y)),
    h: median(ws.map(p => p.h)),
    chars: text.length,
    parts: l.parts,
  };
}

/** A page's lines in reading order (once its pictures' labels are out of them). */
function ordered(lines) {
  return readingOrder(splitColumns(lines, made)).map(l => { delete l.parts; return l; });
}

/**
 * Two columns drawn line by line across the page come out as lines running across both. Where
 * many lines have a wide gap at the same place (a column gap, not a scan's uneven spacing),
 * they are cut there.
 */
function splitColumns(lines, made) {
  const gapsOf = l => {
    const ws = l.parts.filter(p => p.h);
    const out = [];
    for (let i = 1; i < ws.length; i++) {
      const a = ws[i - 1].x + ws[i - 1].w, b = ws[i].x;
      if (b - a > 1.5 * l.h) out.push({ a, b, at: l.parts.indexOf(ws[i]) });
    }
    return out;
  };
  const text = lines.filter(l => l.chars > 10);
  if (text.length < 8) return lines;
  const h = median(text.map(l => l.h));
  // where the gaps are, in steps of a letter's height
  const bins = new Map();
  for (const l of text) for (const g of gapsOf(l)) for (let x = Math.ceil(g.a / h); x * h < g.b; x++) bins.set(x, (bins.get(x) || 0) + 1);
  let best = null;
  for (const [x, n] of bins) if (!best || n > best.n) best = { x: x * h, n };
  if (!best || best.n < Math.max(4, text.length * 0.3)) return lines;
  const out = [];
  for (const l of lines) {
    const g = gapsOf(l).find(g => g.a < best.x && g.b > best.x);
    if (!g) { out.push(l); continue; }
    const one = made({ parts: l.parts.slice(0, g.at) }), two = made({ parts: l.parts.slice(g.at) });
    if (one.text) out.push(one);
    if (two.text) out.push(two);
  }
  return out;
}

// ---- reading order ------------------------------------------------------------------------------
// A PDF keeps its text in the order the program that made it drew it, which is usually, but not
// always, the order it is read in: paragraphs drawn bottom up or one out of place, two columns
// drawn line by line across the page, the right column before the left. So the page's layout is
// worked out (one column, or two with a gap between them, and lines that span both) and, when the
// drawn order disagrees with it, the layout's order is used. A page drawn in order is left alone.

/** The x of a gap between two columns, or null for one column. */
function gutter(lines) {
  const body = lines.filter(l => l.chars >= 3);
  if (body.length < 8) return null;
  const left = Math.min(...body.map(l => l.x0)), right = Math.max(...body.map(l => l.x1));
  const width = right - left;
  if (width <= 0) return null;
  let best = null;
  const steps = 80;
  for (let i = Math.round(steps * 0.3); i <= Math.round(steps * 0.7); i++) {
    const x = left + (width * i) / steps;
    // a line crossing the gap means it isn't one, unless it is one that spans both columns
    // anyway: a caption, a page number, a dictionary's guide words, a centred heading
    const spans = l => CAPTION.test(l.text) || PAGE_NO.test(l.text) || guideWords(l.text) ||
      (l.chars < 60 && Math.abs((l.x0 + l.x1) / 2 - (left + right) / 2) < 0.08 * width);
    const across = body.filter(l => l.x0 < x - 1 && l.x1 > x + 1 && !spans(l)).length;
    const L = body.filter(l => l.x1 <= x), R = body.filter(l => l.x0 >= x);
    if (L.length < 4 || R.length < 4) continue;
    const lc = L.reduce((n, l) => n + l.chars, 0), rc = R.reduce((n, l) => n + l.chars, 0);
    if (Math.min(lc, rc) < 0.2 * (lc + rc)) continue;        // a column is more than a few notes in a margin
    // the lines either side must sit side by side (share heights), not one above the other
    const top = Math.max(Math.min(...L.map(l => l.y)), Math.min(...R.map(l => l.y)));
    const bottom = Math.min(Math.max(...L.map(l => l.y)), Math.max(...R.map(l => l.y)));
    if (bottom - top < 3 * median(body.map(l => l.h))) continue;
    if (across > Math.max(2, body.length * 0.08)) continue;
    const gap = Math.min(...R.map(l => l.x0)) - Math.max(...L.map(l => l.x1));
    if (!best || across < best.across || (across === best.across && gap > best.gap)) best = { x, across, gap };
  }
  return best ? best.x : null;
}

/** Marks a column's lines with its edges, which their indents and short last lines are measured by. */
function column(lines) {
  const full = lines.filter(l => l.chars > 25);
  const src = full.length >= 3 ? full : lines;
  const cl = full.length >= 3 ? quantile(src.map(l => l.x0), 0.2) : Math.min(...src.map(l => l.x0));
  const cr = full.length >= 3 ? quantile(src.map(l => l.x1), 0.8) : Math.max(...src.map(l => l.x1));
  for (const l of lines) { l.cl = cl; l.cr = cr; }
  return lines;
}

/** Lines at the same height side by side in one column (a word drawn apart): one line again. */
function joinSameHeight(lines) {
  const out = [];
  for (const l of [...lines].sort((a, b) => a.y - b.y || a.x0 - b.x0)) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(l.y - prev.y) < 0.3 * Math.max(l.h, prev.h) && l.x0 >= prev.x1 - 0.5 * l.h && l.x0 - prev.x1 < 3 * l.h) {
      prev.text += ' ' + l.text;
      prev.x1 = Math.max(prev.x1, l.x1);
      prev.chars = prev.text.length;
    } else {
      out.push({ ...l });
    }
  }
  return out;
}

function readingOrder(lines) {
  if (lines.length < 3) return lines;
  const g = gutter(lines);
  let laid;
  if (g == null) {
    laid = joinSameHeight(lines);
  } else {
    // bands between lines that span both columns (a title, a picture's caption): in each, the
    // left column top to bottom, then the right
    const spanning = lines.filter(l => l.x0 < g - 1 && l.x1 > g + 1).sort((a, b) => a.y - b.y);
    laid = [];
    let from = -Infinity;
    for (const cut of [...spanning, null]) {
      const to = cut ? cut.y : Infinity;
      const band = lines.filter(l => !(l.x0 < g - 1 && l.x1 > g + 1) && l.y > from && l.y <= to);
      laid.push(...column(joinSameHeight(band.filter(l => (l.x0 + l.x1) / 2 < g))), ...column(joinSameHeight(band.filter(l => (l.x0 + l.x1) / 2 >= g))));
      if (cut) laid.push(cut);
      from = to;
    }
  }
  // Keep the drawn order unless it clearly goes against the layout: a line of text jumping back up
  // its column by more than a couple of lines, or going back to the column before. Small slips
  // (a skewed scan, a note in the margin, a drop capital) don't count: the drawn order is kept.
  const key = l => l.text + '|' + Math.round(l.y) + '|' + Math.round(l.x0);
  const at = new Map();
  laid.forEach((l, i) => at.set(key(l), i));
  const left = Math.min(...lines.map(l => l.x0)), right = Math.max(...lines.map(l => l.x1));
  const colOf = l => { const t = laid[at.get(key(l))]; return t && t.cl != null ? t.cl : null; };
  const body = l => {
    const t = laid[at.get(key(l))] || l;
    const w = t.cl != null ? t.cr - t.cl : right - left;
    return l.chars >= 20 && l.x1 - l.x0 >= 0.5 * w;
  };
  let back = 0, prev = null;
  for (const l of lines) {
    if (!at.has(key(l)) || !body(l)) continue;          // joined with another, or not a line of the text
    if (prev) {
      const i = at.get(key(l)), j = at.get(key(prev));
      if (colOf(l) !== colOf(prev)) { if (i < j) back++; }
      else if (i < j && l.y < prev.y - 1.5 * Math.max(l.h, prev.h)) back++;
    }
    prev = l;
  }
  if (back) return laid;
  // the drawn order is right: keep it, with the columns' edges
  for (const l of lines) {
    const twin = laid[at.get(l.text + '|' + Math.round(l.y) + '|' + Math.round(l.x0))];
    if (twin && twin.cl != null) { l.cl = twin.cl; l.cr = twin.cr; }
  }
  return lines;
}

// ---- tidying OCR -------------------------------------------------------------------------------

function tidy(s) {
  return s
    .replace(/­/g, '')
    .replace(/^n\s+(?=[A-Z][a-z]|[A-Z]{2})/, '')                   // a caption's ■ that came out as "n"
    .replace(/(^|[\s"“‘(])\|(?=[\s,.;:!?’'”)]|$)/g, '$1I')       // OCR reads a lone "I" as "|"
    .replace(/ ([,.;:!?])(?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Running heads and page numbers: a line at the top or bottom of the page, if it is a number or comes back on several pages. */
function headKey(text) {
  return text.toLowerCase().replace(/[0-9]+/g, '#').replace(/\b[ivxlc]+\b/g, '#').replace(/[^a-z#]+/g, '');
}
// a dictionary's guide words at the top of a page, "SKY . . . . . . sleep" (not a contents line,
// which ends in a page number)
const GUIDE_LEADERS = /^\S+(\s+\S+){0,3}\s*(\.\s*){6,}\s*\S+(\s+\S+){0,3}$/;
const guideWords = t => GUIDE_LEADERS.test(t) && !/(\d|\s[ivxlc]+)\s*$/i.test(t);
const PAGE_NO = /^\s*(page\s*)?([0-9]{1,4}|[ivxlcdm]{1,7})(\s*(of|\/)\s*[0-9]+)?\s*$/i;

function edgeLines(page) {
  const out = [];
  const { lines, height } = page;
  for (let i = 0; i < Math.min(2, lines.length); i++) if (lines[i].y < height * 0.12) out.push(lines[i]);
  for (let i = Math.max(0, lines.length - 2); i < lines.length; i++) if (lines[i].y > height * 0.88 && !out.includes(lines[i])) out.push(lines[i]);
  return out;
}

function dropRunningHeads(pages) {
  const count = new Map();
  for (const p of pages) {
    const seen = new Set();
    for (const l of edgeLines(p)) {
      const k = headKey(l.text);
      if (k && !seen.has(k)) { seen.add(k); count.set(k, (count.get(k) || 0) + 1); }
    }
  }
  for (const p of pages) {
    const drop = new Set(edgeLines(p).filter(l => PAGE_NO.test(l.text) || (l.y < p.height * 0.12 && guideWords(l.text)) || (l.chars < 140 && (count.get(headKey(l.text)) || 0) >= 3)));
    p.lines = p.lines.filter(l => !drop.has(l));
  }
}

// a line that starts with who is speaking: "Q:", "Interviewer:", "HAMLET."
const SPEAKER = /^(Q|A|[A-Z][A-Za-z’']{1,15}|[A-Z]{2,15})[:.]\s+\S/;

/** Specks and stray marks read as text (a scan's dust, a reader's pencil): mostly not letters. */
function noise(t) {
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (t.length < 4) return letters < 2 && !/^\d+$/.test(t) && !/^[*•◆❖⁂~]+$/.test(t);
  return t.length < 60 && letters / t.length < 0.5;
}

/** Whether a short line reads as a heading rather than a scan's mistake: words, mostly capitalised. */
function headingLike(t) {
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (letters < 2 || letters / t.length < 0.6) return false;
  if (CHAPTER_LINE.test(t) || /^[\dIVXLC]+\.?$/.test(t)) return true;
  const words = t.split(/\s+/).filter(w => /\p{L}{3,}/u.test(w));
  const upper = !/\p{Ll}/u.test(t);
  if (!words.length || !(words.some(w => /\p{L}{4,}/u.test(w)) || upper && letters >= 4)) return false;
  const caps = words.filter(w => /^[^\p{L}]*\p{Lu}/u.test(w)).length;
  return caps / words.length >= 0.75;
}

// ---- lines into paragraphs ---------------------------------------------------------------------

function paragraphs(pages, docH) {
  // each page's text size (scans give every page its own), text column and line spacing
  for (const p of pages) {
    const sizes = new Map();
    for (const l of p.lines) { const k = Math.round(l.h); sizes.set(k, (sizes.get(k) || 0) + l.chars); }
    const top = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0];
    p.bodyH = top && top[1] > 300 && Math.abs(top[0] - docH) < docH * 0.3 ? top[0] : docH;
    for (const l of p.lines) l.r = l.h / p.bodyH;
    const bodyH = p.bodyH;
    const full = p.lines.filter(l => l.chars > 25 && Math.abs(l.h - bodyH) < bodyH * 0.25);
    p.left = full.length >= 3 ? quantile(full.map(l => l.x0), 0.2) : (p.lines.length ? Math.min(...p.lines.map(l => l.x0)) : 0);
    p.right = full.length >= 3 ? quantile(full.map(l => l.x1), 0.8) : (p.lines.length ? Math.max(...p.lines.map(l => l.x1)) : p.width);
    const gaps = [];
    for (let i = 1; i < p.lines.length; i++) {
      const a = p.lines[i - 1], b = p.lines[i];
      if (Math.abs(a.h - bodyH) < bodyH * 0.25 && Math.abs(b.h - bodyH) < bodyH * 0.25 && b.y > a.y) gaps.push(b.y - a.y);
    }
    p.gap = gaps.length >= 3 ? median(gaps) : 0;
  }
  const docGap = median(pages.map(p => p.gap).filter(Boolean)) || docH * 1.3;

  const paras = [];     // { text, h, page, lines, first }
  let cur = null;
  let prev = null, prevPage = null;
  const push = () => { if (cur) paras.push(cur); cur = null; };
  for (const p of pages) {
    const gap = p.gap || docGap;
    const width = Math.max(1, p.right - p.left);
    p.lines.forEach((l, i) => {
      let fresh = !cur;
      if (!fresh) {
        const samePage = prevPage === p;
        const hp = prev.h, hb = l.h;
        const sizeChange = Math.abs(l.r - prev.r) > 0.18 * Math.max(l.r, prev.r);
        const speaker = SPEAKER.test(l.text) && /[.?!”’")\]]$/.test(prev.text);
        // measured against the line's own column when the page has two
        const pl = prev.cl ?? prevPage.left, prr = prev.cr ?? prevPage.right;
        const ll = l.cl ?? p.left, lr = l.cr ?? p.right, lw = Math.max(1, lr - ll);
        const short = prev.x1 < prr - Math.max(4 * hp, 0.15 * (prr - pl));
        const indent = l.x0 - ll > Math.max(1.2 * hb, 0.03 * lw);
        const prevIndent = prev.x0 - pl > Math.max(1.2 * hp, 0.03 * (prr - pl));
        const bigGap = samePage && l.y - prev.y > gap * 1.45 && (prev.cl === l.cl);
        const centred = l.x0 - ll > 0.12 * lw && lr - l.x1 > 0.12 * lw;
        fresh = sizeChange || speaker || short || bigGap || centred || (indent && !prevIndent) || (indent && short) || !samePage && i === 0 && indent;
        if (!fresh && /\p{L}[-‐\u00ad]$/u.test(cur.text) && /^\p{Ll}/u.test(l.text)) {
          cur.text = cur.text.slice(0, -1) + l.text;                  // a word broken across lines
        } else if (!fresh) {
          cur.text += ' ' + l.text;
        }
        if (!fresh) { cur.hs.push(l.r); cur.lines++; }
      }
      if (fresh) {
        push();
        cur = { text: l.text, hs: [l.r], page: p.n, top: l.y - l.h, lines: 1, firstOnPage: i === 0, x0: l.x0, x1: l.x1, left: p.left, right: p.right, cl: l.cl, cr: l.cr };
      }
      prev = l; prevPage = p;
    });
  }
  push();
  return paras.map(q => ({ ...q, text: tidy(q.text), size: median(q.hs) })).filter(q => !noise(q.text));
}

// ---- pictures ----------------------------------------------------------------------------------

/** A page drawn as a JPEG (or null when it is blank or cannot be drawn here). */
async function drawPage(page, longSide, checkBlank) {
  if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') return null;
  const base = page.getViewport({ scale: 1 });
  const scale = longSide / Math.max(base.width, base.height);
  const vp = page.getViewport({ scale });
  const w = Math.max(1, Math.round(vp.width)), h = Math.max(1, Math.round(vp.height));
  const canvas = typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: checkBlank });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  try {
    await page.render({ canvas, canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
  } catch (e) {
    console.warn('pdf page picture', e);
    return null;
  }
  if (checkBlank) {
    // blank if almost every pixel is close to the paper's colour
    const px = ctx.getImageData(0, 0, w, h).data;
    let ink = 0, n = 0;
    for (let i = 0; i < px.length; i += 4 * 7) {
      n++;
      if (px[i] + px[i + 1] + px[i + 2] < 600) ink++;
    }
    if (ink / n < 0.004) return null;
  }
  const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 })
    : await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.82));
  canvas.width = canvas.height = 0;
  return blob;
}

/**
 * The pictures drawn on a page (photos, drawings): their boxes in page coordinates (y downwards,
 * as the text lines), worked out from where pdf.js draws each image.
 */
async function picturesOn(page, P, vp) {
  const O = P.OPS, mul = P.Util.transform;
  let ops;
  try { ops = await page.getOperatorList(); } catch (_) { return []; }
  const stack = [];
  let m = [1, 0, 0, 1, 0, 0];
  const boxes = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], a = ops.argsArray[i];
    if (fn === O.save) stack.push(m);
    else if (fn === O.restore) m = stack.pop() || m;
    else if (fn === O.transform) m = mul(m, a);
    else if (fn === O.paintFormXObjectBegin) { stack.push(m); if (a && Array.isArray(a[0]) && a[0].length === 6) m = mul(m, a[0]); }
    else if (fn === O.paintFormXObjectEnd) m = stack.pop() || m;
    else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject) {
      // an image fills the unit square of its matrix
      const t = mul(vp.transform, m);
      const xs = [], ys = [];
      for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) { xs.push(t[0] * x + t[2] * y + t[4]); ys.push(t[1] * x + t[3] * y + t[5]); }
      const box = {
        x0: Math.max(0, Math.min(...xs)), x1: Math.min(vp.width, Math.max(...xs)),
        y0: Math.max(0, Math.min(...ys)), y1: Math.min(vp.height, Math.max(...ys)),
      };
      if (box.x1 > box.x0 && box.y1 > box.y0) boxes.push(box);
    }
  }
  // pieces of one picture (a photo drawn in strips) and pictures drawn close together (panels A
  // and B of one figure) are one picture; joined until nothing more joins
  const gap = 10;
  let joined = boxes.filter(b => (b.x1 - b.x0) * (b.y1 - b.y0) < 0.6 * vp.width * vp.height).map(b => ({ ...b }));
  const whole = boxes.filter(b => (b.x1 - b.x0) * (b.y1 - b.y0) >= 0.6 * vp.width * vp.height);   // a scanned page stays apart
  for (let again = true; again;) {
    again = false;
    for (let i = 0; i < joined.length && !again; i++) {
      for (let j = i + 1; j < joined.length; j++) {
        const a = joined[i], b = joined[j];
        if (b.x0 <= a.x1 + gap && b.x1 >= a.x0 - gap && b.y0 <= a.y1 + gap && b.y1 >= a.y0 - gap) {
          a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1); a.y0 = Math.min(a.y0, b.y0); a.y1 = Math.max(a.y1, b.y1);
          joined.splice(j, 1);
          again = true;
          break;
        }
      }
    }
  }
  return [...joined, ...whole];
}

/** A part of a page (a picture's box), drawn as a JPEG: only that part is drawn, at its own size. */
async function drawBox(page, box, longSide = 1600) {
  if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') return null;
  const bw = box.x1 - box.x0, bh = box.y1 - box.y0;
  const scale = Math.min(4, longSide / Math.max(bw, bh));
  const w = Math.max(1, Math.round(bw * scale)), h = Math.max(1, Math.round(bh * scale));
  // the page moved so the box is at the canvas's corner; the rest falls off the canvas
  const vp = page.getViewport({ scale, offsetX: -box.x0 * scale, offsetY: -box.y0 * scale });
  const canvas = typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  try {
    await page.render({ canvas, canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
  } catch (e) {
    console.warn('pdf picture', e);
    return null;
  }
  const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
    : await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
  canvas.width = canvas.height = 0;
  return blob;
}

/**
 * A picture's labels: the bits of text printed around it (a diagram's "Epidermis", "Hair shaft"),
 * found by growing out from the picture a line at a time. They are taken out of the page's lines
 * and the picture's box grows to hold them; their words are returned (the picture's description).
 * A label is short, or a few labels spread out along one line. Not labels: a caption ("■ Diagram
 * of…", "Figure 3"), which stays as text under the picture, and a short line in the text's flow
 * (in the rhythm of the running text, lined up with it: a paragraph's last line, a short entry).
 */
function withLabels(f, page) {
  const box = f.box;
  const long = page.lines.filter(l => l.chars > 25);
  const bh = median((long.length ? long : page.lines).map(l => l.h)) || 10;
  // spread out: far wider than its letters (labels side by side, with lines drawn between)
  const sparse = l => l.x1 - l.x0 > l.chars * 0.5 * l.h * 1.6;
  const textWidth = long.length >= 3 ? quantile(long.map(l => l.x1), 0.8) - quantile(long.map(l => l.x0), 0.2) : page.width;
  const running = l => l.chars > 25 && !sparse(l) && l.x1 - l.x0 > 0.25 * textWidth;
  const caption = l => CAPTION.test(l.text);
  // the text's flow: running lines, and the short lines that follow on from them in the same
  // rhythm and lined up with them (a paragraph's last line, a dictionary's short entries)
  const flow = new Set(page.lines.filter(running));
  for (let more = true; more;) {
    more = false;
    for (const l of page.lines) {
      if (flow.has(l)) continue;
      for (const o of flow) {
        if (Math.abs(o.y - l.y) <= 1.6 * Math.max(o.h, l.h) && (Math.abs(o.x0 - l.x0) < 2 * l.h || (o.x1 > l.x0 && o.x0 < l.x1))) {
          flow.add(l); more = true; break;
        }
      }
    }
  }
  const partOfParagraph = l => flow.has(l);
  const taken = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of page.lines) {
      if (taken.has(l) || caption(l) || PAGE_NO.test(l.text) || guideWords(l.text) || (l.chars > 40 && !sparse(l))) continue;
      const top = l.y - l.h, bottom = l.y + 0.25 * l.h;
      const near = bottom > box.y0 - 2.2 * bh && top < box.y1 + 2.2 * bh &&
        l.x1 > box.x0 - 0.25 * page.width && l.x0 < box.x1 + 0.25 * page.width;
      if (!near || partOfParagraph(l)) continue;
      taken.add(l);
      box.x0 = Math.min(box.x0, l.x0); box.x1 = Math.max(box.x1, l.x1);
      box.y0 = Math.min(box.y0, top); box.y1 = Math.max(box.y1, bottom);
      grew = true;
    }
  }
  // a little room around it, inside the page
  const pad = 0.4 * bh;
  box.x0 = Math.max(0, box.x0 - pad); box.y0 = Math.max(0, box.y0 - pad);
  box.x1 = Math.min(page.width, box.x1 + pad); box.y1 = Math.min(page.height, box.y1 + pad);
  page.lines = page.lines.filter(l => !taken.has(l));
  return [...taken].sort((a, b) => a.y - b.y || a.x0 - b.x0).map(l => l.text).join(', ');
}

// ---- drawing a picture when the reader needs it --------------------------------------------------

/**
 * Opens a PDF for drawing its pictures, reading only the parts of the file it needs: `size` is
 * the file's size, `read(from, to)` gives those bytes. Returns pdf.js's loading task.
 */
export async function openByParts(size, read) {
  const P = await pdfjs();
  const vendor = vendorOverride || VENDOR;
  class Parts extends P.PDFDataRangeTransport {
    requestDataRange(begin, end) {
      read(begin, end).then(chunk => this.onDataRange(begin, chunk), e => console.warn('pdf part', e));
    }
  }
  return P.getDocument({
    range: new Parts(size, null),
    rangeChunkSize: 256 * 1024,
    disableAutoFetch: true, disableStream: true,
    wasmUrl: vendor + 'wasm/', cMapUrl: vendor + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: vendor + 'standard_fonts/', iccUrl: vendor + 'iccs/',
    isEvalSupported: false, enableXfa: false,
  });
}

/** Opens a PDF for drawing from its whole file (when reading it by parts didn't work). */
export async function openWhole(bytes) {
  const P = await pdfjs();
  const vendor = vendorOverride || VENDOR;
  return P.getDocument({
    data: bytes, wasmUrl: vendor + 'wasm/', cMapUrl: vendor + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: vendor + 'standard_fonts/', iccUrl: vendor + 'iccs/', isEvalSupported: false, enableXfa: false,
  });
}

/** One picture ({ page, box: [x0, y0, x1, y1] }) of an open PDF, drawn as a JPEG `longSide` pixels long. */
export async function drawPicture(doc, { page: n, box }, longSide) {
  const page = await doc.getPage(n);
  try {
    return await drawBox(page, { x0: box[0], y0: box[1], x1: box[2], y1: box[3] }, longSide);
  } finally {
    page.cleanup();
  }
}

// ---- the book's name ---------------------------------------------------------------------------

const JUNK_TITLE = /^(untitled|microsoft (word|powerpoint)|document\d*|book\d*|title|print|scan|img|doc\d*)\b|\.(docx?|pdf|indd|qxd|rtf|tex|dvi)$|^[\W\d_]*$/i;

function nameFromFile(fileName) {
  // "_OceanofPDF.com_Title_-_Author.pdf": the site it came from left out
  let n = fileName.replace(/\.pdf$/i, '')
    .replace(/(www\.)?[a-z0-9-]+\.(com|org|net|ru|io|to|lol|se|li)(?![a-z0-9])/gi, ' ')
    .replace(/\b(z-?lib(rary)?|libgen|annas?-archive)\b/gi, ' ')
    .replace(/[_+]+/g, ' ')
    .replace(/\s+/g, ' ').replace(/^[\s\-–—.,]+|[\s\-–—.,]+$/g, '').trim();
  const m = n.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { title: m[1].trim(), author: m[2].trim() } : { title: n, author: '' };
}

// ---- reading ------------------------------------------------------------------------------------

/**
 * Reads a PDF. `onProgress({ page, pages })` is told as pages are read. With `lazy`, its pictures
 * are only where they are in the PDF (the reader draws them when needed: drawPicture below);
 * without, they are drawn now and kept in memory.
 */
export async function readPdf(bytes, fileName = '', onProgress, { lazy = false } = {}) {
  const P = await pdfjs();
  const vendor = vendorOverride || VENDOR;
  const task = P.getDocument({
    data: bytes,                // not copied: a big PDF is big enough once (pdf.js may take it over)
    wasmUrl: vendor + 'wasm/',
    cMapUrl: vendor + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: vendor + 'standard_fonts/',
    iccUrl: vendor + 'iccs/',
    isEvalSupported: false,
    enableXfa: false,
  });
  const doc = await task.promise.catch(e => {
    if (e && e.name === 'PasswordException') throw new Error('this PDF is locked with a password');
    throw new Error('this PDF could not be read (' + (e && e.message || e) + ')');
  });
  try {
    return await readDoc(P, doc, fileName, onProgress, lazy);
  } finally {
    task.destroy();
  }
}

async function readDoc(P, doc, fileName, onProgress, lazy) {
  const N = doc.numPages;

  // the title and author: the PDF's own, unless they are a word processor's leftovers
  let title = '', author = '', subjects = [];
  try {
    const { info, metadata } = await doc.getMetadata();
    title = (metadata && metadata.get('dc:title')) || info.Title || '';
    author = (metadata && metadata.get('dc:creator')) || info.Author || '';
    if (Array.isArray(author)) author = author.join(', ');
    if (info.Keywords) subjects = String(info.Keywords).split(/[,;]/).map(s => s.trim()).filter(Boolean);
  } catch (_) { /* no metadata */ }
  title = String(title || '').trim(); author = String(author || '').trim();
  if (JUNK_TITLE.test(title)) title = '';
  if (/^(unknown|admin(istrator)?|user|owner|author)$/i.test(author)) author = '';
  if (!title) {
    const f = nameFromFile(fileName);
    title = f.title;
    if (!author) author = f.author;
  }

  // Every page: its lines, and where its pictures are (from the page's drawing). A picture's labels
  // (a diagram's "Epidermis", "Hair shaft", printed around it as text) come out of the lines and
  // into the picture before the reading order is worked out, as scattered labels would look like
  // extra columns. Each page is let go as soon as it is read: a long book is a lot of pages.
  // A scanned book is a picture of each page with its words laid over it, with no separate
  // pictures to find (and looking would mean decoding every page): its first pages with text
  // tell, and then the looking stops.
  const pages = [];
  const found = [];
  let textSeen = 0, scanSeen = 0, looking = true;
  for (let n = 1; n <= N; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const p = { n, width: vp.width, height: vp.height, lines: linesOf(tc.items, vp.transform, P.Util) };
    const chars = p.lines.reduce((t, l) => t + l.chars, 0);
    if (looking && chars > 20) {
      const boxes = await picturesOn(page, P, vp);
      const area = vp.width * vp.height;
      textSeen++;
      if (boxes.some(b => (b.x1 - b.x0) * (b.y1 - b.y0) > 0.6 * area)) scanSeen++;
      if (textSeen >= 6 && scanSeen >= 0.6 * textSeen) looking = false;     // a scanned book
      else {
        const here = [];
        for (const b of boxes) {
          const w = b.x1 - b.x0, h = b.y1 - b.y0;
          if (w * h > 0.6 * area) continue;                         // the page itself, scanned
          if (w * h < 0.004 * area || w < 36 || h < 30) continue;   // a speck: a bullet, an ornament (under half an inch)
          const f = { page: n, box: { ...b }, sig: [b.x0, b.y0, w, h].map(v => Math.round(v / 6)).join(',') };
          f.labels = withLabels(f, p);
          here.push(f);
        }
        // pictures whose labels bring them together (two views sharing a label, panels A and B) are one
        for (let again = true; again;) {
          again = false;
          for (let i = 0; i < here.length && !again; i++) {
            for (let j = i + 1; j < here.length; j++) {
              const a = here[i].box, b = here[j].box;
              if (b.x0 < a.x1 + 4 && b.x1 > a.x0 - 4 && b.y0 < a.y1 + 4 && b.y1 > a.y0 - 4) {
                a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1); a.y0 = Math.min(a.y0, b.y0); a.y1 = Math.max(a.y1, b.y1);
                here[i].labels = [here[i].labels, here[j].labels].filter(Boolean).join(', ');
                here.splice(j, 1);
                again = true;
                break;
              }
            }
          }
        }
        found.push(...here);
      }
    }
    p.lines = ordered(p.lines);
    pages.push(p);
    page.cleanup();
    if (onProgress && (n % 4 === 0 || n === N)) onProgress({ page: n, pages: N });
  }
  if (!looking) found.length = 0;          // a scan's first pages: nothing to keep
  const allChars = pages.reduce((s, p) => s + p.lines.reduce((t, l) => t + l.chars, 0), 0);
  if (allChars < 200) {
    throw new Error('this PDF is only pictures of pages, with no text in it. Run it through OCR ' +
      '(to make a "searchable PDF") and add it again');
  }

  // the size of the body text: the size most of the characters are in
  const bySize = new Map();
  for (const p of pages) for (const l of p.lines) { const k = Math.round(l.h); bySize.set(k, (bySize.get(k) || 0) + l.chars); }
  const bodyH = [...bySize.entries()].sort((a, b) => b[1] - a[1])[0][0];

  dropRunningHeads(pages);

  // Pictures: with `lazy`, only where each one is ({ pdf: { page, box } }): the reader draws it
  // from the PDF when its page comes up, so nothing is drawn or kept now. Without it (trying
  // things out), each is drawn now and kept in memory.
  const pictures = {};
  const keep = async (key, draw, page, box) => {
    if (lazy) {
      pictures[key] = { pdf: { page, box: [box.x0, box.y0, box.x1, box.y1].map(v => Math.round(v * 10) / 10) } };
      return true;
    }
    const blob = await draw().catch(e => { console.warn('pdf picture', e); return null; });
    if (!blob) return false;
    pictures[key] = blob;
    return true;
  };
  const withPage = async (n, fn) => {
    const page = await doc.getPage(n);
    try { return await fn(page); } finally { page.cleanup(); }
  };

  // the cover: the first page, drawn
  let cover = null;
  try {
    const blob = await withPage(1, page => drawPage(page, 1400, false));
    if (blob) cover = new Uint8Array(await blob.arrayBuffer());
  } catch (e) { console.warn('pdf cover', e); }
  const firstChars = pages[0].lines.reduce((t, l) => t + l.chars, 0);
  // a cover's words (a few short lines: the title, the author) are on the cover picture already
  if (cover && firstChars < 400 && !pages[0].lines.some(l => l.chars > 60)) pages[0].lines = [];

  // pages that are only a picture
  const pagePicture = {};
  for (const p of pages) {
    if (p.n === 1 && cover) continue;
    const chars = p.lines.reduce((t, l) => t + l.chars, 0);
    if (chars > 20) continue;
    const key = 'page' + p.n;
    if (lazy && !(await withPage(p.n, page => drawPage(page, 240, true)).catch(() => null)) && typeof document !== 'undefined') continue;   // blank
    if (await keep(key, () => withPage(p.n, page => drawPage(page, 1600, true)), p.n, { x0: 0, y0: 0, x1: p.width, y1: p.height })) {
      pagePicture[p.n] = key;
      p.lines = [];
    }
  }

  // pictures among the text, found above. Left out: ones in the same place on many pages (a
  // logo, a border)
  const repeats = new Map();
  for (const f of found) repeats.set(f.sig, (repeats.get(f.sig) || 0) + 1);
  const figures = found.filter(f => repeats.get(f.sig) < 3);

  // each picture drawn on its own (only its part of the page) and kept straight away
  const inText = [];
  const count = {};
  let done = 0;
  for (const f of figures) {
    count[f.page] = (count[f.page] || 0) + 1;
    const key = `fig${f.page}-${count[f.page]}`;
    if (await keep(key, () => withPage(f.page, page => drawBox(page, f.box)), f.page, f.box)) {
      inText.push({ page: f.page, top: f.box.y0, key, alt: f.labels });
    }
    if (onProgress && !lazy) onProgress({ page: f.page, pages: N, phase: 'pictures', done: ++done, of: figures.length });
  }
  inText.sort((a, b) => a.page - b.page || a.top - b.top);

  // paragraphs and headings
  const paras = paragraphs(pages, bodyH);
  const blocks = [];     // with the page each starts on
  const pagesWithPictures = Object.keys(pagePicture).map(Number);
  // Each picture goes before the first paragraph that starts below its top (or level with it, as a
  // picture beside a paragraph is) in its own column: on a page in two columns, a picture in the
  // right column waits for the right column's text. A picture across both columns goes before the
  // first paragraph below it in either.
  const before = new Map();            // paragraph index → pictures to put before it
  const after = [];                    // pictures with no paragraph below them anywhere
  for (const pic of inText) {
    const box = figures.find(f => f.page === pic.page && f.box.y0 === pic.top)?.box;
    const mid = box ? (box.x0 + box.x1) / 2 : null;
    const fits = q => q.cl == null || mid == null || (box.x1 - box.x0 > 0.6 * (q.right - q.left)) || (mid >= q.cl - 4 && mid <= q.cr + 4);
    let at = paras.findIndex(q => q.page === pic.page && pic.top <= q.top + 1.5 * bodyH && fits(q));
    if (at < 0) at = paras.findIndex(q => q.page > pic.page);
    if (at < 0) { after.push(pic); continue; }
    if (!before.has(at)) before.set(at, []);
    before.get(at).push(pic);
  }
  let pi = 0;
  for (const [qi, q] of paras.entries()) {
    while (pi < pagesWithPictures.length && pagesWithPictures[pi] <= q.page) {
      blocks.push({ tag: 'img', html: '', text: '', img: pagePicture[pagesWithPictures[pi]], alt: '', page: pagesWithPictures[pi] });
      pi++;
    }
    for (const pic of before.get(qi) || []) blocks.push({ tag: 'img', html: '', text: '', img: pic.key, alt: pic.alt || '', page: pic.page });
    const big = q.size;
    const short = q.text.length < 120 && q.lines <= 3;
    const named = q.text.length < 70 && CHAPTER_LINE.test(q.text);
    let tag = 'p';
    const looks = headingLike(q.text);
    if (short && looks && big >= 1.45) tag = 'h2';
    else if (short && looks && big >= 1.15) tag = 'h3';
    else if (named && (q.firstOnPage || big > 1.05)) tag = 'h3';
    blocks.push({ tag, html: esc(q.text), text: q.text, page: q.page, named, firstOnPage: q.firstOnPage, big });
  }
  for (; pi < pagesWithPictures.length; pi++) {
    blocks.push({ tag: 'img', html: '', text: '', img: pagePicture[pagesWithPictures[pi]], alt: '', page: pagesWithPictures[pi] });
  }
  for (const pic of after) blocks.push({ tag: 'img', html: '', text: '', img: pic.key, alt: pic.alt || '', page: pic.page });

  const chapters = await chaptersFromOutline(doc, blocks) || chaptersFromHeadings(blocks) || chaptersByPages(blocks);
  for (const c of chapters) for (const b of c.blocks) { delete b.page; delete b.named; delete b.firstOnPage; delete b.big; }
  return { title, author, subjects, series: '', seriesNo: '', cover, chapters: chapters.filter(c => c.blocks.length), pictures };
}

// ---- chapters ----------------------------------------------------------------------------------

/** From the PDF's bookmarks (their top level, or the level below when the top is a single entry). */
async function chaptersFromOutline(doc, blocks) {
  let outline;
  try { outline = await doc.getOutline(); } catch (_) { return null; }
  if (!outline || !outline.length) return null;
  if (outline.length === 1 && outline[0].items && outline[0].items.length > 1) outline = outline[0].items;
  const marks = [];
  for (const o of outline) {
    try {
      let dest = o.dest;
      if (typeof dest === 'string') dest = await doc.getDestination(dest);
      if (!Array.isArray(dest)) continue;
      const page = typeof dest[0] === 'number' ? dest[0] + 1 : (await doc.getPageIndex(dest[0])) + 1;
      marks.push({ page, title: (o.title || '').replace(/\s+/g, ' ').trim() });
    } catch (_) { /* a bookmark to nowhere */ }
  }
  marks.sort((a, b) => a.page - b.page);
  if (marks.length < 2) return null;
  const chapters = [];
  let k = -1;
  let cur = { title: '', blocks: [] };
  for (const b of blocks) {
    while (k + 1 < marks.length && b.page >= marks[k + 1].page) {
      k++;
      if (cur.blocks.length) chapters.push(cur);
      cur = { title: marks[k].title, blocks: [] };
    }
    cur.blocks.push(b);
  }
  if (cur.blocks.length) chapters.push(cur);
  chapters.forEach((c, i) => { if (!c.title) c.title = i === 0 ? 'Beginning' : 'Part ' + (i + 1); });
  return chapters;
}

/** From headings: a big heading, or a "Chapter 3" at the top of a page, starts a chapter. */
function chaptersFromHeadings(blocks) {
  const starts = (b, i) => b.tag !== 'img' && b.tag !== 'p' && (b.named && b.firstOnPage || b.tag === 'h2' && (b.firstOnPage || blocks[i - 1]?.page < b.page));
  const n = blocks.filter(starts).length;
  if (n < 2) return null;
  const chapters = [];
  let cur = { title: '', blocks: [] };
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (starts(b, i)) {
      if (cur.blocks.length) chapters.push(cur);
      // "Chapter 1" and the heading under it make the title together
      let title = b.text.replace(/[.:]$/, '');
      const next = blocks[i + 1];
      const capsLine = next && next.tag === 'p' && next.text.length < 60 && !/\p{Ll}/u.test(next.text) && headingLike(next.text);
      if (next && next.tag !== 'img' && (next.tag !== 'p' || capsLine) && next.page === b.page && next.text.length < 80 && !starts(next, i + 1)) {
        title += ': ' + next.text.replace(/[.:]$/, '');
        if (next.tag === 'p') { next.tag = 'h3'; }
      }
      b.tag = 'h2';
      cur = { title: title, blocks: [] };
    }
    cur.blocks.push(b);
  }
  if (cur.blocks.length) chapters.push(cur);
  if (!chapters[0].title) chapters[0].title = 'Beginning';
  return chapters;
}

/** Without bookmarks or headings: a chapter every few pages, at a page boundary. */
function chaptersByPages(blocks) {
  const chapters = [];
  let cur = null, n = 0;
  for (const b of blocks) {
    if (!cur || (n > 25000 && b.page !== cur.last && b.tag !== 'p') || (n > 30000 && b.page !== cur.last)) {
      if (cur) chapters.push(cur);
      cur = { first: b.page, last: b.page, blocks: [] };
      n = 0;
    }
    cur.blocks.push(b);
    cur.last = b.page;
    n += b.text.length;
  }
  if (cur) chapters.push(cur);
  return chapters.map(c => ({ title: c.first === c.last ? `Page ${c.first}` : `Pages ${c.first}–${c.last}`, blocks: c.blocks }));
}
