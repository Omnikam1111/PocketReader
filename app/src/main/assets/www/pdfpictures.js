// A PDF's pictures, drawn when the reader needs them. When the book was added only where each
// picture is was noted ({ pdf: { page, box } }); here the PDF is opened reading just the parts of
// its file it needs (the app serves parts of a file: a 200 MB book isn't loaded), and pictures are
// drawn one at a time, the ones wanted soonest first. The last few dozen are kept; others are
// drawn again if they come back. If the file can't be read by parts, it is opened whole.

import { native, bookBytes } from './native.js';

const KEEP = 40;            // pictures kept drawn
let open = null;            // { bookId, doc (a promise), task }
const done = new Map();     // key → object URL, oldest first
const waiting = [];         // { key, desc, size, resolve, reject }
let busy = false;

async function openBook(book) {
  const pdf = await import('./pdfbook.js');
  try {
    const size = await native.bookSize(book);
    if (!size || !native.bookPart) throw new Error('no parts');
    const task = await pdf.openByParts(size, (from, to) => native.bookPart(book, from, to));
    open.task = task;
    return await task.promise;
  } catch (e) {
    if (e && e.message !== 'no parts') console.warn('reading the PDF by parts failed: opening it whole', e);
    const task = await pdf.openWhole(await bookBytes(book));
    open.task = task;
    return await task.promise;
  }
}

/** Starts on a book (the one the reader has open); a different book closes the last one. */
export function use(book) {
  if (open && open.bookId === book.id) return;
  close();
  open = { bookId: book.id, book, doc: null, task: null };
}

/** Lets the book go: its PDF, its drawn pictures, anything still waiting. */
export function close() {
  if (open && open.task) open.task.destroy();
  open = null;
  for (const u of done.values()) URL.revokeObjectURL(u);
  done.clear();
  for (const w of waiting.splice(0)) w.reject(new Error('closed'));
}

/** A picture drawn already (its URL), or ''. */
export function ready(key) {
  const u = done.get(key);
  if (u) { done.delete(key); done.set(key, u); }    // recently used
  return u || '';
}

/**
 * The picture `key` ({ page, box }) drawn `size` pixels on its long side: its URL. `first` puts
 * it at the front of the queue. `onDropped(key)` is told when a picture is let go (to draw again).
 */
export function want(key, desc, size, first, onDropped) {
  const have = ready(key);
  if (have) return Promise.resolve(have);
  const already = waiting.find(w => w.key === key);
  if (already) {
    if (first) { waiting.splice(waiting.indexOf(already), 1); waiting.unshift(already); }
    return already.promise;
  }
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  const w = { key, desc, size, resolve, reject, promise, onDropped };
  if (first) waiting.unshift(w); else waiting.push(w);
  // pages flicked past: what has waited longest at the back is no longer wanted
  while (waiting.length > 12) waiting.pop().reject(new Error('not needed'));
  run();
  return promise;
}

/** Forgets what is waiting (the reader moved on); what is being drawn finishes. */
export function forgetWaiting() {
  for (const w of waiting.splice(0)) w.reject(new Error('not needed'));
}

async function run() {
  if (busy || !open) return;
  busy = true;
  try {
    while (waiting.length && open) {
      const w = waiting.shift();
      try {
        if (!open.doc) open.doc = openBook(open.book);
        const doc = await open.doc;
        const { drawPicture } = await import('./pdfbook.js');
        const blob = await drawPicture(doc, w.desc, w.size);
        if (!blob) throw new Error('could not draw the picture');
        const url = URL.createObjectURL(blob);
        done.set(w.key, url);
        while (done.size > KEEP) {
          const [oldKey, oldUrl] = done.entries().next().value;
          done.delete(oldKey);
          URL.revokeObjectURL(oldUrl);
          if (w.onDropped) w.onDropped(oldKey);
        }
        w.resolve(url);
      } catch (e) {
        if (open && open.doc && e && /Password|Invalid PDF/i.test(e.name || e.message)) open.doc = null;
        w.reject(e);
      }
    }
  } finally {
    busy = false;
  }
}
