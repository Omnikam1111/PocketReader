// Getting a recording ready to clone a voice from:
//
//   resample(x, from, to)        band-limited (windowed-sinc) rate change, no blur, no aliasing
//   tightenPauses(x, rate)       long silences inside the speech shortened to half a second
//   bestStretch(x, rate, sec)    the stretch of `sec` seconds with the most clear, continuous speech
//
// The cloner keeps the whole recording frame by frame, so what goes in matters: a muffled copy,
// three seconds of silence or a cough all end up in the voice.

// ---- resampling --------------------------------------------------------------------------

const ZEROS = 24;          // sinc zero crossings on each side of the centre
const TABLE = 512;         // filter table entries per zero crossing
let kernel = null;

function besselI0(x) {
  let sum = 1, term = 1;
  for (let k = 1; k < 30; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

// sinc(t) * Kaiser(beta 8.6), t in zero crossings from 0 to ZEROS, tabulated.
function table() {
  if (kernel) return kernel;
  kernel = new Float32Array(ZEROS * TABLE + 2);
  const beta = 8.6, norm = besselI0(beta);
  for (let i = 0; i < kernel.length; i++) {
    const t = i / TABLE;
    const r = t / ZEROS;
    const w = r >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / norm;
    kernel[i] = (t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t)) * w;
  }
  return kernel;
}

/** Changes the sample rate of mono audio, keeping everything below 96% of the lower Nyquist. */
export function resample(x, from, to) {
  if (from === to) return x.slice();
  const k = table();
  const ratio = to / from;
  const cutoff = 0.96 * Math.min(1, ratio);   // as a fraction of the source Nyquist
  const reach = ZEROS / cutoff;               // half the filter's length, in source samples
  const n = Math.floor(x.length * ratio);
  const out = new Float32Array(n);
  const scale = cutoff * TABLE;
  for (let i = 0; i < n; i++) {
    const t = i / ratio;
    const lo = Math.max(0, Math.ceil(t - reach)), hi = Math.min(x.length - 1, Math.floor(t + reach));
    let sum = 0;
    for (let j = lo; j <= hi; j++) {
      const p = Math.abs(t - j) * scale;
      const q = p | 0;
      if (q >= ZEROS * TABLE) continue;
      const f = p - q;
      sum += x[j] * (k[q] + (k[q + 1] - k[q]) * f);
    }
    out[i] = sum * cutoff;
  }
  return out;
}

// ---- where the speech is -----------------------------------------------------------------

const HOP_SEC = 0.02;

/** Per 20 ms: loudness in dB, and whether it is speech (well above the recording's quiet floor). */
export function speechMap(x, rate) {
  const hop = Math.round(rate * HOP_SEC);
  const n = Math.floor(x.length / hop);
  const db = new Float32Array(n), clip = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0, c = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) {
      s += x[j] * x[j];
      if (Math.abs(x[j]) > 0.985) c++;
    }
    db[i] = 10 * Math.log10(s / hop + 1e-10);
    clip[i] = c > 2 ? 1 : 0;
  }
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floor = sorted[Math.floor(n * 0.1)] ?? -100;
  const loud = sorted[Math.floor(n * 0.95)] ?? 0;
  const threshold = Math.max(floor + 12, loud - 30);
  const voiced = new Uint8Array(n);
  for (let i = 0; i < n; i++) voiced[i] = db[i] > threshold ? 1 : 0;
  // bridge tiny gaps (stops inside words) and drop lone blips (clicks)
  for (let i = 1; i < n - 2; i++) if (!voiced[i] && voiced[i - 1] && (voiced[i + 1] || voiced[i + 2])) voiced[i] = 1;
  for (let i = 1; i < n - 1; i++) if (voiced[i] && !voiced[i - 1] && !voiced[i + 1]) voiced[i] = 0;
  return { hop, db, voiced, clip, threshold };
}

