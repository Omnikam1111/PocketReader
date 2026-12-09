// Microsoft Reader books (.lit). A LIT file is a little file system ("ITOLITLS"): a directory of
// named files, most of them inside LZX-compressed sections. The book's pages are stored as
// "binary HTML" (tags and attributes as numbers) and its package (title, author, the reading
// order) as binary OPF. They are turned back into ordinary HTML and OPF here, so the book is then
// read like an EPUB. Worked out from calibre's LIT reader (Marshall T. Vandegrift, Kovid Goyal) and
// ConvertLIT (Dan A. Jackson). Nothing encrypted is ever decrypted: a book whose pages are
// encrypted (Microsoft's copy protection) is refused with a message instead of garbled text.

import { lzxDecompress } from './lzx.js';
import { HTML_TAGS, HTML_ATTRS, HTML_TAG_ATTRS, OPF_TAGS, OPF_ATTRS } from './litmaps.js';

const LZX_GUID = '{0A9007C6-4076-11D3-8789-0000F8105754}';
const DES_GUID = '{67F6E4A2-60BF-11D3-8540-00C04F58C3CF}';

const LOCKED = 'this Microsoft Reader book has Microsoft’s copy protection (DRM), so Pocket Reader can’t open it. ' +
  'A copy of the book without DRM (EPUB, PDF or an unprotected .lit) will open';

class LitError extends Error {}
const fail = msg => { throw new LitError(msg); };

/** Whether these bytes are a Microsoft Reader book. */
export function isLit(bytes) {
  return bytes.length > 8 && String.fromCharCode(...bytes.subarray(0, 8)) === 'ITOLITLS';
}

function guid(b, p) {
  const dv = new DataView(b.buffer, b.byteOffset + p, 16);
  const h = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
  const bytes = [...b.subarray(p + 8, p + 16)].map(x => h(x, 2));
  return `{${h(dv.getUint32(0, true), 8)}-${h(dv.getUint16(4, true), 4)}-${h(dv.getUint16(6, true), 4)}-${bytes.slice(0, 2).join('')}-${bytes.slice(2).join('')}}`;
}

/** One UTF-8 character as a number, which may be above 0xFFFF... any value the format stores. */
function utf8At(b, pos) {
  let c = b[pos];
  if (c === undefined) fail('the book ends too soon');
  if (!(c & 0x80)) return [c, pos + 1];
  let mask = 0x80, size = 0;
  while (c & mask) { mask >>= 1; size++; }
  if (mask <= 1 || mask === 0x40) fail('a damaged character');
  c &= mask - 1;
  for (let i = 1; i < size; i++) {
    const x = b[pos + i];
    if (x === undefined || (x & 0xc0) !== 0x80) fail('a damaged character');
    c = c * 64 + (x & 0x3f);
  }
  return [c, pos + size];
}

const chr = c => (c > 0x10ffff ? '�' : String.fromCodePoint(c));

// ---- the container ------------------------------------------------------------------------------

