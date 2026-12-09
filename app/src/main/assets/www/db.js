// The library, kept in IndexedDB: books (details, picture links, reading position), the shelf's
// sections, and each book's text once it has been read in (so it opens quickly next time).
//
// Nothing here loads the whole library: the shelf asks for counts and for one row of books at a
// time, in shelf order (section, then title), straight from an index.

const DB_NAME = 'pocketreader';
let dbp = null;

function open() {
  return dbp || (dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      const books = db.createObjectStore('books', { keyPath: 'id' });
      books.createIndex('shelf', ['category', 'sortKey']);
      books.createIndex('added', 'addedAt');
      db.createObjectStore('categories', { keyPath: 'id' });
      db.createObjectStore('texts', { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

// told after every change to the shelf (books, sections), so a safe copy can be kept (shelfsafe.js)
let changed = null;
export function onChange(fn) { changed = fn; }

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then(v => { out = v; }, reject);
    t.oncomplete = () => {
      resolve(out);
      if (changed && mode === 'readwrite' && (stores.includes('books') || stores.includes('categories'))) changed();
    };
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Cancelled'));
  });
}

/** How a title sorts: lower case, "The", "A" and "An" set aside, numbers in number order. */
export function sortKey(title) {
  return String(title || '').toLowerCase().replace(/^(the|an?)\s+/, '').replace(/\d+/g, d => d.padStart(8, '0')).trim();
}

// ---- books ---------------------------------------------------------------------------------

/**
 * Where a book stands on its shelf. A book in a series stands with the rest of that series, in
 * series order (book 1, 2, 3, then 3.5...), the series filed by its name among the other titles.
 */
export function shelfKey(book) {
  if (!book.series) return sortKey(book.title);
  const n = Number(book.seriesNo);
  const has = book.seriesNo !== '' && book.seriesNo != null && isFinite(n);
  const num = has ? String(Math.round(n * 1000) + 1e9).padStart(13, '0') : '9999999999999';
  return sortKey(book.series) + '\u0001' + num + '\u0001' + sortKey(book.title);
}

export async function putBook(book) {
  book.sortKey = shelfKey(book);
  book.seriesLower = String(book.series || '').toLowerCase();
  book.titleLower = String(book.title || '').toLowerCase();
  book.authorLower = String(book.author || '').toLowerCase();
  book.category = book.category || '';
  await tx(['books'], 'readwrite', t => t.objectStore('books').put(book));
  return book;
}

export const getBook = id => tx(['books'], 'readonly', t => req(t.objectStore('books').get(id)));

export async function deleteBook(id) {
  await tx(['books', 'texts'], 'readwrite', t => {
    t.objectStore('books').delete(id);
    t.objectStore('texts').delete(id);
  });
}

/** Saves only the reading position (often, while reading), without touching the rest. */
export async function savePosition(id, position, progress, extra) {
  await tx(['books'], 'readwrite', async t => {
    const s = t.objectStore('books');
    const b = await req(s.get(id));
    if (!b) return;
    b.position = position;
    if (progress != null) b.progress = progress;
    b.readAt = Date.now();
    if (extra) Object.assign(b, extra);
    s.put(b);
  });
}

/** Every book's details (for a backup of the library). */
export const allBooks = () => tx(['books'], 'readonly', t => req(t.objectStore('books').getAll()));

export const countBooks = () => tx(['books'], 'readonly', t => req(t.objectStore('books').count()));

/** How many books a section holds ('' is "Unsorted"). */
export const countIn = category => tx(['books'], 'readonly', t =>
  req(t.objectStore('books').index('shelf').count(IDBKeyRange.bound([category, ''], [category, '￿']))));

/** `limit` books of a section in shelf order, from the `offset`-th one. */
export function booksIn(category, offset, limit) {
  return tx(['books'], 'readonly', t => new Promise((resolve, reject) => {
    const out = [];
    const range = IDBKeyRange.bound([category, ''], [category, '￿']);
    const r = t.objectStore('books').index('shelf').openCursor(range);
    let skipped = offset === 0;
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return resolve(out);
      if (!skipped) { skipped = true; c.advance(offset); return; }
      out.push(c.value);
      if (out.length >= limit) return resolve(out);
      c.continue();
    };
    r.onerror = () => reject(r.error);
  }));
}

