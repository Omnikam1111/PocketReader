// Reading aloud with Kyutai's Pocket TTS, the same engine as Redub (phonon-tts, WebAssembly):
// your imported model, its voices and voices cloned on the phone.
//
// While a sentence is spoken the next few are already being made, so the voice runs on from one
// to the next; the sentence being read is highlighted and the pages turn by themselves.

import { PhononTTS, encodeWav } from './vendor/phonon/index.js';
import { native, onMediaButton, bytesToBase64 } from './native.js';
import { sentenceRanges } from './reader.js';
import { resample, tightenPauses, bestStretch } from './clone-prep.js';
import * as pronounce from './pronounce.js';

const VOICE_KEY = 'reader.voice';
const SPEED_KEY = 'reader.speed';
const AHEAD = 8;                    // pieces made in advance (about a paragraph or two)
const WORKERS_KEY = 'reader.workers';
const SAMPLE = 'Hello. This is how I sound reading your book.';
const SPEEDS = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2];

// Kyutai's own voices, by the names of their files (as in Redub).
const KYUTAI_VOICES = new Set(['alba', 'anna', 'azelma', 'bill_boerst', 'caro_davy', 'charles', 'cosette', 'eponine',
  'eve', 'fantine', 'george', 'jane', 'jean', 'javert', 'marius', 'mary', 'michael', 'paul', 'peter_yearsley',
  'stuart_bell', 'vera', 'giovanni', 'lola', 'juergen', 'rafael', 'daan', 'estelle']);