/** Shortens silences inside the speech to `keep` seconds, joined with short crossfades. */
export function tightenPauses(x, rate, keep = 0.5) {
  const { hop, voiced } = speechMap(x, rate);
  const n = voiced.length;
  const keepFrames = Math.round(keep / HOP_SEC);
  const pieces = [];
  let from = 0, i = 0;
  while (i < n) {
    if (voiced[i]) { i++; continue; }
    let j = i;
    while (j < n && !voiced[j]) j++;
    if (i > 0 && j < n && j - i > keepFrames) {
      // keep half the allowance after the speech and half before the next
      const cutA = (i + (keepFrames >> 1)) * hop, cutB = (j - (keepFrames >> 1)) * hop;
      pieces.push([from, cutA]);
      from = cutB;
    }
    i = j;
  }
  pieces.push([from, x.length]);
  if (pieces.length === 1) return x.slice();
  const fade = Math.round(rate * 0.01);
  const total = pieces.reduce((a, [s, e]) => a + (e - s), 0) - fade * (pieces.length - 1);
  const out = new Float32Array(total);
  let at = 0;
  pieces.forEach(([s, e], p) => {
    for (let k = 0; k < e - s; k++) {
      let v = x[s + k];
      if (p > 0 && k < fade) {
        const w = k / fade;
        out[at + k] = out[at + k] * (1 - w) + v * w;
        continue;
      }
      out[at + k] = v;
    }
    at += e - s - fade;
  });
  return out;
}

/**
 * The best `seconds`-long stretch to clone from: as much speech as possible, starting where a
 * phrase starts and ending in a pause, with no long silences and no clipped peaks.
 * Returns { start, end } in samples, and the share of it that is speech.
 */
export function bestStretch(x, rate, seconds) {
  const { hop, voiced, clip } = speechMap(x, rate);
  const n = voiced.length;
  const want = Math.round(seconds / HOP_SEC);
  if (n <= want) return { start: 0, end: x.length, speech: share(voiced, clip, 0, n).speech };
  // starts: the beginning, and every phrase onset (speech after at least 150 ms of quiet)
  const starts = [0];
  for (let i = 8; i < n; i++) {
    if (voiced[i] && !voiced[i - 1]) {
      let quiet = 0;
      for (let j = i - 1; j >= 0 && !voiced[j] && quiet < 8; j--) quiet++;
      if (quiet >= 8) starts.push(Math.max(0, i - 5));     // 100 ms of lead-in
    }
  }
  let best = null;
  for (const s of starts) {
    let e = Math.min(n, s + want);
    // end in a pause (at least 150 ms of quiet) within the last 4 s, if there is one
    for (let j = e - 1, quiet = 0; j > e - 200 && j > s; j--) {
      quiet = voiced[j] ? 0 : quiet + 1;
      if (quiet >= 8) { e = j + 8; break; }
    }
    const sc = share(voiced, clip, s, e);
    // speech counts most; a long silence or clipping costs; a short stretch is worth less
    const score = sc.speechSec - 2 * sc.longPauseSec - 10 * sc.clipSec - 0.5 * Math.max(0, seconds * 0.8 - (e - s) * HOP_SEC);
    if (!best || score > best.score) best = { start: s * hop, end: Math.min(x.length, e * hop), speech: sc.speech, score };
  }
  return best;
}

function share(voiced, clip, s, e) {
  let speech = 0, clipped = 0, longPause = 0, run = 0;
  for (let i = s; i < e; i++) {
    if (voiced[i]) {
      speech++;
      if (run > 35) longPause += run - 35;     // quiet past 0.7 s
      run = 0;
    } else {
      run++;
    }
    clipped += clip[i];
  }
  return {
    speech: speech / Math.max(1, e - s),
    speechSec: speech * HOP_SEC,
    clipSec: clipped * HOP_SEC,
    longPauseSec: longPause * HOP_SEC,
  };
}

/**
 * A rough first pick, before any cleaning: the `seconds`-long stretch that looks most like speech.
 * Loudness alone cannot tell speech from music, but speech rises and falls with every syllable
 * (the loudness swings several dB a few times a second) while music under it stays steadier.
 */
export function speechyStretch(x, rate, seconds) {
  const { db } = speechMap(x, rate);
  const per = Math.round(1 / HOP_SEC);                     // frames per second
  const secs = Math.floor(db.length / per);
  const swing = new Float32Array(secs);
  for (let s = 0; s < secs; s++) {
    let m = 0;
    for (let i = s * per; i < (s + 1) * per; i++) m += db[i];
    m /= per;
    let v = 0;
    for (let i = s * per; i < (s + 1) * per; i++) v += (db[i] - m) ** 2;
    swing[s] = Math.min(12, Math.sqrt(v / per));
  }
  const want = Math.min(secs, Math.ceil(seconds));
  let best = 0, bestScore = -1, run = 0;
  for (let s = 0; s < secs; s++) {
    run += swing[s] - (s >= want ? swing[s - want] : 0);
    if (s >= want - 1 && run > bestScore) { bestScore = run; best = s - want + 1; }
  }
  const hop = Math.round(rate * HOP_SEC);
  return { start: best * per * hop, end: Math.min(x.length, (best + want) * per * hop) };
}

