// Cleaning a recording before cloning a voice from it: DeepFilterNet 3 (Schröter et al., MIT /
// Apache-2.0), run with ONNX Runtime. It takes away hiss, hum, background noise and some room echo,
// keeping the voice, so the clone learns the voice and not the room.
//
// The three network parts (deepfilter/enc.onnx, erb_dec.onnx, df_dec.onnx) are the official ONNX
// export. What they don't include is done here, the same way as the reference library (libDF):
// the 48 kHz STFT (960-point Vorbis window, 480 hop), the ERB-band and complex features with their
// running normalisation, the ERB gains and the 5-frame deep filter on the lowest 96 bins, and the
// overlap-add back to sound. Checked against libDF to within float rounding.
//
// Message in: { audio: Float32Array (48 kHz mono), limitDb?: number }
// Messages out: { type: 'progress', fraction }, { type: 'done', audio }, { type: 'error', message }

import * as ort from './vendor/ort/ort.wasm.min.mjs';

const file = name => new URL('./vendor/ort/' + name, import.meta.url).href;
ort.env.wasm.wasmPaths = { mjs: file('ort-wasm-simd-threaded.asyncify.mjs'), wasm: file('ort-wasm-simd-threaded.asyncify.wasm') };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const SR = 48000, FFT = 960, HOP = 480, BINS = FFT / 2 + 1, NERB = 32, NDF = 96, ORDER = 5, DF_LA = 2, CONV_LA = 2;
const WIDTHS = [1, 1, 1, 1, 1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 5, 7, 7, 8, 10, 12, 13, 15, 18, 20, 24, 28, 31, 37, 42, 50, 56, 67];
const ALPHA = 0.99;                 // exp(-hop / sr / 1 s), rounded as DeepFilterNet does
const CHUNK = 3000;                 // frames per network run (30 s); longer recordings go in pieces
const CONTEXT = 500;                // frames of overlap on each side, so the pieces join without a seam

// ---- an FFT for 960 points (2^6 · 3 · 5): mixed radix, recursive, twiddles made once ----------
const N = FFT;
const cosT = new Float64Array(N), sinT = new Float64Array(N);
for (let i = 0; i < N; i++) { cosT[i] = Math.cos(-2 * Math.PI * i / N); sinT[i] = Math.sin(-2 * Math.PI * i / N); }
const FACTORS = [2, 2, 2, 2, 2, 2, 3, 5];

/** In-place-ish complex DFT of length n (n divides 960), `sign` -1 forward, +1 inverse (unscaled). */
function fft(re, im, n, stride, sign, fi, outRe, outIm, off) {
  if (n === 1) { outRe[off] = re[0]; outIm[off] = im[0]; return; }
  const p = FACTORS[fi], m = n / p;
  // split into p interleaved sub-sequences
  const subRe = [], subIm = [];
  for (let q = 0; q < p; q++) {
    const sr = new Float64Array(m), si = new Float64Array(m);
    for (let k = 0; k < m; k++) { sr[k] = re[k * p + q]; si[k] = im[k * p + q]; }
    const or = new Float64Array(m), oi = new Float64Array(m);
    fft(sr, si, m, stride * p, sign, fi + 1, or, oi, 0);
    subRe.push(or); subIm.push(oi);
  }
  for (let k = 0; k < m; k++) {
    for (let s = 0; s < p; s++) {
      const kk = k + s * m;
      let accR = 0, accI = 0;
      for (let q = 0; q < p; q++) {
        const t = ((q * kk) % n) * stride;          // twiddle W_n^(q·kk) = W_N^(q·kk·stride)
        const c = cosT[t], sn = sign < 0 ? sinT[t] : -sinT[t];
        const a = subRe[q][k], b = subIm[q][k];
        accR += a * c - b * sn;
        accI += a * sn + b * c;
      }
      outRe[off + kk] = accR; outIm[off + kk] = accI;
    }
  }
}

function dft(re, im, sign) {
  const oR = new Float64Array(N), oI = new Float64Array(N);
  fft(re, im, N, 1, sign, 0, oR, oI, 0);
  return [oR, oI];
}

