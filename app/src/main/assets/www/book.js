// Reading a book file into what the reader shows: a title, an author, a cover picture and a list
// of chapters, each a list of plain blocks (paragraphs, headings, quotes, pictures) with only
// simple inline styling (italic, bold, small capitals...). EPUB, PDF (pdfbook.js), Microsoft Reader
// .lit (lit.js), plain text and HTML.

const MAX_CHAPTER = 60000;   // characters; longer chapters are split so a page turn never lays out a novel

// ---- zip (EPUB is a zip) -----------------------------------------------------------------------

async function inflate(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
}

/** The files of a zip, by name; each read only when asked for. */
function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This EPUB is damaged (not a zip file).');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = new Map();
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
    files.set(name, { method, csize, local });
    p += 46 + nlen + xlen + clen;
  }
  const lower = new Map([...files.keys()].map(k => [k.toLowerCase(), k]));
  return {
    has: name => files.has(name) || lower.has(name.toLowerCase()),
    async bytes(name) {
      const f = files.get(name) || files.get(lower.get(name.toLowerCase()));
      if (!f) return null;
      const nlen = dv.getUint16(f.local + 26, true), xlen = dv.getUint16(f.local + 28, true);
      const start = f.local + 30 + nlen + xlen;
      const raw = bytes.subarray(start, start + f.csize);
      return f.method === 0 ? raw.slice() : await inflate(raw);
    },
    async text(name) {
      const b = await this.bytes(name);
      return b ? new TextDecoder().decode(b) : null;
    },
  };
}

// ---- paths -------------------------------------------------------------------------------------

function dirOf(path) { const i = path.lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i + 1); }

function join(base, rel) {
  rel = decodeURIComponent(rel.split('#')[0]);
  const parts = (rel.startsWith('/') ? rel.slice(1) : dirOf(base) + rel).split('/');
  const out = [];
  for (const s of parts) {
    if (s === '..') out.pop();
    else if (s !== '.' && s !== '') out.push(s);
  }
  return out.join('/');
}

function parseXml(text, type = 'application/xhtml+xml') {
  let doc = new DOMParser().parseFromString(text, type);
  if (doc.querySelector('parsererror')) doc = new DOMParser().parseFromString(text, 'text/html');
  return doc;
}

const byLocal = (root, name) => [...root.getElementsByTagName('*')].filter(e => e.localName === name);

// ---- turning a page of HTML into blocks --------------------------------------------------------

const BLOCK = new Set(['p', 'div', 'section', 'article', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre',
  'dd', 'dt', 'figure', 'figcaption', 'table', 'tr', 'td', 'th', 'ul', 'ol', 'dl', 'header', 'footer', 'aside', 'hr',
  'body', 'main', 'nav', 'center', 'address', 'tbody', 'thead']);
const INLINE_KEEP = { em: 'em', i: 'em', cite: 'em', strong: 'strong', b: 'strong', sup: 'sup', sub: 'sub', small: 'small', u: 'u', s: 's', code: 'code' };

function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/**
 * Flattens a page of HTML into blocks: [{ tag: 'p'|'h2'|'blockquote'|'pre'|'hr'|'img', html, text }].
 * `image(src)` gives the key of a picture (or null).
 */