export function createSpeech({ reader, toast }) {
  // Two copies of the engine, each in its own worker on its own CPU core, take turns making the
  // pieces: while one sentence is heard, the next ones are being made two at a time.
  let tts = null;            // the first engine (always there once loaded)
  let extra = [];            // more engines, started once reading has begun
  let extraLoading = null;
  let loading = null;
  let wanted = Math.max(1, Math.min(2, +(localStorage.getItem(WORKERS_KEY) || 2)));
  let voices = [];
  let session = null;
  let speed = +(localStorage.getItem(SPEED_KEY) || 1);
  if (!SPEEDS.includes(speed)) speed = 1;

  // ---- the engine -----------------------------------------------------------------------------
  function status() { return native.pocketStatus() || {}; }
  function ready() { const s = status(); return !!(s.model && s.tokenizer && (s.voices || []).length); }

  function voiceList() {
    const st = status();
    const base = new URL(native.pocketBase, location.href).href;
    return (st.voices || []).map(v => {
      const kyutai = KYUTAI_VOICES.has(v.name.toLowerCase());
      return {
        name: v.name,
        url: base + 'voices/' + encodeURIComponent(v.file),
        label: kyutai ? v.name.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : v.name,
        mine: !kyutai,
      };
    }).sort((a, b) => (a.mine ? 0 : 1) - (b.mine ? 0 : 1) || a.label.localeCompare(b.label));
  }

  async function engine(say) {
    if (tts) return tts;
    if (loading) return loading;
    loading = (async () => {
      const st = status();
      if (!st.model || !st.tokenizer) throw new Error('Pocket TTS isn’t in the app yet: open Voices and import its files.');
      voices = voiceList();
      if (!voices.length) throw new Error('Pocket TTS has no voice yet: open Voices and import or clone one.');
      say && say('Loading the voice model…');
      tts = await PhononTTS.load({ lang: 'en', quant: 'q8', model: spec(), cache: false });
      tts.busy = 0;
      return tts;
    })();
    try { return await loading; }
    catch (e) { tts = null; throw e; }
    finally { loading = null; }
  }

  function spec() {
    const base = new URL(native.pocketBase, location.href).href;
    return {
      weights: { q8: base + 'model.safetensors' },          // 8-bit on the phone, as in Redub
      tokenizer: base + 'tokenizer.json',
      config: new URL('./pocket/config.json', location.href).href,
      voices: Object.fromEntries(voices.map(v => [v.name, v.url])),
      defaultVoice: voices[0].name,
    };
  }

  /** Starts the second engine in the background (once); reading goes on with one meanwhile. */
  function startExtra() {
    if (extraLoading || extra.length >= wanted - 1 || !tts) return;
    extraLoading = (async () => {
      try {
        const t = await PhononTTS.load({ lang: 'en', quant: 'q8', model: spec(), cache: false });
        t.busy = 0;
        if (tts && extra.length < wanted - 1) extra.push(t); else t.dispose();
      } catch (e) {
        console.warn('second voice engine not started:', e);   // e.g. not enough memory: one is fine
        wanted = 1;
      } finally {
        extraLoading = null;
      }
    })();
  }

  /** The engine with the least waiting work. */
  function pickEngine() {
    return [tts, ...extra].filter(Boolean).reduce((a, b) => (b.busy < a.busy ? b : a));
  }

  function disposeAll() {
    for (const t of [tts, ...extra]) if (t) t.dispose();
    tts = null; extra = [];
  }

  function currentVoice() {
    const list = voices.length ? voices : voiceList();
    const want = (reader.book && reader.book.voice) || localStorage.getItem(VOICE_KEY);
    return (list.find(v => v.name === want) || list[0] || {}).name;
  }

  /** Speech for `text` as a WAV blob (cancelled through `signal`). */
  async function speak(text, voice, signal) {
    const pcm = await speakPcm(text, voice, signal);
    return pcm ? encodeWav(pcm, tts.sampleRate) : null;
  }

  /** Speech for `text` as samples (silence at the ends trimmed). Words in the pronunciation dictionary are said its way. */
  async function speakPcm(text, voice, signal, asIs) {
    if (!asIs) text = pronounce.respell(text);
    await engine();
    const t = pickEngine();
    t.busy++;
    const chunks = [];
    try {
      const stream = t.stream(text, { voice, signal });
      for await (const pcm of stream) chunks.push(pcm);
    } finally {
      t.busy--;
    }
    if (signal && signal.aborted) return null;
    let n = 0;
    for (const c of chunks) n += c.length;
    const all = new Float32Array(n);
    let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    return trim(all, t.sampleRate);
  }

  /** Cuts silence at both ends, keeping a short natural pause after the sentence. */
  function trim(x, rate) {
    const th = 0.004;
    let a = 0, z = x.length;
    while (a < z && Math.abs(x[a]) < th) a++;
    while (z > a && Math.abs(x[z - 1]) < th) z--;
    a = Math.max(0, a - Math.round(rate * 0.02));
    z = Math.min(x.length, z + Math.round(rate * 0.18));
    return x.subarray(a, z);
  }

  // ---- what to read: linguistic sentences, not visual lines -------------------------------
  // A book importer can expose a wrapped line as a separate block. Treat those block
  // boundaries as layout only: keep collecting text until sentence-ending punctuation.
  // Also undo end-of-line hyphenation ("gaz-" + "ing" -> "gazing").
  function joinFragments(a, b) {
    a = String(a || '').trim();
    b = String(b || '').trim();
    if (!a) return b;
    if (!b) return a;
    if (/[\p{L}][\-‐‑\u00ad]$/u.test(a) && /^\p{Ll}/u.test(b)) return a.slice(0, -1) + b;
    return a + ' ' + b;
  }
  function sentenceEnded(text) { return /[.!?…]["'”’)\]]*$/u.test(text.trim()); }
  function cleanLineHyphenation(text) {
    return String(text || '').replace(/([\p{L}])[\-‐‑\u00ad]\s+(?=\p{Ll})/gu, '$1').replace(/\s+/g, ' ').trim();
  }

  function* pieces(from) {
    const MAX_PIECE = 900;
    for (let ch = from.ch; ch < reader.chapters; ch++) {
      const list = reader.sentences(ch);
      let k = ch === from.ch ? from.s : 0;
      let sentenceText = '', sentenceIds = [];
      let pieceText = '', pieceIds = [];
      const commitSentence = function* () {
        if (!sentenceText) return;
        const joined = pieceText ? pieceText + ' ' + sentenceText : sentenceText;
        if (pieceText && joined.length > MAX_PIECE) {
          if (/[^\s]/u.test(pieceText)) yield { ch, ids: pieceIds, text: pieceText };
          pieceText = sentenceText;
          pieceIds = sentenceIds;
        } else {
          pieceText = joined;
          pieceIds = pieceIds.concat(sentenceIds);
        }
        sentenceText = '';
        sentenceIds = [];
      };
      while (k < list.length) {
        const fragment = cleanLineHyphenation(list[k].text);
        sentenceText = joinFragments(sentenceText, fragment);
        sentenceIds.push(k);
        k++;
        if (sentenceEnded(sentenceText)) yield* commitSentence();
      }
      // A final sentence need not have terminal punctuation.
      yield* commitSentence();
      if (pieceText && /[\p{L}\p{N}]/u.test(pieceText)) yield { ch, ids: pieceIds, text: pieceText };
    }
  }

  // ---- the read-aloud session -------------------------------------------------------------
  async function start(from) {
    if (exporting) { toast('An audiobook is being made: reading aloud can start when it is done (or stopped).', 6000); return; }
    stop(true);
    const book = reader.book;
    if (!book) return;
    const s = session = {
      book, playing: true, ctrl: new AbortController(), queue: [], gen: pieces(from), done: false,
      audio: new Audio(), waiting: null,
    };
    s.audio.preservesPitch = true;
    render();
    try {
      await engine(text => bar(text));
    } catch (e) {
      session = null;
      render();
      toast(e.message, 7000);
      return;
    }
    if (session !== s) return;
    native.keepScreenOn(true);
    notify();
    produce(s);
    play(s);
  }

  /** Makes the next pieces, a few ahead of what is being heard. */
  async function produce(s) {
    const voice = currentVoice();
    startExtra();
    while (session === s && !s.done) {
      const engines = 1 + extra.length;
      const making = s.queue.filter(q => !q.url && !q.failed).length;
      // keep every engine busy (one piece each, plus one waiting), up to AHEAD pieces ahead
      if (s.queue.filter(q => !q.played).length >= AHEAD || making >= engines * 2) {
        await new Promise(r => { s.room = r; setTimeout(r, 400); });   // also wakes when an engine joins
        continue;
      }
      const next = s.gen.next();
      if (next.done) { s.done = true; break; }
      const item = { ...next.value, url: null, ready: null, audio: null };
      item.ready = speak(item.text, voice, s.ctrl.signal).then(wav => {
        if (wav && session === s) {
          item.url = URL.createObjectURL(wav);
          // the player for this piece is made and loaded now, so it starts the moment the last one ends
          item.audio = new Audio();
          item.audio.preservesPitch = true;
          item.audio.preload = 'auto';
          item.audio.src = item.url;
          item.audio.load();
        }
        s.room && s.room();
        s.waiting && s.waiting();
        return item;
      }, e => {
        item.failed = true;
        if (session === s && !s.ctrl.signal.aborted) { toast('Reading aloud stopped: ' + e.message, 6000); stop(); }
        return item;
      });
      s.queue.push(item);
      s.waiting && s.waiting();
    }
    s.waiting && s.waiting();
  }

  async function play(s) {
    while (session === s) {
      let item = s.queue.find(q => !q.played);
      if (!item) {
        if (s.done) break;
        bar('…');
        await new Promise(r => { s.waiting = r; });
        continue;
      }
      if (!item.url) {
        bar('…');
        try { await item.ready; } catch (_) { return; }
        if (session !== s) return;
        if (!item.url) { if (item.failed) return; continue; }
      }
      item.played = true;
      s.room && s.room();
      s.current = item;
      s.audio = item.audio;
      s.audio.playbackRate = speed;
      const ended = new Promise(r => {
        s.audio.onended = r;
        s.audio.onerror = r;
        s.stopped = r;
      });
      try {
        if (s.playing) await s.audio.play();
      } catch (_) { /* paused before it began */ }
      reader.showSentence(item.ch, item.ids).then(render);   // the page turns while the voice goes on
      await ended;
      s.audio.removeAttribute('src');
      URL.revokeObjectURL(item.url);
      s.queue.splice(s.queue.indexOf(item), 1);
      if (session !== s) return;
    }
    if (session === s) {
      toast('The end of the book.');
      stop();
    }
  }

  function pause() {
    if (!session) return;
    session.playing = false;
    session.audio.pause();
    native.keepScreenOn(false);
    notify();
    render();
  }

  function resume() {
    if (!session) return;
    session.playing = true;
    session.audio.play().catch(() => {});
    native.keepScreenOn(true);
    notify();
    render();
  }

  function stop(quiet) {
    const s = session;
    session = null;
    if (s) {
      s.ctrl.abort();
      s.audio.pause();
      s.audio.removeAttribute('src');
      s.stopped && s.stopped();
      s.room && s.room();
      s.waiting && s.waiting();
      for (const q of s.queue) {
        if (q.audio) { q.audio.pause(); q.audio.removeAttribute('src'); }
        if (q.url) URL.revokeObjectURL(q.url);
      }
    }
    native.keepScreenOn(false);
    native.stopReadingAloud();
    if (!quiet) reader.clearSpeaking();
    render();
  }

  function notify() {
    const s = session;
    if (!s) return;
    const ch = s.current ? reader.chapterTitle(s.current.ch) : '';
    native.readingAloud(s.book.title || 'Reading aloud', ch, s.playing);
  }

  // ---- the controls under the book -------------------------------------------------------------
  const el = reader.speechBar;
  el.innerHTML = `
    <button class="sp-play">▶ Read aloud</button>
    <button class="sp-stop" hidden>■</button>
    <button class="sp-speed" title="Speed">1×</button>
    <button class="sp-voice" title="Voice">Voice</button>
    <span class="sp-status"></span>`;
  const q = s => el.querySelector(s);
  function bar(text) { q('.sp-status').textContent = text || ''; }
  function render() {
    const s = session;
    q('.sp-play').textContent = !s ? '▶ Read aloud' : s.playing ? '❚❚ Pause' : '▶ Resume';
    q('.sp-stop').hidden = !s;
    q('.sp-speed').textContent = (speed === 1 ? '1' : String(speed)) + '×';
    const v = currentVoice();
    q('.sp-voice').textContent = v ? labelOf(v) : 'Voice';
    if (!s || s.current) bar('');
  }
  function labelOf(name) { return (voiceList().find(v => v.name === name) || { label: name }).label; }
  q('.sp-play').onclick = () => {
    if (!session) {
      if (!ready()) { openVoices(); return; }
      start(reader.firstSentence());
    } else if (session.playing) pause();
    else resume();
  };
  q('.sp-stop').onclick = () => stop();
  q('.sp-speed').onclick = () => {
    speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    localStorage.setItem(SPEED_KEY, String(speed));
    if (session) session.audio.playbackRate = speed;
    render();
  };
  q('.sp-voice').onclick = () => openVoices(true);

  // ---- voices: importing Pocket TTS, choosing, listening, cloning -------------------------------
  let voicesSheet = null;
  // the Pocket TTS download carries on if the sheet is closed; opening it again shows where it is
  let downloading = null;     // { text, fraction } while downloading
  function showDownload() {
    const sh = voicesSheet;
    if (!sh || !sh.querySelector('.v-download')) return;
    const d = downloading;
    sh.querySelector('.v-download').hidden = !!d;
    sh.querySelector('.v-dl').hidden = !d;
    if (d) {
      sh.querySelector('.v-status').textContent = d.text;
      sh.querySelector('.v-bar div').style.width = (d.fraction >= 0 ? d.fraction * 100 : 5) + '%';
    }
  }
  const mb = n => (n / 1048576).toFixed(n < 104857600 ? 1 : 0);
  async function downloadPocket() {
    if (downloading) return;
    downloading = { text: 'Starting the download…', fraction: 0 };
    showDownload();
    try {
      await native.downloadPocket(p => {
        if (p.phase === 'install') downloading = { text: 'Putting in ' + (p.file || 'the files') + '… ' + Math.round((p.fraction || 0) * 100) + '%', fraction: p.fraction || 0 };
        else downloading = { text: p.total > 0 ? `Downloading… ${mb(p.done)} of ${mb(p.total)} MB` : `Downloading… ${mb(p.done)} MB`, fraction: p.fraction };
        showDownload();
      });
      downloading = null;
      await refreshEngine();
      toast('Pocket TTS is ready.', 4000);
      if (voicesSheet) voicesSheet.querySelector('.v-setup') && openVoices();
    } catch (e) {
      downloading = null;
      showDownload();
      const st = voicesSheet && voicesSheet.querySelector('.v-status');
      if (st) st.textContent = e.message; else toast(e.message, 7000);
    }
  }

  // ---- the pronunciation dictionary -------------------------------------------------------------
  // A word the voice says wrongly, and a spelling that makes it sound right. Try it with the voice
  // (on its own, or in a sentence from the book) until it sounds right, then keep it.

  let hearing = null;
  async function hear(text, button, asIs) {
    if (hearing) { hearing.pause(); hearing = null; }
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '…';
    try {
      const pcm = await speakPcm(text, currentVoice(), null, asIs);
      if (pcm) {
        const a = hearing = new Audio(URL.createObjectURL(encodeWav(pcm, tts.sampleRate)));
        a.onended = () => URL.revokeObjectURL(a.src);
        await a.play();
      }
    } catch (err) {
      toast(err.message, 6000);
      if (!ready()) openVoices();
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  /** A sentence from the open book with `word` in it (or a made-up one). */
  function sentenceWith(word) {
    const re = pronounce.wordPattern(word, 'iu');
    if (reader.book) {
      for (let ch = 0; ch < reader.chapters; ch++) {
        const found = reader.sentences(ch).find(s => re.test(s.text) && s.text.length < 220);
        if (found) return found.text;
      }
    }
    return `This sentence has ${word} in it.`;
  }

  function openPronunciations(word = '') {
    const sheet = document.createElement('div');
    sheet.className = 'sheet-wrap';
    sheet.innerHTML = `
      <div class="sheet pron">
        <div class="sheet-head"><h2>Pronunciations</h2><button class="icon x">✕</button></div>
        <p class="hint">A word the voice says wrongly, and how it should sound. Spell it the way it sounds: split it into syllables with hyphens (Rast-lin), swap letters for ones that sound right (Kit-ee-ar-a), try it until it sounds right, then save it. The book still shows its own spelling.</p>
        <div class="p-form">
          <label>Word in the book <input class="p-word" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="Raistlin"></label>
          <label>Say it like <input class="p-say" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="Rast-lin"></label>
          <div class="row-btns">
            <button class="p-was" title="How the voice says it now">▶ As it is</button>
            <button class="p-hear" title="How it will sound">▶ Like this</button>
            <button class="p-sent" title="In a sentence from the book">▶ In a sentence</button>
          </div>
          <div class="row-btns"><button class="primary p-save">Save</button><button class="p-clear">Clear</button></div>
        </div>
        <div class="p-list"></div>
      </div>`;
    document.body.appendChild(sheet);
    const $ = s => sheet.querySelector(s);
    const close = () => { if (hearing) hearing.pause(); sheet.remove(); };
    $('.x').onclick = close;
    sheet.addEventListener('click', e => { if (e.target === sheet) close(); });
    const w = $('.p-word'), say = $('.p-say');
    let editing = '';
    w.value = word;
    const need = () => {
      if (!w.value.trim()) { toast('Type the word as it is in the book first.'); w.focus(); return false; }
      return true;
    };
    $('.p-was').onclick = e => need() && hear(w.value.trim(), e.currentTarget, true);
    $('.p-hear').onclick = e => need() && hear(say.value.trim() || w.value.trim(), e.currentTarget, true);
    $('.p-sent').onclick = e => {
      if (!need()) return;
      const s = sentenceWith(w.value.trim());
      const as = say.value.trim() ? s.replace(pronounce.wordPattern(w.value.trim()), say.value.trim()) : s;
      hear(as, e.currentTarget, false);       // the rest of the dictionary too
    };
    $('.p-save').onclick = () => {
      if (!need()) return;
      if (!say.value.trim()) { toast('Type how it should sound.'); say.focus(); return; }
      pronounce.put(w.value, say.value, editing);
      toast(`“${w.value.trim()}” will be said “${say.value.trim()}”.`);
      w.value = say.value = editing = '';
      fill();
    };
    $('.p-clear').onclick = () => { w.value = say.value = editing = ''; };
    const fill = () => {
      const box = $('.p-list');
      box.textContent = '';
      const list = pronounce.entries();
      if (!list.length) { box.innerHTML = '<p class="hint">No words yet.</p>'; return; }
      for (const e of list) {
        const row = document.createElement('div');
        row.className = 'p-row';
        row.innerHTML = `<button class="p-edit"><b></b> → <span></span></button><button class="icon p-play" title="Hear it">▶</button><button class="icon p-del" title="Delete">✕</button>`;
        row.querySelector('b').textContent = e.word;
        row.querySelector('span').textContent = e.say;
        row.querySelector('.p-edit').onclick = () => { w.value = e.word; say.value = e.say; editing = e.word; sheet.querySelector('.sheet').scrollTop = 0; };
        row.querySelector('.p-play').onclick = ev => hear(e.say, ev.currentTarget, true);
        row.querySelector('.p-del').onclick = () => { pronounce.remove(e.word); fill(); };
        box.appendChild(row);
      }
    };
    fill();
    if (!word) w.focus();
  }

  function openVoices(choosing) {
    voicesSheet && voicesSheet.remove();
    const sheet = voicesSheet = document.createElement('div');
    sheet.className = 'sheet-wrap';
    sheet.innerHTML = `
      <div class="sheet voices">
        <div class="sheet-head"><h2>Voices</h2><button class="icon x">✕</button></div>
        <div class="v-setup"></div>
        <div class="v-list"></div>
        <button class="v-pron">Pronunciations…</button>
        <label class="check v-two"><input type="checkbox"> Two voice engines at once (faster, no pauses; uses about twice the memory)</label>
        <details class="v-clone">
          <summary>Clone a voice</summary>
          <p class="hint">Pick a recording of one person speaking (any sound or video file, 10–30 seconds of speech is plenty). It is read on this phone and never leaves it.</p>
          <label>Name <input class="c-name" maxlength="40" placeholder="My voice"></label>
          <label>Seconds to use <select class="c-secs"><option>10</option><option selected>15</option><option>20</option><option>30</option></select></label>
          <label>Clean up the recording first (DeepFilterNet 3: hiss, hum, background noise, room echo)
            <select class="c-clean"><option value="full" selected>Full</option><option value="gentle">Gentle (keeps a little of the room)</option><option value="off">Off (the recording as it is)</option></select></label>
          <label class="check"><input type="checkbox" class="c-consent"> This is my voice, or its owner agreed to it being cloned.</label>
          <button class="primary c-go">Pick a recording…</button>
          <div class="c-status"></div>
        </details>
      </div>`;
    document.body.appendChild(sheet);
    const $ = s => sheet.querySelector(s);
    const close = () => { sheet.remove(); if (voicesSheet === sheet) voicesSheet = null; };
    $('.x').onclick = close;
    sheet.addEventListener('click', e => { if (e.target === sheet) close(); });
    $('.v-pron').onclick = () => openPronunciations();

    const fill = () => {
      const st = status();
      const list = voiceList();
      const missing = [!st.model && 'model.safetensors', !st.tokenizer && 'tokenizer.json'].filter(Boolean);
      $('.v-setup').innerHTML = missing.length ? `
        <p>Reading aloud and voice cloning use Kyutai's <b>Pocket TTS</b>, which isn't in the app yet.</p>
        <button class="primary v-download">Download Pocket TTS</button>
        <p class="hint">A large download from Google Drive, done once. Wi-Fi is best.</p>
        <div class="v-dl" hidden><div class="v-bar"><div></div></div><button class="small v-stop">Stop</button></div>
        <div class="v-status"></div>
        <details class="v-own">
          <summary>Or import the files yourself</summary>
          <p class="hint">Pick <b>model.safetensors</b> (kyutai/pocket-tts, the one with voice cloning), <b>tokenizer.json</b> and any voice files, all at once or as a zip. A <b>Redub models backup</b> zip works too.${missing.length < 2 ? ' Still needed: ' + missing.join(', ') + '.' : ''}</p>
          <button class="v-import">Import from a file…</button>
        </details>` : !list.length ? `
        <p class="hint">Now add a voice: import one, or clone one below.</p>
        <button class="primary v-import">Import voices…</button>
        <div class="v-status"></div>` : `<button class="v-import small">Import more voices…</button><div class="v-status"></div>`;
      if ($('.v-download')) {
        $('.v-download').onclick = () => downloadPocket();
        $('.v-stop').onclick = () => native.cancelPocketDownload();
        if (downloading) showDownload();
      }
      $('.v-import').onclick = async () => {
        try {
          const got = await native.importPocket(p => { $('.v-status').textContent = `Copying ${p.file || ''} ${Math.round((p.fraction || 0) * 100)}%`; });
          $('.v-status').textContent = 'Imported ' + got.imported + '.' + (got.problems ? ' ' + got.problems : '');
          await refreshEngine();
          fill();
        } catch (e) { $('.v-status').textContent = e.message; }
      };
      const box = $('.v-list');
      box.textContent = '';
      const current = currentVoice();
      for (const v of list) {
        const row = document.createElement('div');
        row.className = 'v-row' + (v.name === current ? ' on' : '');
        row.innerHTML = `<button class="v-name"></button><button class="icon v-hear" title="Listen">▶</button>${v.mine ? '<button class="icon v-del" title="Delete">🗑</button>' : ''}`;
        row.querySelector('.v-name').textContent = v.label + (v.mine ? ' · yours' : '');
        row.querySelector('.v-name').onclick = () => {
          localStorage.setItem(VOICE_KEY, v.name);
          if (reader.book) { reader.book.voice = v.name; reader.savePosition(); }
          if (session) { const from = session.current ? { ch: session.current.ch, s: session.current.ids[0] } : reader.firstSentence(); start(from); }
          fill(); render();
          if (choosing) close();
        };
        row.querySelector('.v-hear').onclick = async e => {
          const b = e.currentTarget;
          b.textContent = '…';
          try {
            const wav = await speak(SAMPLE, v.name);
            const a = new Audio(URL.createObjectURL(wav));
            a.onended = () => URL.revokeObjectURL(a.src);
            a.play();
          } catch (err) { toast(err.message, 6000); }
          b.textContent = '▶';
        };
        const del = row.querySelector('.v-del');
        if (del) del.onclick = async () => {
          if (!confirm('Delete the voice ' + v.label + '?')) return;
          native.deletePocketVoice(v.name);
          await refreshEngine();
          fill(); render();
        };
        box.appendChild(row);
      }
    };
    fill();
    const two = $('.v-two input');
    two.checked = wanted === 2 || +(localStorage.getItem(WORKERS_KEY) || 2) === 2;
    two.onchange = () => {
      wanted = two.checked ? 2 : 1;
      localStorage.setItem(WORKERS_KEY, String(wanted));
      if (wanted === 1) { for (const t of extra) t.dispose(); extra = []; }
      else if (session) startExtra();
    };

    $('.c-go').onclick = async () => {
      const name = $('.c-name').value.trim().replace(/[\\/:*?"<>|]/g, ' ').slice(0, 40).trim();
      const say = t => { $('.c-status').textContent = t; };
      try {
        if (!status().model) {
          $('.v-setup').scrollIntoView({ behavior: 'smooth' });
          throw new Error('Cloning needs Pocket TTS: download it (or import it) above first.');
        }
        if (!name) throw new Error('Give the new voice a name.');
        if (!$('.c-consent').checked) throw new Error('Tick the box to confirm you may clone this voice.');
        if (voiceList().some(v => v.name.toLowerCase() === name.toLowerCase())) throw new Error('There is already a voice called ' + name + '.');
        const seconds = +$('.c-secs').value;
        say('Waiting for the recording…');
        const { audio, rate } = await native.cloneAudio(p => say('Reading the recording… ' + Math.round((p.fraction || 0) * 100) + '%'));
        if (audio.length < rate * 3) throw new Error('That is only ' + (audio.length / rate).toFixed(1) + ' s of sound: use at least 10 seconds of speech.');
        // the noise, hiss and echo taken out first, so the clone learns the voice and not the room
        let x24;
        const clean = $('.c-clean').value;
        if (clean !== 'off') {
          say('Cleaning up the recording… 0%');
          const x48 = await denoise(resample(audio, rate, 48000), clean === 'gentle' ? 18 : 0,
            f => say('Cleaning up the recording… ' + Math.round(f * 100) + '%'));
          x24 = resample(x48, 48000, 24000);
        } else {
          x24 = resample(audio, rate, 24000);
        }
        say('Finding the clearest speech…');
        // as in Redub: long pauses shortened, the clearest stretch kept
        const tight = tightenPauses(x24, 24000, 0.5);
        const pick = bestStretch(tight, 24000, seconds);
        const clip = tight.slice(pick.start, pick.end);
        if (clip.length < 24000 * 3 || pick.speech < 0.25) throw new Error('There is not enough clear speech in that recording. Try one with one person talking.');
        say('Listening to the voice…');
        const made = await runCloner(clip, f => say('Listening to the voice… ' + Math.round(f * 100) + '%'));
        say('Saving…');
        await native.savePocketVoice(name, made.file);
        localStorage.setItem(VOICE_KEY, name);
        await refreshEngine();
        say(`${name} is ready: ${made.seconds.toFixed(1)} s of speech used. Tap ▶ to hear it.`);
        $('.c-name').value = '';
        fill(); render();
      } catch (e) {
        say(e.message);
      }
    };
  }

  /** DeepFilterNet 3 on 48 kHz sound; `limitDb` > 0 keeps the noise that many dB down instead of all of it. */
  function denoise(x48, limitDb, onProgress) {
    const w = new Worker(new URL('./deepfilter-worker.js', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      w.onmessage = ({ data }) => {
        if (data.type === 'progress') onProgress(data.fraction);
        else if (data.type === 'done') { w.terminate(); resolve(data.audio); }
        else if (data.type === 'error') { w.terminate(); reject(new Error(data.message)); }
      };
      w.onerror = e => { w.terminate(); reject(new Error(e.message || 'The noise cleaner stopped.')); };
      const copy = x48.slice();
      w.postMessage({ audio: copy, limitDb }, [copy.buffer]);
    });
  }

  let cloner = null;
  function runCloner(audio, onProgress) {
    cloner = cloner || new Worker(new URL('./pocket-clone-worker.js', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      cloner.onmessage = ({ data }) => {
        if (data.type === 'progress') onProgress(data.fraction);
        else if (data.type === 'done') resolve(data);
        else if (data.type === 'error') reject(new Error(data.message));
      };
      cloner.onerror = e => reject(new Error(e.message || 'The voice cloner stopped.'));
      const copy = audio.slice();
      cloner.postMessage({
        modelUrl: new URL(native.pocketBase + 'model.safetensors', location.href).href,
        encoderUrl: new URL('./pocket/pocket-voice-encoder.onnx', location.href).href,
        audio: copy,
      }, [copy.buffer]);
    });
  }

  /** New or removed voices: a loaded engine learns the new ones (or starts again if one went). */
  async function refreshEngine() {
    const list = voiceList();
    if (tts) {
      const gone = voices.some(v => !list.find(x => x.name === v.name));
      if (gone) { if (session) stop(); disposeAll(); }
      else for (const t of [tts, ...extra]) {
        const have = new Set(t.voices);
        for (const v of list) if (!have.has(v.name)) await t.addVoice(v.name, v.url);
      }
    }
    voices = list;
  }

  // ---- audiobooks: the whole book, chapter by chapter, both engines at once ------------------
  let exporting = null;

  /** Audio pieces follow sentence punctuation, never the book's visual line/block layout. */
  function chapterPieces(chapter) {
    const out = [];
    const MAX_PIECE = 900;
    let sentenceText = '';
    let pieceText = '';
    const commitSentence = () => {
      if (!sentenceText) return;
      const joined = pieceText ? pieceText + ' ' + sentenceText : sentenceText;
      if (pieceText && joined.length > MAX_PIECE) {
        if (/[\p{L}\p{N}]/u.test(pieceText)) out.push(pieceText);
        pieceText = sentenceText;
      } else pieceText = joined;
      sentenceText = '';
    };
    for (const b of chapter.blocks) {
      if (!b.text) continue;
      const normalized = cleanLineHyphenation(b.text);
      for (const [a, z] of sentenceRanges(normalized)) {
        sentenceText = joinFragments(sentenceText, normalized.slice(a, z));
        if (sentenceEnded(sentenceText)) commitSentence();
      }
    }
    commitSentence();
    if (pieceText && /[\p{L}\p{N}]/u.test(pieceText)) out.push(pieceText);
    return out;
  }

  function silence(seconds) { return new Float32Array(Math.round(24000 * seconds)); }

  function pcm16(x) {
    const out = new Uint8Array(x.length * 2);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < x.length; i++) dv.setInt16(i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
    return out;
  }

  /**
   * Makes the audiobook of `book` (chapters already made are kept, so it carries on where it stopped)
   * and saves it to Music/Pocket Reader. `say(text, fraction)` reports progress.
   */
  async function makeAudiobook(book, text, say, keepService) {
    if (exporting) throw new Error('An audiobook is already being made.');
    if (session) stop();
    const ctrl = new AbortController();
    exporting = { ctrl };
    const title = book.title || 'Audiobook';
    const notify = t => native.readingAloud(title, t, true);
    // the foreground service (notification + wake lock) from the very start, so sleep can't stop it
    notify('Creating the audiobook…');
    try {
      await engine(t => say(t, 0));
      if (tts.sampleRate !== 24000) throw new Error('Unexpected sample rate ' + tts.sampleRate);
      startExtra();
      const voice = (voiceList().find(v => v.name === (book.voice || localStorage.getItem(VOICE_KEY))) || voiceList()[0]).name;
      const st = native.exportStatus(book.id);
      const done = new Set(st.done || []);
      const sizes = text.chapters.map(c => c.blocks.reduce((n, b) => n + (b.text || '').length, 0));
      const total = sizes.reduce((a, b) => a + b, 0) || 1;
      let doneChars = sizes.reduce((n, len, i) => n + (done.has(i) ? len : 0), 0);
      for (let ch = 0; ch < text.chapters.length; ch++) {
        if (done.has(ch)) continue;
        const pieces = chapterPieces(text.chapters[ch]);
        let err = native.exportStart(book.id, ch);
        if (err) throw new Error(err);
        // several pieces at once (two engines); written in order as they finish
        const pend = [];
        let next = 0;
        const launch = () => {
          while (pend.length < 4 + extra.length * 2 && next < pieces.length) {
            const t = pieces[next++];
            pend.push(speakPcm(t, voice, ctrl.signal).then(x => ({ x, len: t.length })));
            startExtra();
          }
        };
        launch();
        native.exportWrite(bytesToBase64(pcm16(silence(0.4))));
        while (pend.length) {
          const { x, len } = await pend.shift();
          if (ctrl.signal.aborted) throw new Error('Stopped.');
          launch();
          err = native.exportWrite(bytesToBase64(pcm16(x)));
          if (err) throw new Error(err);
          native.exportWrite(bytesToBase64(pcm16(silence(0.25))));   // the pause after a sentence
          doneChars += len;
          const f = Math.min(0.99, doneChars / total);
          const msg = `${text.chapters[ch].title}: ${Math.round(f * 100)}%`;
          say(msg, f);
          if (Math.random() < 0.15) notify('Creating the audiobook · ' + Math.round(f * 100) + '%');
        }
        native.exportWrite(bytesToBase64(pcm16(silence(1.2))));          // between chapters
        err = native.exportEnd();
        if (err) throw new Error(err);
      }
      say('Putting the chapters together…', 0.99);
      const got = await native.exportAssemble(book.id, title, text.chapters.map(c => c.title));
      return got;
    } catch (e) {
      native.exportAbort();
      throw e;
    } finally {
      exporting = null;
      if (!keepService) native.stopReadingAloud();
    }
  }

  function cancelExport() { if (exporting) exporting.ctrl.abort(); }

  onMediaButton(action => {
    if (exporting) { if (action === 'stop') cancelExport(); return; }
    if (action === 'stop') stop();
    else if (session) (session.playing ? pause() : resume());
  });

  render();
  return {
    makeAudiobook,
    cancelExport,
    get exporting() { return !!exporting; },
    readFrom: at => start(at),
    stop,
    get active() { return !!session; },
    openVoices,
    openPronunciations,
    render,
  };
}
