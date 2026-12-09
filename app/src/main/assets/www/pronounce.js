// The pronunciation dictionary: words the voice says wrongly, each with a spelling that sounds
// right ("Raistlin" → "Rast-lin"). Whenever a word in it comes up, the voice is given the
// sounds-like spelling instead; the page still shows the book's own words. Whole words only, any
// capitals ("raistlin", "RAISTLIN" and "Raistlin's" all match); longer entries win over shorter
// ones, so "Tas Burrfoot" can sound different from "Tas".

const KEY = 'reader.pronounce';
let cache = null;

/** The entries: [{ word, say }], as kept. */
export function entries() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter(e => e && typeof e.word === 'string' && typeof e.say === 'string') : [];
  } catch (_) { return []; }
}

function save(list) {
  list.sort((a, b) => a.word.localeCompare(b.word));
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (_) { /* full */ }
  cache = null;
}

/** Adds an entry, or changes the one for the same word. */
export function put(word, say, was) {
  word = word.trim().replace(/\s+/g, ' ');
  say = say.trim().replace(/\s+/g, ' ');
  if (!word || !say) return;
  const list = entries().filter(e => e.word.toLowerCase() !== word.toLowerCase() && (!was || e.word.toLowerCase() !== was.toLowerCase()));
  list.push({ word, say });
  save(list);
}

export function remove(word) {
  save(entries().filter(e => e.word.toLowerCase() !== word.toLowerCase()));
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A regular expression for a word with any spacing and capitals, as a whole word. */
export function wordPattern(word, flags = 'giu') {
  return new RegExp('(?<![\\p{L}\\p{N}])' + word.split(/\s+/).map(escape).join('\\s+') + '(?![\\p{L}\\p{N}])', flags);
}

/** `text` with every word in the dictionary swapped for how it should sound. */
export function respell(text, list) {
  if (!list) {
    const raw = localStorage.getItem(KEY) || '';
    if (!cache || cache.raw !== raw) {
      const all = entries().filter(e => e.word.toLowerCase() !== e.say.toLowerCase());
      all.sort((a, b) => b.word.length - a.word.length);
      cache = all.length ? {
        re: new RegExp('(?<![\\p{L}\\p{N}])(?:' + all.map(e => e.word.split(/\s+/).map(escape).join('\\s+')).join('|') + ')(?![\\p{L}\\p{N}])', 'giu'),
        say: new Map(all.map(e => [e.word.toLowerCase().replace(/\s+/g, ' '), e.say])),
      } : { re: null };
      cache.raw = raw;
    }
    if (!cache.re) return text;
    return text.replace(cache.re, m => cache.say.get(m.toLowerCase().replace(/\s+/g, ' ')) ?? m);
  }
  let out = text;
  for (const e of [...list].sort((a, b) => b.word.length - a.word.length)) out = out.replace(wordPattern(e.word), e.say);
  return out;
}