function blocksOf(body, image) {
  const blocks = [];
  let cur = null;   // the paragraph being filled with inline content
  let curTag = 'p';
  const flush = () => {
    if (cur && cur.text.trim()) blocks.push({ tag: curTag, html: cur.html.trim(), text: cur.text.replace(/\s+/g, ' ').trim() });
    cur = null;
  };
  const inline = (node, open) => {
    if (!cur) cur = { html: '', text: '' };
    if (node.nodeType === 3) {
      const t = node.nodeValue.replace(/\s+/g, ' ');
      cur.html += esc(t);
      cur.text += t;
      return;
    }
    if (node.nodeType !== 1) return;
    const n = node.localName;
    if (n === 'br') { cur.html += '<br>'; cur.text += ' '; return; }
    if (n === 'img' || n === 'image') {
      const key = image(node.getAttribute('src') || node.getAttribute('href') || node.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '');
      if (key) { flush(); blocks.push({ tag: 'img', html: '', text: '', img: key, alt: node.getAttribute('alt') || '' }); }
      return;
    }
    if (n === 'script' || n === 'style') return;
    const keep = INLINE_KEEP[n] || (n === 'span' && /italic/.test(node.getAttribute('style') || '') ? 'em' : null);
    const smallCaps = /small-caps/.test(node.getAttribute('style') || '') || /smallcap|small-cap/i.test(node.getAttribute('class') || '');
    if (keep) cur.html += `<${keep}>`;
    else if (smallCaps) cur.html += '<span class="sc">';
    for (const c of node.childNodes) walk(c);
    if (keep) cur.html += `</${keep}>`;
    else if (smallCaps) cur.html += '</span>';
  };
  const walk = node => {
    if (node.nodeType === 1 && BLOCK.has(node.localName)) {
      const n = node.localName;
      if (n === 'hr') { flush(); blocks.push({ tag: 'hr', html: '', text: '' }); return; }
      flush();
      const tag = /^h[1-6]$/.test(n) ? (n === 'h1' ? 'h2' : n === 'h2' ? 'h3' : 'h4') : n === 'blockquote' ? 'blockquote' : n === 'pre' ? 'pre' : 'p';
      const prev = curTag;
      curTag = tag;
      if (n === 'li') { cur = { html: '• ', text: '' }; }
      for (const c of node.childNodes) walk(c);
      flush();
      curTag = prev;
      return;
    }
    inline(node, true);
  };
  walk(body);
  flush();
  return blocks;
}

function chapterText(blocks) { return blocks.reduce((n, b) => n + b.text.length, 0); }

/** Long chapters are cut at paragraph boundaries into parts of at most MAX_CHAPTER characters. */
function splitLong(chapters) {
  const out = [];
  for (const ch of chapters) {
    if (chapterText(ch.blocks) <= MAX_CHAPTER) { out.push(ch); continue; }
    let part = [], n = 0, k = 0;
    for (const b of ch.blocks) {
      if (n > 0 && n + b.text.length > MAX_CHAPTER) {
        out.push({ title: ch.title + (k ? ` (${k + 1})` : ''), blocks: part, part: k++ });
        part = []; n = 0;
      }
      part.push(b); n += b.text.length;
    }
    if (part.length) out.push({ title: ch.title + (k ? ` (${k + 1})` : ''), blocks: part, part: k });
  }
  return out;
}

// ---- EPUB --------------------------------------------------------------------------------------

async function readEpub(bytes) {
  const zip = readZip(bytes);
  const container = await zip.text('META-INF/container.xml');
  if (!container) throw new Error('This EPUB has no table of contents (META-INF/container.xml is missing).');
  const rootPath = byLocal(parseXml(container, 'application/xml'), 'rootfile')[0]?.getAttribute('full-path');
  if (!rootPath) throw new Error('This EPUB does not say where its contents are.');
  const opf = parseXml(await zip.text(rootPath), 'application/xml');
  return readPackage(zip, rootPath, opf);
}

/** A Microsoft Reader (.lit) book: opened as the same files as an EPUB (lit.js), then read as one. */
async function readLit(bytes) {
  const { openLit } = await import('./lit.js');
  const { opf, files } = openLit(bytes);
  return readPackage(files, 'content.opf', parseXml(opf, 'application/xml'));
}

