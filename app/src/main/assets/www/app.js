// Pocket Reader: the library (an endless bookshelf in sections), search, book details, importing,
// and opening a book in the reader, where Pocket TTS can read it aloud.

import * as shelfsafe from './shelfsafe.js';
import * as db from './db.js';
import { native, imageUrl, bookBytes } from './native.js';
import { readBook, bookLength } from './book.js';
import { createShelf, escapeHtml } from './shelf.js';
import { createReader } from './reader.js';
import { createSpeech } from './speech.js';

const $ = id => document.getElementById(id);

// ---- little helpers -----------------------------------------------------------------------------

let toastTimer = 0;
function toast(text, ms = 3500) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function sheet(html, cls = '') {
  const wrap = document.createElement('div');
  wrap.className = 'sheet-wrap';
  wrap.innerHTML = `<div class="sheet ${cls}">${html}</div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener('click', e => { if (e.target === wrap) close(); });
  wrap.querySelectorAll('.x').forEach(b => { b.onclick = close; });
  return { el: wrap, q: s => wrap.querySelector(s), close };
}

const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

/** The average colour of a picture, as hue / saturation / lightness, for a spine without its own picture. */
async function colourOf(url) {
  try {
    const img = new Image();
    img.src = await imageUrl(url);
    await img.decode();
    const c = document.createElement('canvas');
    c.width = 16; c.height = 24;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, 16, 24);
    const d = g.getImageData(0, 0, 16, 24).data;
    let r = 0, gg = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++; }
    r /= n * 255; gg /= n * 255; b /= n * 255;
    const max = Math.max(r, gg, b), min = Math.min(r, gg, b), l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const dd = max - min;
      s = l > 0.5 ? dd / (2 - max - min) : dd / (max + min);
      h = max === r ? (gg - b) / dd + (gg < b ? 6 : 0) : max === gg ? (b - r) / dd + 2 : (r - gg) / dd + 4;
      h *= 60;
    }
    return { hue: Math.round(h), sat: Math.round(Math.min(70, s * 100)), lit: Math.round(Math.max(14, Math.min(42, l * 100 * 0.8))) };
  } catch (_) {
    return null;
  }
}

// ---- the shelf ---------------------------------------------------------------------------------

let cats = [];
const shelf = createShelf($('scroller'), {
  onOpen: (book, el) => openBook(book, el),
  onMenu: book => bookSheet(book),
  onSection: id => {
    for (const c of $('chips').children) c.classList.toggle('on', c.dataset.id === id);
  },
});

async function refresh() {
  cats = await db.categories();
  await shelf.refresh();
  const total = await db.countBooks();
  $('emptyLib').hidden = total > 0;
  // a chip per section, to jump along a long bookcase
  const chips = $('chips');
  chips.textContent = '';
  for (const s of shelf.sections()) {
    const b = document.createElement('button');
    b.textContent = s.name;
    b.dataset.id = s.id;
    b.onclick = () => shelf.scrollToSection(s.id);
    chips.appendChild(b);
  }
  chips.hidden = shelf.sections().length < 2;
  showContinue();
}

async function showContinue() {
  const [last] = await db.recentlyRead(1);
  const box = $('continue');
  if (!last) { box.hidden = true; return; }
  const book = await db.getBook(last.id);
  if (!book || !(book.progress < 0.995)) { box.hidden = true; return; }
  box.innerHTML = `<button class="continue"><span>Continue reading</span><b></b><i>${Math.round((book.progress || 0) * 100)}%</i></button>`;
  box.querySelector('b').textContent = book.title;
  box.querySelector('button').onclick = () => openBook(book, shelf.spineOf(book.id));
  box.hidden = false;
}

// ---- adding books ----------------------------------------------------------------------------

/** What reading a book is up to, for the toast. */
function readingNote(name, p) {
  if (p.phase === 'pictures') return `Saving ${name}'s pictures: ${p.done} of ${p.of}…`;
  if (p.phase === 'looking') return `Finding ${name}'s pictures: page ${p.page} of ${p.pages}…`;
  return `Reading ${name}: page ${p.page} of ${p.pages}…`;
}