// ---- STFT, features, synthesis (as libDF) -------------------------------------------------------
const WIN = new Float64Array(FFT);
for (let n = 0; n < FFT; n++) WIN[n] = Math.sin(0.5 * Math.PI * Math.sin(Math.PI * (n + 0.5) / FFT) ** 2);
const WNORM = 1 / (FFT * FFT / (2 * HOP));

/** Frames of the spectrum: re/im as [T][481]. */
function analysis(x) {
  const T = Math.floor(x.length / HOP);
  const re = new Float32Array(T * BINS), im = new Float32Array(T * BINS);
  const buf = new Float64Array(FFT), zero = new Float64Array(FFT);
  for (let t = 0; t < T; t++) {
    // the window covers the last FFT samples up to the end of this hop (zeros before the start)
    const end = (t + 1) * HOP;
    for (let n = 0; n < FFT; n++) {
      const i = end - FFT + n;
      buf[n] = (i >= 0 ? x[i] : 0) * WIN[n];
    }
    const [R, I] = dft(buf, zero, -1);
    for (let k = 0; k < BINS; k++) { re[t * BINS + k] = R[k] * WNORM; im[t * BINS + k] = I[k] * WNORM; }
  }
  return { T, re, im };
}

function synthesis(T, re, im) {
  const y = new Float32Array(T * HOP);
  const mem = new Float64Array(FFT - HOP);
  const R = new Float64Array(FFT), I = new Float64Array(FFT);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < BINS; k++) { R[k] = re[t * BINS + k]; I[k] = im[t * BINS + k]; }
    for (let k = BINS; k < FFT; k++) { R[k] = R[FFT - k]; I[k] = -I[FFT - k]; }   // the mirrored half
    const [r] = dft(R, I, 1);
    for (let n = 0; n < FFT; n++) r[n] *= WIN[n];
    for (let n = 0; n < FFT - HOP; n++) r[n] += mem[n];
    for (let n = 0; n < HOP; n++) y[t * HOP + n] = r[n];
    for (let n = 0; n < FFT - HOP; n++) mem[n] = r[HOP + n];
  }
  return y;
}

function features(T, re, im) {
  const erb = new Float32Array(T * NERB);
  const spec = new Float32Array(2 * T * NDF);          // [2][T][96]
  const es = new Float64Array(NERB), us = new Float64Array(NDF);
  for (let b = 0; b < NERB; b++) es[b] = -60 + (-90 + 60) * b / (NERB - 1);
  for (let f = 0; f < NDF; f++) us[f] = 0.001 + (0.0001 - 0.001) * f / (NDF - 1);
  for (let t = 0; t < T; t++) {
    let k = 0;
    for (let b = 0; b < NERB; b++) {
      let p = 0;
      for (let j = 0; j < WIDTHS[b]; j++, k++) { const a = re[t * BINS + k], c = im[t * BINS + k]; p += a * a + c * c; }
      const db = 10 * Math.log10(p / WIDTHS[b] + 1e-10);
      es[b] = db * (1 - ALPHA) + es[b] * ALPHA;
      erb[t * NERB + b] = (db - es[b]) / 40;
    }
    for (let f = 0; f < NDF; f++) {
      const a = re[t * BINS + f], c = im[t * BINS + f];
      us[f] = Math.hypot(a, c) * (1 - ALPHA) + us[f] * ALPHA;
      const s = Math.sqrt(us[f]);
      spec[t * NDF + f] = a / s;
      spec[T * NDF + t * NDF + f] = c / s;
    }
  }
  return { erb, spec };
}

// ---- the network, a piece at a time ------------------------------------------------------------
let sessions = null;
async function load() {
  if (sessions) return sessions;
  const opt = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const url = n => new URL('./deepfilter/' + n + '.onnx', import.meta.url).href;
  const [enc, erbDec, dfDec] = await Promise.all(['enc', 'erb_dec', 'df_dec'].map(n => ort.InferenceSession.create(url(n), opt)));
  sessions = { enc, erbDec, dfDec };
  return sessions;
}