/** Where a book sits in its section (for "show on shelf"). */
export const indexInSection = book => tx(['books'], 'readonly', t =>
  req(t.objectStore('books').index('shelf').count(IDBKeyRange.bound([book.category, ''], [book.category, book.sortKey], false, true))));

/**
 * Searches title, author and section name. Goes through the library a batch at a time, calling
 * `onFound` with what each batch found, and stops after `limit` matches or when `signal` says so.
 */
export async function search(query, { field = 'all', categories = [], limit = 300, onFound, signal } = {}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const catNames = new Map(categories.map(c => [c.id, c.name.toLowerCase()]));
  let found = 0;
  let after = null;
  for (;;) {
    if (signal && signal.aborted) return;
    const batch = await tx(['books'], 'readonly', t => new Promise((resolve, reject) => {
      const out = [];
      const range = after ? IDBKeyRange.lowerBound(after, true) : null;
      const r = t.objectStore('books').openCursor(range);
      r.onsuccess = () => {
        const c = r.result;
        if (!c || out.length >= 400) return resolve(out);
        out.push(c.value);
        c.continue();
      };
      r.onerror = () => reject(r.error);
    }));
    if (!batch.length) return;
    after = batch[batch.length - 1].id;
    const hits = batch.filter(b => {
      const cat = catNames.get(b.category) || (b.category ? '' : 'unsorted');
      const series = b.seriesLower || '';
      const hay = field === 'title' ? b.titleLower + ' ' + series : field === 'author' ? b.authorLower : field === 'category' ? cat
        : b.titleLower + ' ' + b.authorLower + ' ' + cat + ' ' + series;
      return words.every(w => hay.includes(w));
    });
    if (hits.length) {
      found += hits.length;
      onFound && onFound(hits);
    }
    if (found >= limit) return;
    await new Promise(r => setTimeout(r));
  }
}

/** Every book of a section moves to another (when a section is deleted). */
export async function moveSection(from, to) {
  await tx(['books'], 'readwrite', t => new Promise((resolve, reject) => {
    const s = t.objectStore('books');
    const r = s.index('shelf').openCursor(IDBKeyRange.bound([from, ''], [from, '￿']));
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return resolve();
      const b = c.value;
      b.category = to;
      s.put(b);
      c.continue();
    };
    r.onerror = () => reject(r.error);
  }));
}

/** The most recently read books (for "Continue reading"). */
export function recentlyRead(n) {
  return tx(['books'], 'readonly', t => new Promise((resolve, reject) => {
    // A small library is simply scanned; a big one is still one pass of the keys' values.
    const best = [];
    const r = t.objectStore('books').openCursor();
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return resolve(best.sort((a, b) => b.readAt - a.readAt));
      const b = c.value;
      if (b.readAt) {
        best.push({ id: b.id, title: b.title, readAt: b.readAt });
        if (best.length > n) { best.sort((a, z) => z.readAt - a.readAt); best.length = n; }
      }
      c.continue();
    };
    r.onerror = () => reject(r.error);
  }));
}

// ---- sections ------------------------------------------------------------------------------

export async function categories() {
  const all = await tx(['categories'], 'readonly', t => req(t.objectStore('categories').getAll()));
  return all.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

export const putCategory = c => tx(['categories'], 'readwrite', t => t.objectStore('categories').put(c));

export async function deleteCategory(id) {
  await moveSection(id, '');
  await tx(['categories'], 'readwrite', t => t.objectStore('categories').delete(id));
}

// ---- texts ---------------------------------------------------------------------------------

export const getText = id => tx(['texts'], 'readonly', t => req(t.objectStore('texts').get(id)));
export const putText = text => tx(['texts'], 'readwrite', t => t.objectStore('texts').put(text));