class LitFile {
  constructor(bytes) {
    this.b = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!isLit(bytes)) fail('this is not a Microsoft Reader book');
    if (this.u32(8) !== 1) fail('this Microsoft Reader book is a version this app does not know');
    const hdrLen = this.i32(12), pieces = this.i32(16), secLen = this.i32(20);
    this.readSecondary(hdrLen + pieces * 16, secLen);
    // the header pieces: the second one is the directory
    for (let i = 0; i < pieces; i++) {
      const at = hdrLen + i * 16;
      if (this.u32(at + 4) || this.u32(at + 12)) fail('this book is too big (64-bit header)');
      if (i === 1) this.readDirectory(this.u32(at), this.i32(at + 8));
    }
    this.sections = this.readSectionNames();
    this.cache = new Map();
    // Locked to a buyer: the book is encrypted. A merely "sealed" book often keeps its pages only
    // compressed, and those are read; anything that is encrypted is not (section() refuses it).
    if (this.entries.has('/DRMStorage/Licenses/EUL') || this.entries.has('/DRMStorage/DRMBookplate')) fail(LOCKED);
  }
  u32(p) { return this.dv.getUint32(p, true); }
  i32(p) { return this.dv.getInt32(p, true); }

  readSecondary(at, len) {
    const end = at + len;
    let p = at + this.i32(at + 4);
    while (p < end) {
      const type = String.fromCharCode(...this.b.subarray(p, p + 4));
      if (type === 'CAOL') p += 48;
      else if (type === 'ITSF') {
        if (this.u32(p + 20)) fail('this book is too big (64-bit content)');
        this.contentOffset = this.u32(p + 16);
        p += 48;
      } else break;
    }
    if (this.contentOffset === undefined) fail('this Microsoft Reader book is damaged (no content offset)');
  }

  readDirectory(at, size) {
    const b = this.b;
    if (String.fromCharCode(...b.subarray(at, at + 4)) !== 'IFCM') fail('this Microsoft Reader book is damaged (no directory)');
    const chunkSize = this.i32(at + 8), chunks = this.i32(at + 24);
    this.entries = new Map();
    const dec = new TextDecoder();
    for (let i = 0; i < chunks; i++) {
      const c = at + 32 + i * chunkSize;
      if (String.fromCharCode(...b.subarray(c, c + 4)) !== 'AOLL') continue;
      let remaining = chunkSize - (this.i32(c + 4) + 48);
      let entries = this.dv.getUint16(c + chunkSize - 2, true) || 0xffff;
      let p = c + 48;
      const enc = () => {
        let v = 0;
        while (remaining > 0) {
          const x = b[p++]; remaining--;
          v = v * 128 + (x & 0x7f);
          if (!(x & 0x80)) break;
        }
        return v;
      };
      while (entries-- > 0 && remaining > 0) {
        const nameLen = enc();
        if (nameLen > remaining - 3) break;
        const name = dec.decode(b.subarray(p, p + nameLen));
        p += nameLen; remaining -= nameLen;
        const section = enc(), offset = enc(), length = enc();
        this.entries.set(name, { section, offset, length });
      }
    }
  }

  readSectionNames() {
    const raw = this.file('::DataSpace/NameList');
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const n = dv.getUint16(2, true);
    const names = [];
    let p = 4;
    for (let i = 0; i < n; i++) {
      const len = dv.getUint16(p, true) * 2 + 2;
      p += 2;
      names.push(new TextDecoder('utf-16le').decode(raw.subarray(p, p + len)).replace(/\0+$/, ''));
      p += len;
    }
    return names;
  }

  has(name) { return this.entries.has(name); }

  file(name) {
    const e = this.entries.get(name);
    if (!e) fail('this Microsoft Reader book is missing ' + name);
    if (e.section === 0) return this.b.subarray(this.contentOffset + e.offset, this.contentOffset + e.offset + e.length);
    const s = this.section(e.section);
    return s.subarray(e.offset, e.offset + e.length);
  }

  section(n) {
    if (this.cache.has(n)) return this.cache.get(n);
    const name = this.sections[n];
    const base = '::DataSpace/Storage/' + name;
    let transform = this.file(base + '/Transform/List');
    let content = this.file(base + '/Content');
    let control = this.file(base + '/ControlData');
    let t = 0;
    while (transform.length - t >= 16) {
      const cdv = new DataView(control.buffer, control.byteOffset, control.byteLength);
      const csize = (cdv.getInt32(0, true) + 1) * 4;
      if (csize > control.length || csize <= 0) fail('this Microsoft Reader book is damaged (control data)');
      const g = guid(transform, t);
      if (g === DES_GUID) {
        fail(LOCKED);
      } else if (g === LZX_GUID) {
        content = this.decompress(content, control, this.file(base + '/Transform/' + LZX_GUID + '/InstanceData/ResetTable'));
      } else {
        fail('this Microsoft Reader book uses a kind of compression this app does not know');
      }
      control = control.subarray(csize);
      t += 16;
    }
    this.cache.set(n, content);
    return content;
  }

  decompress(content, control, reset) {
    const cdv = new DataView(control.buffer, control.byteOffset, control.byteLength);
    const rdv = new DataView(reset.buffer, reset.byteOffset, reset.byteLength);
    if (control.length < 32 || String.fromCharCode(...control.subarray(4, 8)) !== 'LZXC') fail('this Microsoft Reader book is damaged (LZX)');
    if (reset.length < 40) fail('this Microsoft Reader book is damaged (reset table)');
    let windowBits = 14;
    for (let u = cdv.getUint32(12, true); u > 0; u >>>= 1) windowBits++;
    if (windowBits < 15 || windowBits > 21) fail('this Microsoft Reader book is damaged (window)');
    const windowBytes = 1 << windowBits;
    let ofs = rdv.getInt32(12, true) + 8;
    const ucLength = rdv.getInt32(16, true);
    const interval = rdv.getInt32(32, true);
    let accum = interval;
    let remaining = ucLength, base = 0;
    const out = new Uint8Array(ucLength);
    let at = 0;
    const run = (input, len) => {
      try {
        out.set(lzxDecompress(input, windowBits, len), at);
      } catch (e) {
        console.warn('LIT: a damaged stretch of the book was skipped', e);
      }
      at += len;
    };
    while (ofs < reset.length) {
      if (accum >= windowBytes) {
        accum = 0;
        const size = rdv.getInt32(ofs, true);
        if (rdv.getInt32(ofs + 4, true) !== 0) fail('this book is too big (64-bit reset table)');
        if (remaining >= windowBytes) {
          run(content.subarray(base, size), windowBytes);
          remaining -= windowBytes;
          base = size;
        }
      }
      accum += interval;
      ofs += 8;
    }
    if (remaining > 0 && remaining < windowBytes) {
      run(content.subarray(base), remaining);
      remaining = 0;
    }
    if (remaining > 0) fail('this Microsoft Reader book is damaged (could not decompress it all)');
    return out;
  }

  /** The book's own list of its files: internal name → { path, type, state }. */
  manifest() {
    const raw = this.file('/manifest');
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const items = new Map();
    let p = 0;
    const dec = new TextDecoder();
    const sized = zpad => {
      let n; [n, p] = utf8At(raw, p);
      let s = '';
      for (let i = 0; i < n; i++) { let c; [c, p] = utf8At(raw, p); s += chr(c); }
      if (zpad && raw[p] === 0) p++;
      return s;
    };
    while (p < raw.length) {
      const slen = raw[p++];
      if (!slen) break;
      const root = dec.decode(raw.subarray(p, p + slen));
      p += slen;
      for (const state of ['spine', 'not spine', 'css', 'images']) {
        const n = dv.getInt32(p, true);
        p += 4;
        for (let i = 0; i < n; i++) {
          p += 4;                                           // offset
          const internal = sized(false);
          let original = sized(false);
          try { original = decodeURIComponent(original); } catch (_) { /* as it is */ }
          const type = sized(true).toLowerCase();
          let path = original.replace(/\\/g, '/');
          if (path.slice(1, 3) === ':/') path = path.slice(2);
          path = path.split('/').filter(s => s && s !== '.' && s !== '..').join('/');
          items.set(internal, { internal, path, type, state, root });
        }
      }
    }
    // leave out the folders every file shares
    const list = [...items.values()];
    if (list.length > 1) {
      let shared = list[0].path.slice(0, list[0].path.lastIndexOf('/') + 1);
      for (const it of list) while (shared && !it.path.startsWith(shared)) shared = shared.slice(0, shared.slice(0, -1).lastIndexOf('/') + 1);
      if (shared) for (const it of list) it.path = it.path.slice(shared.length);
    }
    return items;
  }

  atoms(internal) {
    const name = '/data/' + internal + '/atom';
    if (!this.has(name)) return [new Map(), new Map()];
    const d = this.file(name);
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const dec = new TextDecoder();
    const tags = new Map(), attrs = new Map();
    let p = 0;
    let n = dv.getUint32(p, true); p += 4;
    for (let i = 1; i <= n && p < d.length - 1; i++) {
      const size = d[p++];
      if (!size || p + size > d.length) break;
      tags.set(i, dec.decode(d.subarray(p, p + size))); p += size;
    }
    if (p + 4 <= d.length) {
      n = dv.getUint32(p, true); p += 4;
      for (let i = 1; i <= n && p + 4 < d.length; i++) {
        const size = dv.getUint32(p, true); p += 4;
        if (!size || p + size > d.length) break;
        attrs.set(i, dec.decode(d.subarray(p, p + size))); p += size;
      }
    }
    return [tags, attrs];
  }
}