/** Runs frames [a, b) (features already shifted for the look-ahead); returns gains and filter coefficients. */
async function runPiece(s, feat, T, a, b) {
  const n = b - a;
  const fe = new Float32Array(n * NERB), fs = new Float32Array(2 * n * NDF);
  for (let t = 0; t < n; t++) {
    // DeepFilterNet looks 2 frames ahead: features shifted 2 frames earlier, zeros at the very end
    const src = a + t + CONV_LA;
    if (src >= T) continue;
    fe.set(feat.erb.subarray(src * NERB, (src + 1) * NERB), t * NERB);
    fs.set(feat.spec.subarray(src * NDF, (src + 1) * NDF), t * NDF);
    fs.set(feat.spec.subarray(T * NDF + src * NDF, T * NDF + (src + 1) * NDF), n * NDF + t * NDF);
  }
  const e = await s.enc.run({
    feat_erb: new ort.Tensor('float32', fe, [1, 1, n, NERB]),
    feat_spec: new ort.Tensor('float32', fs, [1, 2, n, NDF]),
  });
  const m = await s.erbDec.run({ emb: e.emb, e3: e.e3, e2: e.e2, e1: e.e1, e0: e.e0 });
  const c = await s.dfDec.run({ emb: e.emb, c0: e.c0 });
  const gains = m.m.data, coefs = c.coefs.data;      // [n][32], [n][96][10]
  for (const t of Object.values(e)) t.dispose && t.dispose();
  return { gains, coefs };
}

self.onmessage = async ({ data }) => {
  try {
    const s = await load();
    const x0 = data.audio;
    const limit = data.limitDb > 0 ? Math.pow(10, -data.limitDb / 20) : 0;   // keep this much of the noise
    // padded at the end by one FFT, as the reference does, to make up for the STFT's delay
    const x = new Float32Array(x0.length + FFT);
    x.set(x0);
    const { T, re, im } = analysis(x);
    const feat = features(T, re, im);
    const outRe = new Float32Array(T * BINS), outIm = new Float32Array(T * BINS);
    const chunk = data.chunk || CHUNK;
    for (let a = 0; a < T; a += chunk) {
      const b = Math.min(T, a + chunk);
      const ra = Math.max(0, a - CONTEXT), rb = Math.min(T, b + CONTEXT);
      const { gains, coefs } = await runPiece(s, feat, T, ra, rb);
      for (let t = a; t < b; t++) {
        const lt = t - ra;
        // the ERB gains, every bin of a band the same
        let k = 0;
        for (let band = 0; band < NERB; band++) {
          const g = gains[lt * NERB + band];
          for (let j = 0; j < WIDTHS[band]; j++, k++) {
            outRe[t * BINS + k] = re[t * BINS + k] * g;
            outIm[t * BINS + k] = im[t * BINS + k] * g;
          }
        }
        // the deep filter on the lowest 96 bins: 5 frames (2 back, this one, 2 ahead), complex weights
        for (let f = 0; f < NDF; f++) {
          let accR = 0, accI = 0;
          for (let o = 0; o < ORDER; o++) {
            const st = t - (ORDER - 1 - DF_LA) + o;
            if (st < 0 || st >= T) continue;
            const cr = coefs[(lt * NDF + f) * ORDER * 2 + o * 2], ci = coefs[(lt * NDF + f) * ORDER * 2 + o * 2 + 1];
            const sr = re[st * BINS + f], si = im[st * BINS + f];
            accR += sr * cr - si * ci;
            accI += sr * ci + si * cr;
          }
          outRe[t * BINS + f] = accR;
          outIm[t * BINS + f] = accI;
        }
        if (limit > 0) {
          for (let k2 = 0; k2 < BINS; k2++) {
            const i = t * BINS + k2;
            outRe[i] = re[i] * limit + outRe[i] * (1 - limit);
            outIm[i] = im[i] * limit + outIm[i] * (1 - limit);
          }
        }
      }
      self.postMessage({ type: 'progress', fraction: b / T });
    }
    const y = synthesis(T, outRe, outIm);
    const d = FFT - HOP;
    const out = y.slice(d, d + x0.length);
    self.postMessage({ type: 'done', audio: out }, [out.buffer]);
  } catch (e) {
    self.postMessage({ type: 'error', message: 'Cleaning the recording failed: ' + (e && e.message ? e.message : e) });
  }
};
