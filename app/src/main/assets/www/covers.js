// Finding a cover online: Google Books and Open Library, searched by the book's title and author
// (or any words the user types), merged into one list of choices with small previews. Nothing is
// kept until a choice is picked; then the full-size picture is saved as the book's cover or spine.

import { native } from './native.js';

const enc = encodeURIComponent;

/** Google Books: its own cover pictures, at their largest. */
async function googleBooks(q) {
  const { text } = await native.netGet(`https://www.googleapis.com/books/v1/volumes?q=${enc(q)}&maxResults=20&printType=books`);
  const items = (JSON.parse(text).items || []);
  return items.map(it => {
    const v = it.volumeInfo || {};
    const links = v.imageLinks || {};
    const small = (links.thumbnail || links.smallThumbnail || '').replace(/^http:/, 'https:');
    if (!small) return null;
    // the same picture, larger: no curled page corner, the biggest Google keeps
    const big = small.replace(/&edge=curl/, '').replace(/zoom=\d/, 'zoom=0') + '&fife=w900';
    return { thumb: small, full: big, fallback: small, title: v.title || '', author: (v.authors || []).join(', '), year: (v.publishedDate || '').slice(0, 4), from: 'Google Books' };
  }).filter(Boolean);
}

/** Open Library: each matching work's cover. */
async function openLibrary(q) {
  const { text } = await native.netGet(`https://openlibrary.org/search.json?q=${enc(q)}&limit=20&fields=title,author_name,first_publish_year,cover_i`);
  const docs = JSON.parse(text).docs || [];
  const out = [];
  for (const d of docs) {
    const id = d.cover_i;
    if (id) {
      out.push({ thumb: `https://covers.openlibrary.org/b/id/${id}-M.jpg`, full: `https://covers.openlibrary.org/b/id/${id}-L.jpg`,
        fallback: `https://covers.openlibrary.org/b/id/${id}-M.jpg`,
        title: d.title || '', author: (d.author_name || []).join(', '), year: d.first_publish_year ? String(d.first_publish_year) : '', from: 'Open Library' });
    }
  }
  return out;
}

/**
 * Searches both. `onFound(choice)` is told about each choice as its preview arrives (so the
 * list fills in as it comes). Returns how many were found, and any problem (if none were).
 */
export async function findCovers(q, onFound, signal) {
  const results = await Promise.allSettled([googleBooks(q), openLibrary(q)]);
  const lists = results.map(r => (r.status === 'fulfilled' ? r.value : []));
  // take turns from each site, so the best of both come first
  const all = [];
  for (let i = 0; i < Math.max(...lists.map(l => l.length)); i++) for (const l of lists) if (l[i]) all.push(l[i]);
  const seen = new Set();
  const choices = all.filter(c => !seen.has(c.thumb) && seen.add(c.thumb)).slice(0, 30);
  let shown = 0;
  // previews, four at a time; a few are pictures of "no cover", which are left out by their size
  let next = 0;
  const worker = async () => {
    while (next < choices.length && !(signal && signal.aborted)) {
      const c = choices[next++];
      try {
        const { data } = await native.netGet(c.thumb, 'thumb');
        if (data.length < 1800) continue;          // Open Library's and Google's empty placeholders are tiny
        if (signal && signal.aborted) return;
        c.preview = data;
        shown++;
        onFound(c);
      } catch (_) { /* that one couldn't be fetched */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  const failed = results.filter(r => r.status === 'rejected').map(r => r.reason && r.reason.message);
  return { count: shown, problem: shown ? '' : (failed[0] || '') };
}

/** Keeps a choice as the book's `kind` ('cover' or 'spine'): the full-size picture, or the preview's if that fails. */
export async function useCover(choice, bookId, kind) {
  try {
    return (await native.netGet(choice.full, kind, bookId)).url;
  } catch (_) {
    return (await native.netGet(choice.fallback, kind, bookId)).url;
  }
}
