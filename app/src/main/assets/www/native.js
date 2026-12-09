// The bridge to the Android side (MainActivity.java): picking files, keeping books and pictures
// in the app's storage, the Pocket TTS files, and the reading-aloud notification. In a desktop
// browser a small stand-in is used instead, so the page can be tried without the app.

const listeners = {};
window.__native = (event, payload) => {
  const fn = listeners[event];
  if (fn) fn(payload || {});
};

/** Run a native call that answers later with `done`, `doneError`, and maybe `progress` events. */
function call(start, done, progress, onProgress) {
  return new Promise((resolve, reject) => {
    const clear = () => { delete listeners[done]; delete listeners[progress]; delete listeners[done + 'Error']; };
    listeners[done] = p => { clear(); resolve(p); };
    listeners[done + 'Error'] = p => { clear(); reject(new Error(p.message || 'Failed')); };
    if (progress) listeners[progress] = p => onProgress && onProgress(p);
    start();
  });
}

/** Media buttons from the notification ("toggle", "stop"). */
export function onMediaButton(fn) { listeners.media = p => fn(p.action); }

export function bytesToBase64(bytes) {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(s);
}

let netReq = 0;

function androidBridge(A) {
  return {
    // the cover search: Google Books and Open Library only (see netGet in MainActivity)
    netGet: (url, mode = 'text', bookId = '') => {
      const req = String(++netReq);
      return call(() => A.netGet(req, url, mode, bookId), 'net' + req);
    },
    real: true,
    // books
    importBooks: onProgress => call(() => A.importBooks(), 'books', 'booksProgress', onProgress),
    bookUrl: book => '/books/' + encodeURIComponent(book.file),
    deleteBook: id => A.deleteBook(id),
    pickImage: (id, kind) => call(() => A.pickImage(id, kind), 'image').then(p => p.url),
    saveImage: async (id, kind, bytes) => A.saveImage(id, kind, bytesToBase64(bytes)) || '',
    // part of a book's file (a PDF's pictures are drawn from it as they are needed)
    bookSize: async book => Number(A.bookSize(book.file)) || 0,
    bookPart: async (book, from, to) => {
      const r = await fetch(`/book-part/${encodeURIComponent(book.file)}?from=${from}&to=${to}`);
      if (!r.ok) throw new Error('The book file is missing.');
      return new Uint8Array(await r.arrayBuffer());
    },
    removeImage: (id, kind) => A.removeImage(id, kind),
    // reading aloud in the background
    readingAloud: (title, text, playing) => A.readingAloud(title || '', text || '', !!playing),
    stopReadingAloud: () => A.stopReadingAloud(),
    keepScreenOn: on => A.keepScreenOn(!!on),
    // Pocket TTS: the user's model, tokenizer and voices, and recordings to clone (as in Redub)
    pocketBase: '/pocket-files/',
    pocketStatus: () => JSON.parse(A.pocketStatus() || '{}'),
    importPocket: onProgress => call(() => A.importPocket(), 'pocket', 'pocketProgress', onProgress),
    downloadPocket: onProgress => call(() => A.downloadPocket(), 'pocketDownload', 'pocketDownloadProgress', onProgress),
    cancelPocketDownload: () => A.cancelPocketDownload(),
    pocketDownloading: () => A.pocketDownloading(),
    async cloneAudio(onProgress) {
      const got = await call(() => A.pickCloneAudio(), 'cloneAudio', 'cloneProgress', onProgress);
      const res = await fetch('/work/clone.f32?' + Date.now());
      if (!res.ok) throw new Error('Could not read the recording');
      return { audio: new Float32Array(await res.arrayBuffer()), rate: got.rate || 24000 };
    },
    savePocketVoice: (name, bytes) => call(() => A.savePocketVoice(name, bytesToBase64(bytes)), 'pocketVoice'),
    deletePocketVoice: name => A.deletePocketVoice(name),
    toast: text => A.toast(text),
    // audiobooks and videos (BookExport.java)
    exportStatus: id => JSON.parse(A.exportStatus(id) || '{}'),
    exportStart: (id, ch) => A.exportStart(id, ch),
    exportWrite: b64 => A.exportWrite(b64),
    exportEnd: () => A.exportEnd(),
    exportAbort: () => A.exportAbort(),
    exportClear: id => A.exportClear(id),
    exportAssemble: (id, title, titles, onProgress) => call(() => A.exportAssemble(id, title, JSON.stringify(titles)), 'assembled', 'assembleProgress', onProgress),
    pickVideoPicture: id => call(() => A.pickVideoPicture(id), 'videoPicture'),
    makeVideo: (id, title, onProgress) => call(() => A.makeVideo(id, title), 'video', 'videoProgress', onProgress).then(p => p.name),
    // the whole library, backed up to a zip (anywhere the phone can save: Google Drive...) and put back
    backupLibrary: (json, fileName, onProgress) => call(() => A.backupLibrary(json, fileName), 'backup', 'backupProgress', onProgress),
    restoreLibrary: onProgress => call(() => A.restoreLibrary(), 'restore', 'restoreProgress', onProgress),
    bookFiles: () => JSON.parse(A.bookFiles() || '[]'),
    // the shelf's safe copy, in the app's own folder (shelfsafe.js)
    saveShelf: json => A.saveShelf(json),
    loadShelf: async () => A.loadShelf() || '',
  };
}

// ---- a stand-in for trying the page in a desktop browser ------------------------------------