async function addBooks() {
  let got;
  try {
    got = await native.importBooks(p => toast('Copying… ' + Math.round((p.fraction || 0) * 100) + '%', 10000));
  } catch (e) { toast(e.message); return; }
  const added = [];
  for (const [i, f] of got.books.entries()) {
    toast(`Reading ${f.name} (${i + 1} of ${got.books.length})…`, 60000);
    try {
      const bytes = await bookBytes(f);
      const parsed = await readBook(bytes, f.type, f.name, p => toast(readingNote(f.name, p), 60000), { bookId: f.id });
      if (!parsed.chapters.length) throw new Error('there is no text in it');
      // a section whose name matches one of the book's subjects takes it straight away
      const subjects = (parsed.subjects || []).map(s => s.toLowerCase());
      const match = cats.find(c => subjects.some(s => s.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(s)));
      const book = {
        id: f.id, file: f.file, type: f.type, size: f.size,
        title: parsed.title || f.name.replace(/\.[a-z0-9]+$/i, ''),
        author: parsed.author || '',
        category: match ? match.id : '',
        series: parsed.series || '',
        seriesNo: parsed.seriesNo ?? '',
        addedAt: Date.now(),
        length: bookLength(parsed.chapters),
        cover: '', spine: '',
      };
      if (parsed.cover) {
        book.cover = await native.saveImage(book.id, 'cover', parsed.cover);
        // the book's own cover makes its spine too, until another picture is chosen for it
        if (book.cover) book.spine = await native.saveImage(book.id, 'spine', parsed.cover);
        const col = book.cover && await colourOf(book.cover);
        if (col) Object.assign(book, col);
      }
      await db.putText({ id: book.id, chapters: parsed.chapters, pictures: parsed.pictures });
      await db.putBook(book);
      added.push(book);
    } catch (e) {
      console.error(e);
      toast(`${f.name}: ${e.message}`, 6000);
      native.deleteBook(f.id);
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  await refresh();
  if (added.length) {
    toast(added.length === 1 ? `“${added[0].title}” is on the shelf.` : `${added.length} books are on the shelf.`);
    shelf.scrollToBook(added[0]);
  }
  if (got.problems) toast(got.problems, 6000);
}
$('addBtn').onclick = addBooks;
$('emptyAdd').onclick = addBooks;

// ---- audiobooks and YouTube videos -----------------------------------------------------------

async function exportBook(book, video) {
  if (speech.exporting) { toast('An audiobook is already being made.'); return; }
  const bar = $('exportBar');
  const say = (t, f) => {
    bar.querySelector('.ex-text').textContent = t;
    if (f != null) bar.querySelector('.ex-fill').style.width = Math.round(f * 100) + '%';
  };
  try {
    if (video && !native.exportStatus(book.id).image) {
      toast('Choose the picture for the video.');
      await native.pickVideoPicture(book.id);
    }
    bar.hidden = false;
    bar.querySelector('.ex-title').textContent = (video ? 'YouTube video: ' : 'Audiobook: ') + book.title;
    let text = await db.getText(book.id);
    if (!text) {
      const parsed = await readBook(await bookBytes(book), book.type, book.file, p => toast(readingNote(book.title, p), 60000), { bookId: book.id });
      text = { id: book.id, chapters: parsed.chapters, pictures: parsed.pictures };
      await db.putText(text);
    }
    native.keepScreenOn(false);
    const got = await speech.makeAudiobook(book, text, say, video);
    if (!video) {
      say('Saved: ' + got.name, 1);
      toast('The audiobook is in ' + got.name, 8000);
    } else {
      say('Making the video…', 0);
      native.readingAloud(book.title, 'Making the YouTube video…', true);   // still a foreground service
      const where = await native.makeVideo(book.id, book.title, p => say('Making the video… ' + Math.round((p.fraction || 0) * 100) + '%', p.fraction || 0));
      say('Saved: ' + where, 1);
      toast('The video is in ' + where + ' (chapter times for YouTube in Download/Pocket Reader).', 9000);
    }
    native.stopReadingAloud();
    setTimeout(() => { if (!speech.exporting) bar.hidden = true; }, 8000);
  } catch (e) {
    native.stopReadingAloud();
    console.error(e);
    say(e.message === 'Stopped.' ? 'Stopped. Start it again to carry on from the last finished chapter.' : 'Stopped: ' + e.message);
    setTimeout(() => { if (!speech.exporting) bar.hidden = true; }, 9000);
  }
}
$('exportBar').querySelector('.ex-stop').onclick = () => speech.cancelExport();

// ---- a book's details ----------------------------------------------------------------------

async function bookSheet(book) {
  book = await db.getBook(book.id) || book;
  const s = sheet(`
    <div class="sheet-head"><h2>Book</h2><button class="icon x">✕</button></div>
    <div class="bk-top">
      <div class="bk-pics">
        <button class="bk-cover" title="Cover picture"><span>Cover</span></button>
        <button class="bk-spine" title="Spine picture"><span>Spine</span></button>
      </div>
      <div class="bk-fields">
        <label>Title <input class="f-title"></label>
        <label>Author <input class="f-author"></label>
        <label>Section <select class="f-cat"></select></label>
        <div class="bk-series">
          <label>Series <input class="f-series" list="seriesNames" placeholder="e.g. Dragonlance Chronicles"></label>
          <label>No. <input class="f-no" type="number" step="any" min="0" inputmode="decimal" placeholder="1"></label>
        </div>
        <datalist id="seriesNames"></datalist>
      </div>
    </div>
    <button class="bk-online">🔍 Find a cover online</button>
    <div class="row-btns">
      <button class="primary bk-read">Read</button>
      <button class="bk-find">Show on shelf</button>
      <button class="danger bk-del">Delete</button>
    </div>
    <div class="row-btns">
      <button class="bk-audio">🎧 Create audiobook</button>
      <button class="bk-video">▶ YouTube video</button>
    </div>
    <p class="hint">An audiobook is read with your chosen voice and saved to Music/Pocket Reader. A YouTube video is that audiobook with a picture you choose, saved to Movies/Pocket Reader, with the chapter times for its description in Download/Pocket Reader. It takes a while (about as long as reading it aloud, halved with two engines); it carries on in the background, and if it stops, it picks up from the last finished chapter.</p>
    <p class="hint">Tap the cover or spine to choose a picture for it (a long press removes it).</p>`, 'book-sheet');
  s.q('.f-title').value = book.title || '';
  s.q('.f-series').value = book.series || '';
  s.q('.f-no').value = book.seriesNo ?? '';
  for (const name of seriesNames()) s.q('#seriesNames').appendChild(new Option(name));
  s.q('.f-author').value = book.author || '';
  const sel = s.q('.f-cat');
  sel.appendChild(new Option('Unsorted', ''));
  for (const c of cats) sel.appendChild(new Option(c.name, c.id));
  sel.appendChild(new Option('New section…', '__new'));
  sel.value = book.category || '';

  const showPics = async () => {
    const cv = s.q('.bk-cover'), sp = s.q('.bk-spine');
    cv.style.backgroundImage = book.cover ? `url("${await imageUrl(book.cover)}")` : '';
    sp.style.backgroundImage = book.spine ? `url("${await imageUrl(book.spine)}")` : '';
    cv.classList.toggle('has', !!book.cover);
    sp.classList.toggle('has', !!book.spine);
    s.q('.bk-online').classList.toggle('primary', !book.cover);      // stands out for a book without a cover
  };
  showPics();
  const save = async () => {
    book.title = s.q('.f-title').value.trim() || book.title;
    book.author = s.q('.f-author').value.trim();
    book.series = s.q('.f-series').value.trim();
    const no = s.q('.f-no').value.trim();
    book.seriesNo = no === '' || !isFinite(+no) ? '' : +no;
    if (book.series) rememberSeries(book.series);
    await db.putBook(book);
    await refresh();
  };
  s.q('.f-title').onchange = save;
  s.q('.f-author').onchange = save;
  s.q('.f-series').onchange = save;
  s.q('.f-no').onchange = save;
  sel.onchange = async () => {
    if (sel.value === '__new') {
      const c = await editSection(null);
      if (!c) { sel.value = book.category || ''; return; }
      sel.insertBefore(new Option(c.name, c.id), sel.lastChild);
      sel.value = c.id;
    }
    book.category = sel.value;
    await save();
    toast(`Moved to ${sel.value ? cats.find(c => c.id === sel.value)?.name : 'Unsorted'}.`);
  };
  for (const kind of ['cover', 'spine']) {
    const btn = s.q('.bk-' + kind);
    let pressTimer = 0, long = false;
    btn.onpointerdown = () => { long = false; pressTimer = setTimeout(async () => {
      long = true;
      if (!book[kind]) return;
      native.removeImage(book.id, kind);
      book[kind] = '';
      if (kind === 'cover') { delete book.hue; delete book.sat; delete book.lit; }
      await db.putBook(book); showPics(); refresh();
    }, 600); };
    btn.onpointerup = btn.onpointercancel = () => clearTimeout(pressTimer);
    btn.onclick = async () => {
      if (long) return;
      try {
        book[kind] = await native.pickImage(book.id, kind);
        if (kind === 'cover') {
          const col = await colourOf(book.cover);
          if (col) Object.assign(book, col);
        }
        await db.putBook(book);
        showPics();
        refresh();
      } catch (e) { toast(e.message); }
    };
  }
  s.q('.bk-online').onclick = () => coverSearch(book, async () => { book = await db.getBook(book.id) || book; showPics(); });
  s.q('.bk-read').onclick = () => { s.close(); openBook(book, shelf.spineOf(book.id)); };
  s.q('.bk-find').onclick = () => { s.close(); shelf.scrollToBook(book); };
  s.q('.bk-audio').onclick = () => { s.close(); exportBook(book, false); };
  s.q('.bk-video').onclick = () => { s.close(); exportBook(book, true); };
  s.q('.bk-del').onclick = async () => {
    if (!confirm(`Delete “${book.title}” from the library?`)) return;
    native.deleteBook(book.id);
    await db.deleteBook(book.id);
    s.close();
    refresh();
  };
}

// Series names already used, offered when typing one (so a series is spelt the same each time).
function seriesNames() {
  try { return JSON.parse(localStorage.getItem('series.names') || '[]'); } catch (_) { return []; }
}
function rememberSeries(name) {
  const list = seriesNames().filter(n => n.toLowerCase() !== name.toLowerCase());
  list.unshift(name);
  try { localStorage.setItem('series.names', JSON.stringify(list.slice(0, 300))); } catch (_) { /* fine */ }
}

// ---- sections ----------------------------------------------------------------------------------

function editSection(c) {
  return new Promise(resolve => {
    const s = sheet(`
      <div class="sheet-head"><h2>${c ? 'Edit section' : 'New section'}</h2><button class="icon x">✕</button></div>
      <label>Name <input class="f-name" maxlength="40" placeholder="Fantasy"></label>
      <label>Description <textarea class="f-desc" rows="3" maxlength="300" placeholder="Dragons, quests and magic."></textarea></label>
      <div class="row-btns"><button class="primary f-save">Save</button>${c ? '<button class="danger f-del">Delete section</button>' : ''}</div>`);
    s.q('.f-name').value = c ? c.name : '';
    s.q('.f-desc').value = c ? c.description || '' : '';
    let result = null;
    const obs = new MutationObserver(() => { if (!s.el.isConnected) { obs.disconnect(); resolve(result); } });
    obs.observe(document.body, { childList: true });
    s.q('.f-save').onclick = async () => {
      const name = s.q('.f-name').value.trim();
      if (!name) { toast('Give the section a name.'); return; }
      result = c ? Object.assign(c, { name, description: s.q('.f-desc').value.trim() })
        : { id: uid(), name, description: s.q('.f-desc').value.trim(), order: (cats.at(-1)?.order ?? 0) + 1 };
      await db.putCategory(result);
      await refresh();
      s.close();
    };
    const del = s.q('.f-del');
    if (del) del.onclick = async () => {
      if (!confirm(`Delete the section “${c.name}”? Its books move to Unsorted.`)) return;
      await db.deleteCategory(c.id);
      await refresh();
      s.close();
    };
    setTimeout(() => s.q('.f-name').focus(), 50);
  });
}

function sectionsSheet() {
  const s = sheet(`
    <div class="sheet-head"><h2>Sections</h2><button class="icon x">✕</button></div>
    <p class="hint">The bookcase shows sections in this order. A book tagged with a section stands on its shelf.</p>
    <div class="sec-list"></div>
    <button class="primary sec-add">New section…</button>`);
  const fill = async () => {
    const list = s.q('.sec-list');
    list.textContent = '';
    for (const [i, c] of cats.entries()) {
      const row = document.createElement('div');
      row.className = 'sec-row';
      row.innerHTML = `<div class="sec-txt"><b></b><span></span></div><button class="icon up">▲</button><button class="icon down">▼</button><button class="icon edit">✎</button>`;
      row.querySelector('b').textContent = c.name;
      row.querySelector('span').textContent = c.description || '';
      const swap = async j => {
        if (j < 0 || j >= cats.length) return;
        const a = cats[i], b = cats[j];
        [a.order, b.order] = [b.order, a.order];
        if (a.order === b.order) { a.order = j; b.order = i; }
        await db.putCategory(a); await db.putCategory(b);
        await refresh(); fill();
      };
      row.querySelector('.up').onclick = () => swap(i - 1);
      row.querySelector('.down').onclick = () => swap(i + 1);
      row.querySelector('.edit').onclick = async () => { await editSection(c); fill(); };
      list.appendChild(row);
    }
    if (!cats.length) list.innerHTML = '<p class="hint">No sections yet.</p>';
  };
  // orders made unique once, so moving up and down is straightforward
  cats.forEach((c, i) => { if (c.order !== i) { c.order = i; db.putCategory(c); } });
  fill();
  s.q('.sec-add').onclick = async () => { await editSection(null); fill(); };
}

$('menuBtn').onclick = () => {
  const s = sheet(`
    <div class="sheet-head"><h2>Pocket Reader</h2><button class="icon x">✕</button></div>
    <button class="menu-item m-sec">Sections…</button>
    <button class="menu-item m-voice">Voices (Pocket TTS)…</button>
    <button class="menu-item m-pron">Pronunciations…</button>
    <button class="menu-item m-add">Add books…</button>
    <button class="menu-item m-backup">Back up library…</button>
    <button class="menu-item m-restore">Restore library from a backup…</button>`);
  s.q('.m-sec').onclick = () => { s.close(); sectionsSheet(); };
  s.q('.m-voice').onclick = () => { s.close(); speech.openVoices(); };
  s.q('.m-pron').onclick = () => { s.close(); speech.openPronunciations(); };
  s.q('.m-add').onclick = () => { s.close(); addBooks(); };
  s.q('.m-backup').onclick = () => { s.close(); backupLibrary(); };
  s.q('.m-restore').onclick = () => { s.close(); restoreLibrary(); };
};

// ---- finding a cover online ----------------------------------------------------------------------
// Google Books and Open Library, by the book's title and author (the words can be changed). A
// choice becomes the cover, the spine, or both.

async function coverSearch(book, changed) {
  const { findCovers, useCover } = await import('./covers.js');
  const s = sheet(`
    <div class="sheet-head"><h2>Find a cover</h2><button class="icon x">✕</button></div>
    <form class="cs-form"><input class="cs-q" type="search" enterkeyhint="search" aria-label="Search for"><button class="primary">Search</button></form>
    <p class="hint cs-status"></p>
    <div class="cs-grid"></div>
    <p class="hint">Covers from Google Books and Open Library. Tap one to use it.</p>`, 'cover-search');
  const q = s.q('.cs-q'), grid = s.q('.cs-grid'), status = s.q('.cs-status');
  q.value = [book.title, book.author].filter(Boolean).join(' ');
  let ctrl = null;
  const search = async () => {
    if (ctrl) ctrl.abort();
    const mine = ctrl = new AbortController();
    grid.textContent = '';
    status.textContent = 'Searching…';
    try {
      const r = await findCovers(q.value.trim(), c => {
        const b = document.createElement('button');
        b.className = 'cs-pick';
        b.innerHTML = `<img alt=""><span></span>`;
        b.querySelector('img').src = c.preview;
        b.querySelector('span').textContent = [c.year, c.from].filter(Boolean).join(' · ');
        b.title = [c.title, c.author].filter(Boolean).join(' — ');
        b.onclick = () => choose(c);
        grid.appendChild(b);
        status.textContent = '';
      }, mine.signal);
      if (mine !== ctrl) return;
      status.textContent = r.count ? '' : (r.problem || 'No covers found. Try other words: just the title, or the author’s surname.');
    } catch (e) {
      if (mine === ctrl) status.textContent = e.message;
    }
  };
  s.q('.cs-form').onsubmit = e => { e.preventDefault(); q.blur(); search(); };
  const choose = c => {
    const m = sheet(`
      <div class="sheet-head"><h2>Use this picture</h2><button class="icon x">✕</button></div>
      <img class="cs-big" alt="">
      <div class="row-btns"><button class="primary u-both">Cover and spine</button></div>
      <div class="row-btns"><button class="u-cover">Cover only</button><button class="u-spine">Spine only</button></div>`, 'cover-use');
    m.q('.cs-big').src = c.preview;
    const use = async kinds => {
      m.q('.row-btns').parentElement.querySelectorAll('button').forEach(x => { x.disabled = true; });
      toast('Saving the picture…', 30000);
      try {
        const fresh = await db.getBook(book.id) || book;
        for (const kind of kinds) {
          if (fresh[kind]) native.removeImage(fresh.id, kind);
          fresh[kind] = await useCover(c, fresh.id, kind);
        }
        if (kinds.includes('cover')) {
          const col = await colourOf(fresh.cover);
          if (col) Object.assign(fresh, col);
        }
        await db.putBook(fresh);
        Object.assign(book, fresh);
        toast(kinds.length === 2 ? 'New cover and spine.' : kinds[0] === 'cover' ? 'New cover.' : 'New spine.');
        m.close(); s.close();
        if (changed) changed();
        refresh();
      } catch (e) {
        toast(e.message, 5000);
        m.q('.row-btns').parentElement.querySelectorAll('button').forEach(x => { x.disabled = false; });
      }
    };
    m.q('.u-both').onclick = () => use(['cover', 'spine']);
    m.q('.u-cover').onclick = () => use(['cover']);
    m.q('.u-spine').onclick = () => use(['spine']);
  };
  search();
}

// ---- backing up the library and putting it back ---------------------------------------------
// One zip holds everything: the shelf (books' details, places, reading positions, sections), the
// settings, and (added on the Android side) the book files, cover and spine pictures and voices.
// The phone's own "save to" screen picks where it goes: the phone, Google Drive, any cloud app.

const BACKUP_FORMAT = 1;
const NOT_SETTINGS = ['shelf.scroll'];      // where the shelf was scrolled to belongs to this phone

async function backupLibrary() {
  try {
    const settings = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!NOT_SETTINGS.includes(k)) settings[k] = localStorage.getItem(k);
    }
    const books = await db.allBooks();
    const library = { format: BACKUP_FORMAT, app: 'Pocket Reader', made: new Date().toISOString(), books, categories: await db.categories(), settings };
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const got = await native.backupLibrary(JSON.stringify(library), `Pocket Reader library ${day}.zip`,
      p => toast('Backing up the library… ' + Math.round((p.fraction || 0) * 100) + '%', 60000));
    const mb = got.bytes > 0 ? ` (${(got.bytes / 1048576).toFixed(got.bytes < 10485760 ? 1 : 0)} MB)` : '';
    toast(`Library backed up: ${books.length} book${books.length === 1 ? '' : 's'}${mb}, in “${got.name}”.`, 6000);
  } catch (e) {
    toast(e.message, 6000);
  }
}