/** An EPUB's (or a LIT book's) package: its details, cover, contents and pages. `zip` reads its files by path. */
async function readPackage(zip, rootPath, opf) {
  const meta = name => byLocal(opf, name)[0]?.textContent.trim() || '';
  const title = meta('title');
  const author = byLocal(opf, 'creator').map(e => e.textContent.trim()).filter(Boolean).join(', ');
  const subjects = byLocal(opf, 'subject').map(e => e.textContent.trim()).filter(Boolean);
  // a series, when the book says: Calibre's tags, or EPUB 3's collection
  const metas = byLocal(opf, 'meta');
  // calibre writes calibre:series, or (in older books) {http://calibre.kovidgoyal.net/2009/metadata}series
  const metaNamed = n => metas.find(m => { const a = m.getAttribute('name') || ''; return a === n || a.endsWith('}' + n.split(':')[1]); })?.getAttribute('content') || '';
  let series = metaNamed('calibre:series'), seriesNo = metaNamed('calibre:series_index');
  const coll = metas.find(m => m.getAttribute('property') === 'belongs-to-collection');
  if (!series && coll) {
    series = coll.textContent.trim();
    const id = coll.getAttribute('id');
    seriesNo = metas.find(m => m.getAttribute('property') === 'group-position' && m.getAttribute('refines') === '#' + id)?.textContent.trim() || '';
  }

  const manifest = new Map();
  for (const it of byLocal(opf, 'item')) {
    manifest.set(it.getAttribute('id'), {
      href: join(rootPath, it.getAttribute('href') || ''),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    });
  }
  const spine = byLocal(opf, 'itemref').map(r => manifest.get(r.getAttribute('idref'))).filter(Boolean)
    .filter(m => /html|xml|oeb1-document/.test(m.type));

  // the cover picture: EPUB 3 "cover-image", EPUB 2 <meta name="cover">, or a file called cover
  let coverHref = [...manifest.values()].find(m => /cover-image/.test(m.props))?.href;
  if (!coverHref) {
    const id = byLocal(opf, 'meta').find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
    if (id && manifest.get(id)) coverHref = manifest.get(id).href;
  }
  if (!coverHref) coverHref = [...manifest.values()].find(m => /^image\//.test(m.type) && /cover/i.test(m.href))?.href;
  const cover = coverHref ? await zip.bytes(coverHref) : null;

  // chapter names from the table of contents (EPUB 3 nav, or EPUB 2 NCX)
  const names = new Map();
  const nav = [...manifest.values()].find(m => /\bnav\b/.test(m.props));
  if (nav) {
    const doc = parseXml(await zip.text(nav.href) || '');
    for (const a of byLocal(doc, 'a')) {
      const href = a.getAttribute('href');
      if (href && !names.has(join(nav.href, href))) names.set(join(nav.href, href), a.textContent.replace(/\s+/g, ' ').trim());
    }
  } else {
    const ncxItem = [...manifest.values()].find(m => /ncx/.test(m.type));
    if (ncxItem) {
      const doc = parseXml(await zip.text(ncxItem.href) || '', 'application/xml');
      for (const p of byLocal(doc, 'navPoint')) {
        const src = byLocal(p, 'content')[0]?.getAttribute('src');
        const label = byLocal(p, 'text')[0]?.textContent.trim();
        if (src && label && !names.has(join(ncxItem.href, src))) names.set(join(ncxItem.href, src), label);
      }
    }
  }

  const images = {};
  let imgCount = 0;
  const chapters = [];
  for (const [i, item] of spine.entries()) {
    const text = await zip.text(item.href);
    if (!text) continue;
    const doc = parseXml(text);
    const body = doc.body || byLocal(doc, 'body')[0];
    if (!body) continue;
    const blocks = blocksOf(body, src => {
      if (!src || /^data:|^https?:/.test(src)) return null;
      const path = join(item.href, src);
      if (path === coverHref && i === 0) return null;     // the cover page: the cover is shown anyway
      const key = 'i' + imgCount++;
      images[key] = path;
      return key;
    });
    if (!blocks.length) continue;
    const firstHeading = blocks.find(b => /^h/.test(b.tag))?.text;
    const name = names.get(item.href) || firstHeading || '';
    chapters.push({ title: name, blocks });
  }
  // pictures: their bytes, kept with the text
  const pictures = {};
  for (const [key, path] of Object.entries(images)) {
    const b = await zip.bytes(path);
    if (b) pictures[key] = new Blob([b], { type: /\.png$/i.test(path) ? 'image/png' : /\.gif$/i.test(path) ? 'image/gif' : /\.svg$/i.test(path) ? 'image/svg+xml' : 'image/jpeg' });
  }
  chapters.forEach((c, i) => { if (!c.title) c.title = 'Chapter ' + (i + 1); });
  return { title, author, subjects, series, seriesNo: seriesNo ? Number(seriesNo) : '', cover, chapters: splitLong(chapters), pictures };
}

// ---- plain text -------------------------------------------------------------------------------

function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

const CHAPTER_LINE = /^\s*((chapter|book|part|volume|act)\s+([0-9ivxlcdm]+|[a-z-]+)\b.{0,80}|prologue|epilogue|preface|introduction|foreword|afterword|contents)\s*$/i;

function readText(bytes, fileName) {
  let text = decodeText(bytes).replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  let title = '', author = '';
  // Project Gutenberg: its header and licence are left out, its title and author used.
  const g = text.match(/\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG[^\n]*\n/i);
  if (g) {
    const head = text.slice(0, g.index);
    title = (head.match(/^Title:\s*(.+)$/m) || [])[1] || '';
    author = (head.match(/^Author:\s*(.+)$/m) || [])[1] || '';
    text = text.slice(g.index + g[0].length);
    const end = text.search(/\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG/i);
    if (end > 0) text = text.slice(0, end);
  }
  // Paragraphs: blank lines between them; without any, every line is a paragraph.
  const blankSeparated = (text.match(/\n\s*\n/g) || []).length > text.split('\n').length / 20;
  const paras = blankSeparated ? text.split(/\n\s*\n/) : text.split('\n');
  const chapters = [];
  let cur = { title: '', blocks: [] };
  for (const raw of paras) {
    const p = raw.replace(/\s*\n\s*/g, ' ').trim();
    if (!p) continue;
    if (p.length < 90 && CHAPTER_LINE.test(p)) {
      if (cur.blocks.length) chapters.push(cur);
      cur = { title: p, blocks: [{ tag: 'h2', html: esc(p), text: p }] };
      continue;
    }
    cur.blocks.push({ tag: 'p', html: esc(p).replace(/_([^_]+)_/g, '<em>$1</em>'), text: p.replace(/_([^_]+)_/g, '$1') });
  }
  if (cur.blocks.length) chapters.push(cur);
  chapters.forEach((c, i) => { if (!c.title) c.title = chapters.length === 1 ? 'Text' : i === 0 ? 'Beginning' : 'Part ' + (i + 1); });
  if (!title) title = fileName.replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ');
  return { title: title.trim(), author: author.trim(), cover: null, chapters: splitLong(chapters), pictures: {} };
}

function readHtml(bytes, fileName) {
  const doc = parseXml(decodeText(bytes), 'text/html');
  const blocks = blocksOf(doc.body, () => null);
  const title = doc.title || fileName.replace(/\.[a-z0-9]+$/i, '');
  const chapters = [];
  let cur = { title: title, blocks: [] };
  for (const b of blocks) {
    if (/^h[23]$/.test(b.tag) && cur.blocks.length > 3) { chapters.push(cur); cur = { title: b.text, blocks: [] }; }
    cur.blocks.push(b);
  }
  if (cur.blocks.length) chapters.push(cur);
  return { title, author: '', cover: null, chapters: splitLong(chapters), pictures: {} };
}

/** Whether these bytes are a PDF ("%PDF-" in its first kilobyte). */
export function isPdf(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

/** Whether these bytes are a Microsoft Reader book ("ITOLITLS"). */
export function isLit(bytes) {
  return bytes.length > 8 && new TextDecoder('latin1').decode(bytes.subarray(0, 8)) === 'ITOLITLS';
}

/** Reads a book file. `type` is 'epub', 'pdf', 'lit', 'txt' or 'html'. `onProgress` hears about a PDF's pages as they are read; with `bookId` (a book on the shelf), a PDF's pictures are drawn when read. */
export async function readBook(bytes, type, fileName = '', onProgress, { bookId } = {}) {
  if (type === 'pdf' || isPdf(bytes)) {
    const { readPdf } = await import('./pdfbook.js');     // pdf.js is only loaded for PDFs
    // a book on the shelf: its PDF's pictures are drawn by the reader when their pages come up
    // (pdfpictures.js), so nothing is drawn or kept now (an illustrated book has hundreds)
    const book = await readPdf(bytes, fileName, onProgress, { lazy: !!bookId });
    return { ...book, chapters: splitLong(book.chapters) };
  }
  if (type === 'lit' || isLit(bytes)) return readLit(bytes);
  if (type === 'epub' || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return readEpub(bytes);
  if (type === 'html') return readHtml(bytes, fileName);
  return readText(bytes, fileName);
}

/** The number of characters in the whole book (for reading progress and the spine's thickness). */
export function bookLength(chapters) { return chapters.reduce((n, c) => n + chapterText(c.blocks), 0); }