function browserStandIn() {
  const pick = (accept, multiple) => new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = !!multiple;
    input.onchange = () => resolve([...input.files]);
    input.click();
  });
  // Files are kept in IndexedDB (the app keeps them in its own storage instead).
  const store = (() => {
    let db = null;
    const open = () => db || (db = new Promise((res, rej) => {
      const r = indexedDB.open('pocketreader-files', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('f');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction('f', mode);
        const req = fn(t.objectStore('f'));
        t.oncomplete = () => res(req && req.result);
        t.onerror = () => rej(t.error);
      });
    };
    return {
      put: (k, v) => tx('readwrite', s => s.put(v, k)),
      get: k => tx('readonly', s => s.get(k)),
      del: k => tx('readwrite', s => s.delete(k)),
    };
  })();
  const urls = new Map();
  const id = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  // Pictures are blob: URLs, made again after a reload from what is kept.
  window.__standInImage = async url => {
    if (!url.startsWith('standin:')) return url;
    if (urls.has(url)) return urls.get(url);
    const blob = await store.get(url);
    const u = blob ? URL.createObjectURL(blob) : '';
    urls.set(url, u);
    return u;
  };
  return {
    real: false,
    async importBooks(onProgress) {
      const files = await pick('.epub,.pdf,.lit,.txt,.text,.md,.html,.htm,.xhtml', true);
      if (!files.length) throw new Error('No book was chosen.');
      const books = [];
      for (const [i, f] of files.entries()) {
        const n = f.name.toLowerCase();
        const type = n.endsWith('.epub') ? 'epub' : n.endsWith('.pdf') ? 'pdf' : n.endsWith('.lit') ? 'lit' : /\.(x?html?)$/.test(n) ? 'html' : 'txt';
        const b = { id: id(), name: f.name, size: f.size, type };
        b.file = b.id + '.' + type;
        await store.put('book:' + b.file, f);
        books.push(b);
        onProgress && onProgress({ fraction: (i + 1) / files.length });
      }
      return { books, problems: '' };
    },
    bookUrl: book => 'standin-book:' + book.file,
    async fetchBook(book) { return store.get('book:' + book.file); },
    deleteBook: () => {},
    async pickImage(bookId, kind) {
      const [f] = await pick('image/*');
      if (!f) throw new Error('No picture was chosen.');
      const key = `standin:${bookId}-${kind}-${Date.now()}`;
      await store.put(key, f);
      return key;
    },
    async saveImage(bookId, kind, bytes) {
      const key = `standin:${bookId}-${kind}-${Date.now()}`;
      await store.put(key, new Blob([bytes]));
      return key;
    },
    async bookSize(book) { const b = await store.get('book:' + book.file); return b ? b.size : 0; },
    async bookPart(book, from, to) {
      const b = await store.get('book:' + book.file);
      if (!b) throw new Error('The book file is missing.');
      return new Uint8Array(await b.slice(from, to).arrayBuffer());
    },
    removeImage: () => {},
    readingAloud: () => {},
    stopReadingAloud: () => {},
    keepScreenOn: () => {},
    pocketBase: '/pocket-files/',
    pocketStatus: () => ({}),
    importPocket: async () => { throw new Error('Pocket TTS files can only be imported in the app.'); },
    downloadPocket: async () => { throw new Error('Pocket TTS is downloaded in the app.'); },
    cancelPocketDownload: () => {},
    pocketDownloading: () => false,
    cloneAudio: async () => { throw new Error('Cloning works in the app.'); },
    savePocketVoice: async () => ({}),
    deletePocketVoice: () => true,
    toast: text => console.log('[toast]', text),
    exportStatus: () => ({ done: [] }),
    exportStart: () => 'Audiobooks are made in the app.',
    exportWrite: () => '', exportEnd: () => '', exportAbort: () => {}, exportClear: () => {},
    exportAssemble: async () => { throw new Error('Audiobooks are made in the app.'); },
    pickVideoPicture: async () => { throw new Error('Videos are made in the app.'); },
    makeVideo: async () => { throw new Error('Videos are made in the app.'); },
    backupLibrary: async () => { throw new Error('Library backups are made in the app.'); },
    // the cover search, straight from the browser (Google Books and Open Library allow it)
    async netGet(url, mode = 'text', bookId = '') {
      const r = await fetch(url);
      if (!r.ok) throw new Error('The site answered ' + r.status + '.');
      if (mode === 'text') return { text: await r.text() };
      const blob = await r.blob();
      if (!/^image\//.test(blob.type)) throw new Error('That isn\'t a picture.');
      if (mode === 'thumb') return { data: await new Promise(res => { const f = new FileReader(); f.onload = () => res(f.result); f.readAsDataURL(blob); }) };
      return { url: await this.saveImage(bookId, mode, new Uint8Array(await blob.arrayBuffer())) };
    },
    restoreLibrary: async () => { throw new Error('Library backups are put back in the app.'); },
    bookFiles: () => [],
    saveShelf: json => store.put('__shelf', json),
    loadShelf: async () => (await store.get('__shelf')) || '',
  };
}

export const native = window.Android ? androidBridge(window.Android) : browserStandIn();

/** A URL the page can show for a stored picture ('' for none). */
export async function imageUrl(url) {
  if (!url) return '';
  return window.__standInImage ? window.__standInImage(url) : url;
}

/** The bytes of a book's file. */
export async function bookBytes(book) {
  if (native.fetchBook) {
    const blob = await native.fetchBook(book);
    if (!blob) throw new Error('The book file is missing.');
    return new Uint8Array(await blob.arrayBuffer());
  }
  const res = await fetch(native.bookUrl(book));
  if (!res.ok) throw new Error('The book file is missing.');
  return new Uint8Array(await res.arrayBuffer());
}