// ---- binary HTML/OPF back into text -------------------------------------------------------------

const FLAG_OPENING = 1, FLAG_CLOSING = 2, FLAG_ATOM = 16;

function escText(s) {
  return s.replace(/&(?!(#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z_:][a-zA-Z0-9._:-]*);)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escAttr(s) { return escText(s).replace(/"/g, '&quot;'); }

/**
 * Binary HTML (or OPF) to text. `tags` and `attrs` are the format's tables, `atoms` the book's own
 * extra names, `href(internal)` turns a link to one of the book's files into its path.
 */
function unbinary(bin, tags, attrs, tagAttrs, atoms, href) {
  const [tagAtoms, attrAtoms] = atoms || [new Map(), new Map()];
  const out = [];
  let pos = 0;
  // a stack of open tags; each level parses until its closing flag
  const stack = [];
  let state = 'text', flags = 0, tagName = null, map = null, goingDown = false, censor = false;
  let count = 0, value = '', name = '';
  while (pos < bin.length) {
    let c; [c, pos] = utf8At(bin, pos);
    switch (state) {
      case 'text':
        if (c === 0) { state = 'flags'; break; }
        out.push(c === 11 ? '\n' : escText(chr(c)));
        break;
      case 'flags':
        if (c === 0) { state = 'text'; break; }
        flags = c;
        state = 'tag';
        break;
      case 'tag':
        state = c === 0 ? 'text' : 'attr';
        if (flags & FLAG_OPENING) {
          goingDown = !(flags & FLAG_CLOSING);
          if (c === 0x8000) { state = 'custom length'; break; }
          if (flags & FLAG_ATOM) {
            tagName = tagAtoms.get(c) || 'span';
            map = attrAtoms;
          } else {
            tagName = tags[c] || 'span';
            map = tagAttrs ? tagAttrs[c] : null;
          }
          out.push('<' + tagName);
        } else if (flags & FLAG_CLOSING) {
          const open = stack.pop();
          if (open) out.push('</' + open + '>');
          state = 'text';
        }
        break;
      case 'attr':
        censor = false;
        if (c === 0) {
          state = 'text';
          if (!goingDown) { out.push(' />'); tagName = null; }
          else { out.push('>'); stack.push(tagName); tagName = null; }
          break;
        }
        if (c === 0x8000) { state = 'attr length'; break; }
        {
          let a = (map && (map instanceof Map ? map.get(c) : map[c])) || attrs[c];
          if (!a) a = '%unknown';
          if (a.startsWith('%')) { censor = true; state = 'value length'; break; }
          name = a;
          state = a === 'href' || a === 'src' ? 'href length' : 'value length';
        }
        break;
      case 'value length':
        count = c - 1;
        value = '';
        if (count === 0) { if (!censor) out.push(' ' + name + '=""'); censor = false; state = 'attr'; break; }
        state = 'value';
        if (c === 0xffff) break;
        if (count < 0 || count > bin.length - pos) fail('a damaged attribute');
        break;
      case 'value':
        if (count === 0xfffe) {
          if (!censor) out.push(' ' + name + '="' + (c - 1) + '"');
          censor = false; state = 'attr';
          break;
        }
        value += chr(c);
        if (--count === 0) {
          if (!censor) out.push(' ' + name + '="' + escAttr(value) + '"');
          censor = false; state = 'attr';
        }
        break;
      case 'custom length':
        count = c - 1;
        if (count <= 0 || count > bin.length - pos) fail('a damaged tag');
        tagName = '';
        state = 'custom';
        break;
      case 'custom':
        tagName += chr(c);
        if (--count === 0) { out.push('<' + tagName); state = 'attr'; }
        break;
      case 'attr length':
        count = c - 1;
        if (count <= 0 || count > bin.length - pos) fail('a damaged attribute');
        name = '';
        state = 'custom attr';
        break;
      case 'custom attr':
        name += chr(c);
        if (--count === 0) state = 'value length';
        break;
      case 'href length':
        count = c - 1;
        if (count <= 0 || count > bin.length - pos) fail('a damaged link');
        value = '';
        state = 'href';
        break;
      case 'href':
        value += chr(c);
        if (--count === 0) {
          const v = value.slice(1);
          const hash = v.indexOf('#');
          const doc = hash < 0 ? v : v.slice(0, hash), frag = hash < 0 ? '' : v.slice(hash);
          out.push(' ' + name + '="' + escAttr(href(doc) + frag) + '"');
          state = 'attr';
        }
        break;
    }
  }
  while (stack.length) out.push('</' + stack.pop() + '>');
  return out.join('');
}

// ---- the book ------------------------------------------------------------------------------------

/**
 * Opens a LIT book as a set of files like an EPUB's: `opf` (the package, as text) and a `zip`-like
 * reader ({ has, bytes, text }) of its pages (as HTML) and pictures, by path.
 */
export function openLit(bytes) {
  const lit = new LitFile(bytes);
  const manifest = lit.manifest();
  const byInternal = id => (manifest.get(id) || { path: id }).path;
  const relTo = from => id => {
    const target = byInternal(id).split('/');
    const base = from.split('/').slice(0, -1);
    let i = 0;
    while (i < base.length && i < target.length - 1 && base[i] === target[i]) i++;
    return [...Array(base.length - i).fill('..'), ...target.slice(i)].join('/');
  };
  let opf = unbinary(lit.file('/meta'), OPF_TAGS, OPF_ATTRS, null, null, byInternal);
  // OEB 1 names (dc:Title, dc:Creator...) as the EPUB reader looks for them
  opf = opf.replace(/<(\/?)dc:([A-Za-z]+)/g, (m, s, n) => '<' + s + n.toLowerCase())
    .replace(/\s+xmlns:\w+="[^"]*"/g, '');
  opf = '<?xml version="1.0" encoding="UTF-8"?>' + opf;

  const byPath = new Map([...manifest.values()].map(m => [m.path, m]));
  const lower = new Map([...byPath.keys()].map(k => [k.toLowerCase(), k]));
  const find = path => byPath.get(path) || byPath.get(lower.get(path.toLowerCase()));
  const pages = new Map();
  const files = {
    has: path => !!find(path),
    async bytes(path) {
      const m = find(path);
      if (!m) return null;
      if (m.state === 'spine') return new TextEncoder().encode(await this.text(path));
      const name = '/data/' + m.internal;
      return lit.has(name) ? lit.file(name).slice() : null;
    },
    async text(path) {
      const m = find(path);
      if (!m) return null;
      if (m.state !== 'spine') {
        const name = '/data/' + m.internal;
        return lit.has(name) ? new TextDecoder().decode(lit.file(name)) : null;
      }
      if (!pages.has(m.path)) {
        const name = '/data/' + m.internal + '/content';
        if (!lit.has(name)) return null;
        pages.set(m.path, unbinary(lit.file(name), HTML_TAGS, HTML_ATTRS, HTML_TAG_ATTRS, lit.atoms(m.internal), relTo(m.path)));
      }
      return pages.get(m.path);
    },
  };
  return { opf, files };
}