async function restoreLibrary() {
  let got;
  try {
    got = await native.restoreLibrary(p => toast(p.fraction >= 0 ? 'Putting the library back… ' + Math.round(p.fraction * 100) + '%' : 'Putting the library back…', 60000));
  } catch (e) { toast(e.message, 6000); return; }
  try {
    const lib = got.library || {};
    if (!Array.isArray(lib.books)) throw new Error('This backup has no books in it.');
    if (lib.format > BACKUP_FORMAT) throw new Error('This backup was made by a newer Pocket Reader: update the app first.');
    toast('Adding the books to your shelf…', 60000);
    // sections: the same one (or one with the same name) is kept, the others are added after yours
    const have = await db.categories();
    let order = have.reduce((m, c) => Math.max(m, c.order || 0), 0);
    const sectionId = {};
    for (const c of lib.categories || []) {
      const same = have.find(h => h.id === c.id) || have.find(h => h.name.trim().toLowerCase() === String(c.name || '').trim().toLowerCase());
      if (same) { sectionId[c.id] = same.id; continue; }
      await db.putCategory({ ...c, order: ++order });
      sectionId[c.id] = c.id;
    }
    // books: only new ones are added. A book already on the shelf (the same copy, or the same title
    // by the same author, as a friend's copy of it is) is skipped; a copy from your own backup only
    // brings back a reading place newer than yours.
    const files = new Set(native.bookFiles());
    const key = b => (String(b.title || '') + '|' + String(b.author || '')).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}|]+/gu, '');
    const shelf = new Set((await db.allBooks()).map(key));
    let added = 0, skipped = 0, placed = 0, missing = 0;
    for (const b of lib.books) {
      if (!b || !b.id || !b.file) continue;
      const mine = await db.getBook(b.id);
      if (mine) {
        // the same copy: from your own backup
        if ((b.readAt || 0) > (mine.readAt || 0) && b.position) {
          await db.savePosition(mine.id, b.position, b.progress || 0);
          placed++;
        } else skipped++;
        continue;
      }
      if (shelf.has(key(b))) {
        skipped++;
        native.deleteBook(b.id);        // its files came in with the backup but aren't needed
        continue;
      }
      if (native.real && !files.has(b.file)) { missing++; continue; }
      await db.putBook({ ...b, category: sectionId[b.category] || '' });
      shelf.add(key(b));
      added++;
    }
    // settings: only ones you haven't set yourself (a friend's choices don't replace yours)
    for (const [k, v] of Object.entries(lib.settings || {})) {
      if (!NOT_SETTINGS.includes(k) && typeof v === 'string' && localStorage.getItem(k) === null) {
        try { localStorage.setItem(k, v); } catch (_) { /* full */ }
      }
    }
    await refresh();
    const n = (x, one) => `${x} ${one}${x === 1 ? '' : 's'}`;
    let msg = added ? `${n(added, 'new book')} added to your shelf.` : 'No new books in this backup.';
    if (got.voicesAdded) msg += ` ${n(got.voicesAdded, 'new voice')} added.`;
    if (skipped) msg += ` ${n(skipped, 'book')} you already have ${skipped === 1 ? 'was' : 'were'} skipped.`;
    if (placed) msg += ` ${placed} reading place${placed === 1 ? '' : 's'} brought up to date.`;
    if (missing) msg += ` ${missing} had no book file in the backup.`;
    toast(msg, 8000);
  } catch (e) {
    console.error(e);
    toast(e.message, 6000);
  }
}

