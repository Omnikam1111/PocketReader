// The shelf's safe copy. The shelf (books' details and places, sections) and the settings live in
// the web view's storage, which Android may clear (it is a browser's storage: "best effort", let go
// when the phone runs short of space, or by cleaning apps). So a copy is kept as a file in the
// app's own folder, which only uninstalling the app removes: written a moment after every change
// and when the app is put away. When the app starts and finds the shelf empty but the copy full,
// the shelf is put back from it, with every book whose file is still here.

import * as db from './db.js';
import { native } from './native.js';

const NOT_KEPT = ['shelf.scroll'];
const MARK = 'reader.kept';        // set in the web view's storage; missing means it was cleared
let ready = false, timer = 0;

export async function snapshot() {
  const settings = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!NOT_KEPT.includes(k)) settings[k] = localStorage.getItem(k);
  }
  return { format: 1, app: 'Pocket Reader', made: new Date().toISOString(), books: await db.allBooks(), categories: await db.categories(), settings };
}

/** Saves the copy now. */
export async function save() {
  if (!ready) return;
  clearTimeout(timer);
  try {
    native.saveShelf(JSON.stringify(await snapshot()));
  } catch (e) { console.warn('shelf copy', e); }
}

/** Saves the copy shortly (changes come in bursts: a page turned, a book added). */
export function soon() {
  if (!ready) return;
  clearTimeout(timer);
  timer = setTimeout(save, 2500);
}

/**
 * At start: puts the shelf back from the copy if the web view's storage was cleared, then keeps
 * the copy up to date. Returns { books, settings } put back.
 */
export async function start() {
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (_) { /* not offered */ }
  let have;
  try { have = await db.countBooks(); } catch (e) {
    console.error('the shelf could not be read', e);
    return { books: 0, settings: 0, error: e };          // the copy is left alone: nothing is saved over it
  }
  let copy = null;
  try { const raw = await native.loadShelf(); copy = raw ? JSON.parse(raw) : null; } catch (e) { console.warn('shelf copy unreadable', e); }
  let books = 0, settings = 0;
  if (copy && Array.isArray(copy.books)) {
    if (have === 0 && copy.books.length) {
      const files = new Set(native.bookFiles());
      for (const c of copy.categories || []) await db.putCategory(c);
      for (const b of copy.books) {
        if (!b || !b.id) continue;
        if (native.real && !files.has(b.file)) continue;     // its file is gone too
        await db.putBook(b);
        books++;
      }
    }
    let wiped = false;
    try { wiped = localStorage.getItem(MARK) === null; } catch (_) { /* no storage */ }
    if (wiped) {
      for (const [k, v] of Object.entries(copy.settings || {})) {
        if (NOT_KEPT.includes(k) || typeof v !== 'string') continue;
        try { if (localStorage.getItem(k) === null) { localStorage.setItem(k, v); settings++; } } catch (_) { /* full */ }
      }
    }
  }
  try { localStorage.setItem(MARK, '1'); } catch (_) { /* no storage */ }
  ready = true;
  db.onChange(soon);
  if (!copy || books || settings) save();
  return { books, settings };
}