// ---- one speaker only ----------------------------------------------------------------------

/**
 * Speech cut into pieces of about 1.5 to 4 seconds at its pauses, for telling speakers apart.
 * Returns [[start, end], ...] in samples.
 */
export function speechPieces(x, rate) {
  const { hop, voiced } = speechMap(x, rate);
  const n = voiced.length;
  const runs = [];
  for (let i = 0; i < n;) {
    if (!voiced[i]) { i++; continue; }
    let j = i;
    while (j < n && (voiced[j] || (j + 12 < n && voiced.subarray(j, j + 12).some(Boolean)))) j++;   // gaps under 240 ms stay inside
    runs.push([i, j]);
    i = j;
  }
  const most = 200, least = 75;                     // frames: 4 s, 1.5 s
  const pieces = [];
  for (const [a, b] of runs) {
    const len = b - a;
    if (len <= most) { pieces.push([a, b]); continue; }
    const parts = Math.ceil(len / most);
    for (let k = 0; k < parts; k++) pieces.push([a + Math.round(k * len / parts), a + Math.round((k + 1) * len / parts)]);
  }
  // pieces too short to judge on their own join a neighbour when it is close
  const out = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && (p[1] - p[0] < least || last[1] - last[0] < least) && p[0] - last[1] < 15 && p[1] - last[0] <= 200) last[1] = p[1];
    else out.push([...p]);
  }
  return out.map(([a, b]) => [a * hop, Math.min(x.length, b * hop)]);
}

const SAME = 0.35;  // cosine similarity above which two pieces count as the same person (see speakers.js)

/**
 * Which pieces belong to the speaker wanted: `anchor` 'start' means the person speaking first
 * (at the playhead), 'most' the person who speaks the most. Pieces without a print (too short)
 * follow their neighbours: kept only when the nearest judged piece on each side is kept.
 * Returns { keep: [bool], others: number of pieces dropped }.
 */
export function oneSpeaker(prints, lengths, anchor) {
  const judged = prints.map((p, i) => (p ? i : -1)).filter(i => i >= 0);
  if (judged.length < 2) return { keep: prints.map(() => true), others: 0 };
  const sim = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
  let seed;
  if (anchor === 'start') {
    seed = judged[0];
  } else {
    // the piece most like everything else, weighted by length: the main speaker's middle
    let best = -Infinity;
    for (const i of judged) {
      let s = 0;
      for (const j of judged) if (j !== i) s += Math.max(0, sim(prints[i], prints[j])) * lengths[j];
      if (s > best) { best = s; seed = i; }
    }
  }
  // the speaker's print: the seed plus every piece like it, averaged, then checked once more
  let ref = Float32Array.from(prints[seed]);
  for (let round = 0; round < 2; round++) {
    const acc = new Float32Array(ref.length);
    for (const i of judged) if (sim(prints[i], ref) >= SAME) prints[i].forEach((v, k) => { acc[k] += v * lengths[i]; });
    const norm = Math.hypot(...acc) || 1;
    ref = acc.map(v => v / norm);
  }
  const keep = prints.map(p => (p ? sim(p, ref) >= SAME : null));
  for (let i = 0; i < keep.length; i++) {
    if (keep[i] !== null) continue;
    let l = i - 1, r = i + 1;
    while (l >= 0 && keep[l] === null) l--;
    while (r < keep.length && prints[r] === null) r++;
    keep[i] = (l < 0 || keep[l] === true) && (r >= keep.length || !!keep[r]);
  }
  return { keep: keep.map(Boolean), others: keep.filter(k => !k).length };
}

/** Joins the kept pieces with a short pause between them. */
export function joinPieces(x, rate, pieces, keep) {
  const gap = Math.round(rate * 0.3), fade = Math.round(rate * 0.01);
  const parts = pieces.filter((_, i) => keep[i]);
  const total = parts.reduce((a, [s, e]) => a + (e - s) + gap, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const [s, e] of parts) {
    const len = e - s;
    for (let k = 0; k < len; k++) {
      const edge = Math.min(1, k / fade, (len - 1 - k) / fade);
      out[at + k] = x[s + k] * edge;
    }
    at += len + gap;
  }
  return out;
}