// ---- search ------------------------------------------------------------------------------------

let searchField = 'all';
let searchCtrl = null;
function openSearch() {
  $('search').hidden = false;
  $('searchInput').value = '';
  $('results').innerHTML = '<p class="hint">Type a title, an author or a section, or pick a section below.</p>';
  const row = $('searchCats');
  row.textContent = '';
  for (const c of [...cats, { id: '', name: 'Unsorted' }]) {
    const b = document.createElement('button');
    b.textContent = c.name;
    b.onclick = () => { searchField = 'category'; markFields(); $('searchInput').value = c.name; runSearch(); };
    row.appendChild(b);
  }
  setTimeout(() => $('searchInput').focus(), 60);
}
function markFields() { for (const b of document.querySelectorAll('.search-fields button')) b.classList.toggle('on', b.dataset.f === searchField); }
document.querySelectorAll('.search-fields button').forEach(b => { b.onclick = () => { searchField = b.dataset.f; markFields(); runSearch(); }; });
$('searchBtn').onclick = openSearch;
$('searchClose').onclick = () => { $('search').hidden = true; searchCtrl && searchCtrl.abort(); };
let searchTimer = 0;
$('searchInput').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 160); };

async function runSearch() {
  searchCtrl && searchCtrl.abort();
  const ctrl = searchCtrl = new AbortController();
  const q = $('searchInput').value.trim();
  const box = $('results');
  box.textContent = '';
  if (!q) { box.innerHTML = '<p class="hint">Type a title, an author or a section.</p>'; return; }
  let n = 0;
  const catName = id => (cats.find(c => c.id === id) || { name: 'Unsorted' }).name;
  await db.search(q, {
    field: searchField, categories: cats, limit: 300, signal: ctrl.signal,
    onFound: hits => {
      if (ctrl.signal.aborted) return;
      for (const b of hits) {
        n++;
        const row = document.createElement('div');
        row.className = 'result';
        row.innerHTML = `<div class="r-thumb"></div><div class="r-txt"><b></b><span></span><i></i></div><button class="icon r-shelf" title="Show on shelf">⇲</button>`;
        row.querySelector('b').textContent = b.title;
        row.querySelector('span').textContent = (b.author || '') + (b.series ? ` · ${b.series}${b.seriesNo !== '' && b.seriesNo != null ? ' ' + b.seriesNo : ''}` : '');
        row.querySelector('i').textContent = catName(b.category) + (b.progress ? ` · ${Math.round(b.progress * 100)}% read` : '');
        const th = row.querySelector('.r-thumb');
        th.style.setProperty('--hue', b.hue != null ? b.hue : 210);
        if (b.cover) imageUrl(b.cover).then(u => { th.style.backgroundImage = `url("${u}")`; });
        else th.textContent = (b.title || '?').slice(0, 1);
        row.querySelector('.r-txt').onclick = () => { $('search').hidden = true; openBook(b, null); };
        row.querySelector('.r-thumb').onclick = row.querySelector('.r-txt').onclick;
        row.querySelector('.r-shelf').onclick = () => { $('search').hidden = true; shelf.scrollToBook(b); };
        box.appendChild(row);
      }
    },
  });
  if (!ctrl.signal.aborted && !n) box.innerHTML = '<p class="hint">Nothing found.</p>';
}

