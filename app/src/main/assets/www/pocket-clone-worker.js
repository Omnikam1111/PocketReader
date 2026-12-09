// Pocket TTS voice cloning, in a worker: turns a recording into a voice embedding.
//
// The Mimi encoder of Pocket TTS and its speaker projection run as pocket/pocket-voice-encoder.onnx,
// a graph without weights: every weight is an input, read here from the user's own
// model.safetensors (byte ranges only, about 20 MB of the 220 MB). The result is what
// pocket_tts computes in get_state_for_audio_prompt: bos_before_voice followed by
// speaker_proj(latents), one 1024-wide row per 80 ms of speech.
//
// The encoder is causal and its attention looks back 250 frames (1.25 s), so a long recording is
// encoded in windows with a few seconds of lead-in each; the output is the same as in one go,
// without one huge attention matrix.

import * as ort from './vendor/ort/ort.wasm.min.mjs';

const file = name => new URL('./vendor/ort/' + name, import.meta.url).href;
ort.env.wasm.wasmPaths = { mjs: file('ort-wasm-simd-threaded.asyncify.mjs'), wasm: file('ort-wasm-simd-threaded.asyncify.wasm') };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const RATE = 24000;
const FRAME = 1920;          // samples per output frame (12.5 Hz)
const LEAD = 36;             // frames of lead-in per window, more than the encoder looks back
const BODY = 80;             // frames kept per window
const MAX_SECONDS = 30;

let session = null;
let weights = null;          // { name: ort.Tensor }
let bos = null;
let weightsFor = null;

async function header(url) {
  const head = new DataView(await (await fetch(url + '?from=0&to=8')).arrayBuffer());
  const n = Number(head.getBigUint64(0, true));
  if (!(n > 0 && n < 50e6)) throw new Error('That model file is not a safetensors file.');
  const json = JSON.parse(new TextDecoder().decode(await (await fetch(`${url}?from=8&to=${8 + n}`)).arrayBuffer()));
  return { json, base: 8 + n };
}

function toFloat(info, buf) {
  const count = info.shape.reduce((a, b) => a * b, 1);
  if (info.dtype === 'F32') return new Float32Array(buf.slice(0), 0, count);
  const out = new Float32Array(count);
  const src = new Uint16Array(buf);
  if (info.dtype === 'BF16') {
    const u = new Uint32Array(out.buffer);
    for (let i = 0; i < count; i++) u[i] = src[i] << 16;
  } else if (info.dtype === 'F16') {
    for (let i = 0; i < count; i++) {
      const h = src[i], s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
      out[i] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
    }
  } else {
    throw new Error('Unsupported tensor type ' + info.dtype + ' in the model.');
  }
  return out;
}

async function prepare(modelUrl, encoderUrl, progress) {
  if (weightsFor === modelUrl && session) return;
  session = session || await ort.InferenceSession.create(encoderUrl, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  const { json, base } = await header(modelUrl);
  const names = session.inputNames.filter(n => n !== 'audio');
  const missing = names.concat('flow_lm.bos_before_voice').filter(n => !json[n]);
  if (missing.length) {
    throw new Error(missing.some(n => n.startsWith('mimi.encoder'))
      ? 'This Pocket TTS model has no voice encoder, so it cannot clone voices. Import the model from kyutai/pocket-tts (the one with voice cloning).'
      : 'This model file is missing ' + missing[0] + '.');
  }
  weights = {};
  let done = 0;
  for (const n of names) {
    const info = json[n];
    const [a, b] = info.data_offsets;
    const buf = await (await fetch(`${modelUrl}?from=${base + a}&to=${base + b}`)).arrayBuffer();
    if (buf.byteLength !== b - a) throw new Error('Could not read ' + n + ' from the model.');
    weights[n] = new ort.Tensor('float32', toFloat(info, buf), info.shape);
    progress(++done / (names.length + 1) * 0.3);
  }
  const bi = json['flow_lm.bos_before_voice'];
  const bb = await (await fetch(`${modelUrl}?from=${base + bi.data_offsets[0]}&to=${base + bi.data_offsets[1]}`)).arrayBuffer();
  bos = toFloat(bi, bb);
  weightsFor = modelUrl;
}

// pocket_tts.data.audio_utils.end_on_pause: cut trailing silence (20 ms frames 35 dB under the
// loudest), fade the last 20 ms, end on 80 ms of silence.
function endOnPause(wav) {
  const frame = Math.round(0.02 * RATE);
  const n = Math.floor(wav.length / frame);
  if (!n) return wav;
  const db = new Float32Array(n);
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * frame; j < (i + 1) * frame; j++) s += wav[j] * wav[j];
    db[i] = 20 * Math.log10(Math.sqrt(s / frame) + 1e-12);
    if (db[i] > max) max = db[i];
  }
  let last = 0;
  for (let i = 0; i < n; i++) if (db[i] > max - 35) last = i;
  const end = (last + 1) * frame;
  const fade = Math.min(Math.round(0.02 * RATE), end);
  const out = new Float32Array(end + Math.round(0.08 * RATE));
  out.set(wav.subarray(0, end));
  for (let i = 0; i < fade; i++) out[end - fade + i] *= fade > 1 ? 1 - i / (fade - 1) : 0;
  return out;
}

async function encode(audio, progress) {
  const total = Math.ceil(audio.length / FRAME);
  const padded = new Float32Array(total * FRAME);
  padded.set(audio);
  const rows = [];
  for (let start = 0; start < total; start += BODY) {
    const from = Math.max(0, start - LEAD), to = Math.min(total, start + BODY);
    const chunk = padded.slice(from * FRAME, to * FRAME);
    const feeds = { audio: new ort.Tensor('float32', chunk, [1, 1, chunk.length]), ...weights };
    const out = (await session.run(feeds)).emb;          // [1, frames, 1024]
    const dim = out.dims[2];
    const skip = start - from;
    for (let f = skip; f < out.dims[1]; f++) rows.push(out.data.slice(f * dim, (f + 1) * dim));
    progress(0.3 + 0.7 * to / total);
  }
  return rows;
}

// A voice file the engine reads: one F32 tensor "emb" [1, frames, 1024].
function safetensors(rows, meta) {
  const dim = rows[0].length;
  const bytes = rows.length * dim * 4;
  const head = { emb: { dtype: 'F32', shape: [1, rows.length, dim], data_offsets: [0, bytes] }, __metadata__: meta };
  let text = JSON.stringify(head);
  text += ' '.repeat((8 - (text.length % 8)) % 8);
  const h = new TextEncoder().encode(text);
  const out = new Uint8Array(8 + h.length + bytes);
  new DataView(out.buffer).setBigUint64(0, BigInt(h.length), true);
  out.set(h, 8);
  const data = new Float32Array(out.buffer, 8 + h.length, rows.length * dim);
  rows.forEach((r, i) => data.set(r, i * dim));
  return out;
}

self.onmessage = async ({ data }) => {
  const progress = fraction => self.postMessage({ type: 'progress', fraction });
  try {
    const t0 = performance.now();
    await prepare(data.modelUrl, data.encoderUrl, progress);
    let audio = data.audio;
    if (audio.length > MAX_SECONDS * RATE) audio = audio.subarray(0, MAX_SECONDS * RATE);
    audio = endOnPause(audio);
    const rows = [bos, ...(await encode(audio, progress))];
    const file = safetensors(rows, { format: 'pocket-tts voice embedding', source: 'Redub', seconds: (audio.length / RATE).toFixed(1) });
    self.postMessage({ type: 'done', file, frames: rows.length, seconds: audio.length / RATE, ms: Math.round(performance.now() - t0) }, [file.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