// ---- reading ---------------------------------------------------------------------------------

const reader = createReader($('reader'), {
  onPosition: (book, at, progress) => db.savePosition(book.id, at, progress, book.voice ? { voice: book.voice } : null),
  onSentenceMenu: (at, x, y) => {
    const m = document.createElement('div');
    m.className = 'pop';
    m.style.left = Math.min(innerWidth - 220, Math.max(8, x - 100)) + 'px';
    m.style.top = Math.min(innerHeight - 60, y + 12) + 'px';
    m.innerHTML = '<button>▶ Read aloud from here</button>';
    document.body.appendChild(m);
    const gone = () => { m.remove(); removeEventListener('pointerdown', away, true); };
    const away = e => { if (!m.contains(e.target)) gone(); };
    setTimeout(() => addEventListener('pointerdown', away, true), 0);
    m.querySelector('button').onclick = () => { gone(); speech.readFrom(at); };
  },
});
const speech = createSpeech({ reader, toast });

document.querySelector('#reader .r-close').onclick = closeBook;

async function openBook(book, fromEl) {
  if (speech.active) speech.stop();
  if (speech.exporting) toast('An audiobook is being made: reading aloud waits until it is done.');
  toast('Opening…', 20000);
  try {
    book = await db.getBook(book.id) || book;
    let text = await db.getText(book.id);
    if (!text) {
      const parsed = await readBook(await bookBytes(book), book.type, book.file, p => toast(readingNote(book.title, p), 60000), { bookId: book.id });
      text = { id: book.id, chapters: parsed.chapters, pictures: parsed.pictures };
      await db.putText(text);
    }
    $('toast').hidden = true;
    await reader.open(book, text, fromEl && fromEl.isConnected ? fromEl : null);
    speech.render();
  } catch (e) {
    console.error(e);
    toast('This book could not be opened: ' + e.message, 6000);
  }
}

function closeBook() {
  if (speech.active) speech.stop();
  reader.close();
  refresh();
}

// The Back button: closes what is open, one thing at a time; at the shelf the app goes to the back.
window.onBack = () => {
  const wraps = document.querySelectorAll('.sheet-wrap');
  if (wraps.length) { wraps[wraps.length - 1].remove(); return true; }
  if (document.querySelector('.pop')) { document.querySelector('.pop').remove(); return true; }
  if (!$('search').hidden) { $('search').hidden = true; return true; }
  if (reader.isOpen) {
    if (reader.panelOpen()) { reader.closePanel(); return true; }
    closeBook();
    return true;
  }
  return false;
};
// Leaving the app: the place in the book is saved at once (it is also saved as you read).
window.onAppHidden = () => { if (reader.isOpen) reader.savePosition(); setTimeout(() => shelfsafe.save(), 300); };
document.addEventListener('visibilitychange', () => { if (document.hidden) window.onAppHidden(); });

// The scroll position on the bookcase comes back too.
$('scroller').addEventListener('scroll', () => {
  clearTimeout(window.__scrollSave);
  window.__scrollSave = setTimeout(() => { try { localStorage.setItem('shelf.scroll', String($('scroller').scrollTop)); } catch (_) { /* fine */ } }, 300);
}, { passive: true });

(async () => {
  // the shelf back from its safe copy if Android cleared the web view's storage (shelfsafe.js)
  const kept = await shelfsafe.start();
  if (kept.books) setTimeout(() => toast(`Your shelf was put back (${kept.books} book${kept.books === 1 ? '' : 's'}): Android had cleared the app's web storage.`, 7000), 800);
  // once: books already on the shelf get the new shelf order (series together)
  if (!localStorage.getItem('shelf.keys2')) {
    const all = [];
    await db.search('', { limit: 1e9, onFound: h => all.push(...h) }).catch(() => {});
    for (const b of all) await db.putBook(b);
    localStorage.setItem('shelf.keys2', '1');
  }
  await refresh();
  const y = +(localStorage.getItem('shelf.scroll') || 0);
  if (y) $('scroller').scrollTop = y;
  window.pocketReader = { db, shelf, reader, speech, refresh, openBook };   // for checking
})();
