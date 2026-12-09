// LZX decompression, as Microsoft Reader (.lit) books are compressed. A port of libmspack's lzxd.c
// (Stuart Caie, LGPL 2.1, as used by calibre) to JavaScript. One call decodes one run from a fresh
// state, as LIT books are read: a run is up to one window of output, starting at a reset point.

const MIN_MATCH = 2, NUM_CHARS = 256;
const BLOCK_VERBATIM = 1, BLOCK_ALIGNED = 2, BLOCK_UNCOMPRESSED = 3;
const NUM_PRIMARY_LENGTHS = 7, NUM_SECONDARY_LENGTHS = 249;
const PRETREE_MAX = 20, PRETREE_BITS = 6;
const MAINTREE_MAX = NUM_CHARS + 50 * 8, MAINTREE_BITS = 12;
const LENGTH_MAX = NUM_SECONDARY_LENGTHS + 1, LENGTH_BITS = 12;
const ALIGNED_MAX = 8, ALIGNED_BITS = 7;
const SAFETY = 64;
const FRAME = 32768;

const extraBits = new Uint8Array(51);
const positionBase = new Uint32Array(51);
for (let i = 0, j = 0; i < 50; i += 2) {
  extraBits[i] = j; extraBits[i + 1] = j;
  if (i !== 0 && j < 17) j++;
}
extraBits[50] = 17;
for (let i = 0, j = 0; i < 51; i++) { positionBase[i] = j; j += 1 << extraBits[i]; }

class LzxError extends Error {}
const fail = what => { throw new LzxError('LZX: ' + what); };

/** Builds a fast Huffman decode table (as lzxd.c's make_decode_table). */
function makeTable(nsyms, nbits, length, table) {
  let pos = 0;
  let tableMask = 1 << nbits;
  let bitMask = tableMask >>> 1;
  let next = bitMask;
  for (let bit = 1; bit <= nbits; bit++) {
    for (let sym = 0; sym < nsyms; sym++) {
      if (length[sym] !== bit) continue;
      let leaf = pos;
      if ((pos += bitMask) > tableMask) return false;
      for (let fill = bitMask; fill-- > 0;) table[leaf++] = sym;
    }
    bitMask >>>= 1;
  }
  if (pos === tableMask) return true;
  for (let sym = pos; sym < tableMask; sym++) table[sym] = 0xffff;
  pos *= 65536;                 // the C code shifts by 16 in 32 bits; numbers keep it exact here
  tableMask *= 65536;
  bitMask = 1 << 15;
  for (let bit = nbits + 1; bit <= 16; bit++) {
    for (let sym = 0; sym < nsyms; sym++) {
      if (length[sym] !== bit) continue;
      let leaf = Math.floor(pos / 65536);
      for (let fill = 0; fill < bit - nbits; fill++) {
        if (table[leaf] === 0xffff) {
          table[next << 1] = 0xffff;
          table[(next << 1) + 1] = 0xffff;
          table[leaf] = next++;
        }
        leaf = table[leaf] << 1;
        if (Math.floor(pos / 2 ** (15 - fill)) & 1) leaf++;
      }
      table[leaf] = sym;
      if ((pos += bitMask) > tableMask) return false;
    }
    bitMask >>>= 1;
  }
  if (pos === tableMask) return true;
  for (let sym = 0; sym < nsyms; sym++) if (length[sym]) return false;
  return true;
}

/**
 * Decompresses `input` (a Uint8Array) into `outLen` bytes, with a window of 2^`windowBits`.
 */
export function lzxDecompress(input, windowBits, outLen) {
  if (windowBits < 15 || windowBits > 21) fail('bad window size');
  const windowSize = 1 << windowBits;
  const window = new Uint8Array(windowSize);
  const posnSlots = windowBits === 21 ? 50 : windowBits === 20 ? 42 : windowBits << 1;

  const preLen = new Uint8Array(PRETREE_MAX + SAFETY), preTable = new Uint16Array((1 << PRETREE_BITS) + PRETREE_MAX * 2);
  const mainLen = new Uint8Array(MAINTREE_MAX + SAFETY), mainTable = new Uint16Array((1 << MAINTREE_BITS) + MAINTREE_MAX * 2);
  const lenLen = new Uint8Array(LENGTH_MAX + SAFETY), lenTable = new Uint16Array((1 << LENGTH_BITS) + LENGTH_MAX * 2);
  const alLen = new Uint8Array(ALIGNED_MAX + SAFETY), alTable = new Uint16Array((1 << ALIGNED_BITS) + ALIGNED_MAX * 2);

  // the bit reader: 16-bit little-endian words, most significant bit first, in a 32-bit buffer
  let ip = 0, inputEnd = false;
  let buf = 0, left = 0;
  const word = () => {
    if (ip + 1 >= input.length + (inputEnd ? 0 : 0)) {
      if (ip < input.length) { const w = input[ip]; ip = input.length; return w; }   // an odd last byte
      if (inputEnd) fail('out of input');
      inputEnd = true;           // once past the end, two zero bytes (as lzxd_read_input does)
      return 0;
    }
    const w = input[ip] | (input[ip + 1] << 8);
    ip += 2;
    return w;
  };
  const ensure = n => {
    while (left < n) {
      buf = (buf | (word() << (16 - left))) >>> 0;
      left += 16;
    }
  };
  const peek = n => buf >>> (32 - n);
  const remove = n => { buf = n >= 32 ? 0 : (buf << n) >>> 0; left -= n; };
  const bits = n => { if (n === 0) return 0; ensure(n); const v = peek(n); remove(n); return v; };
  const huff = (table, lens, max, tbits) => {
    ensure(16);
    let sym = table[peek(tbits)];
    if (sym >= max) {
      let i = 2 ** (32 - tbits);
      do {
        i /= 2;
        if (i < 1) fail('out of bits in huffman decode');
        sym = (sym << 1) | ((Math.floor(buf / i) & 1) ? 1 : 0);
        sym = table[sym];
      } while (sym >= max);
    }
    remove(lens[sym]);
    return sym;
  };
  const build = (max, tbits, lens, table) => { if (!makeTable(max, tbits, lens, table)) fail('bad huffman table'); };
  const readLens = (lens, first, last) => {
    for (let x = 0; x < 20; x++) preLen[x] = bits(4);
    build(PRETREE_MAX, PRETREE_BITS, preLen, preTable);
    for (let x = first; x < last;) {
      let z = huff(preTable, preLen, PRETREE_MAX, PRETREE_BITS);
      if (z === 17) { let y = bits(4) + 4; while (y--) lens[x++] = 0; }
      else if (z === 18) { let y = bits(5) + 20; while (y--) lens[x++] = 0; }
      else if (z === 19) {
        let y = bits(1) + 4;
        z = huff(preTable, preLen, PRETREE_MAX, PRETREE_BITS);
        z = lens[x] - z; if (z < 0) z += 17;
        while (y--) lens[x++] = z;
      } else {
        z = lens[x] - z; if (z < 0) z += 17;
        lens[x++] = z;
      }
    }
  };

  let R0 = 1, R1 = 1, R2 = 1;
  let headerRead = false, blockRemaining = 0, blockLength = 0, blockType = 0;
  let intelFileSize = 0, intelCurPos = 0, intelStarted = false;
  let windowPosn = 0, framePosn = 0, frame = 0, offset = 0;
  const out = new Uint8Array(outLen);
  const endFrame = Math.floor(outLen / FRAME) + 1;

  const copyMatch = (matchOffset, matchLength) => {
    if (windowPosn + matchLength > windowSize) fail('match ran over the window');
    let dest = windowPosn, i = matchLength;
    if (matchOffset > windowPosn) {
      let j = matchOffset - windowPosn;
      if (j > windowSize) fail('match offset beyond the window');
      let src = windowSize - j;
      if (j < i) { i -= j; while (j-- > 0) window[dest++] = window[src++]; src = 0; }
      while (i-- > 0) window[dest++] = window[src++];
    } else {
      let src = dest - matchOffset;
      while (i-- > 0) window[dest++] = window[src++];
    }
    windowPosn += matchLength;
  };

  while (frame < endFrame && offset < outLen) {
    if (!headerRead) {
      let i = bits(1), j = 0;
      if (i) { i = bits(16); j = bits(16); }
      intelFileSize = (i << 16) | j;
      headerRead = true;
    }
    let frameSize = FRAME;
    if (outLen - offset < frameSize) frameSize = outLen - offset;
    let todo = framePosn + frameSize - windowPosn;
    while (todo > 0) {
      if (blockRemaining === 0) {
        if (blockType === BLOCK_UNCOMPRESSED && (blockLength & 1)) {
          if (ip >= input.length) word(); else ip++;       // the padding byte after an odd block
        }
        blockType = bits(3);
        const hi = bits(16), lo = bits(8);
        blockRemaining = blockLength = hi * 256 + lo;
        if (blockType === BLOCK_ALIGNED || blockType === BLOCK_VERBATIM) {
          if (blockType === BLOCK_ALIGNED) {
            for (let i = 0; i < 8; i++) alLen[i] = bits(3);
            build(ALIGNED_MAX, ALIGNED_BITS, alLen, alTable);
          }
          readLens(mainLen, 0, 256);
          readLens(mainLen, 256, NUM_CHARS + (posnSlots << 3));
          build(MAINTREE_MAX, MAINTREE_BITS, mainLen, mainTable);
          if (mainLen[0xe8] !== 0) intelStarted = true;
          readLens(lenLen, 0, NUM_SECONDARY_LENGTHS);
          build(LENGTH_MAX, LENGTH_BITS, lenLen, lenTable);
        } else if (blockType === BLOCK_UNCOMPRESSED) {
          intelStarted = true;
          ensure(16);
          if (left > 16) ip -= 2;
          left = 0; buf = 0;
          const r = new Uint8Array(12);
          for (let i = 0; i < 12; i++) r[i] = ip < input.length ? input[ip++] : fail('out of input');
          R0 = (r[0] | (r[1] << 8) | (r[2] << 16) | (r[3] << 24)) >>> 0;
          R1 = (r[4] | (r[5] << 8) | (r[6] << 16) | (r[7] << 24)) >>> 0;
          R2 = (r[8] | (r[9] << 8) | (r[10] << 16) | (r[11] << 24)) >>> 0;
        } else {
          fail('bad block type');
        }
      }
      let run = blockRemaining;
      if (run > todo) run = todo;
      todo -= run;
      blockRemaining -= run;

      if (blockType === BLOCK_VERBATIM || blockType === BLOCK_ALIGNED) {
        const aligned = blockType === BLOCK_ALIGNED;
        while (run > 0) {
          let main = huff(mainTable, mainLen, MAINTREE_MAX, MAINTREE_BITS);
          if (main < NUM_CHARS) { window[windowPosn++] = main; run--; continue; }
          main -= NUM_CHARS;
          let matchLength = main & NUM_PRIMARY_LENGTHS;
          if (matchLength === NUM_PRIMARY_LENGTHS) matchLength += huff(lenTable, lenLen, LENGTH_MAX, LENGTH_BITS);
          matchLength += MIN_MATCH;
          let matchOffset = main >>> 3;
          if (matchOffset === 0) matchOffset = R0;
          else if (matchOffset === 1) { matchOffset = R1; R1 = R0; R0 = matchOffset; }
          else if (matchOffset === 2) { matchOffset = R2; R2 = R0; R0 = matchOffset; }
          else if (matchOffset === 3 && !aligned) { matchOffset = 1; R2 = R1; R1 = R0; R0 = matchOffset; }
          else {
            let extra = extraBits[matchOffset];
            if (!aligned) {
              matchOffset = positionBase[matchOffset] - 2 + bits(extra);
            } else {
              matchOffset = positionBase[matchOffset] - 2;
              if (extra > 3) {
                matchOffset += bits(extra - 3) * 8;
                matchOffset += huff(alTable, alLen, ALIGNED_MAX, ALIGNED_BITS);
              } else if (extra === 3) {
                matchOffset += huff(alTable, alLen, ALIGNED_MAX, ALIGNED_BITS);
              } else if (extra > 0) {
                matchOffset += bits(extra);
              } else {
                matchOffset = 1;
              }
            }
            R2 = R1; R1 = R0; R0 = matchOffset;
          }
          copyMatch(matchOffset, matchLength);
          run -= matchLength;
        }
      } else if (blockType === BLOCK_UNCOMPRESSED) {
        if (ip + run > input.length) fail('out of input');
        window.set(input.subarray(ip, ip + run), windowPosn);
        ip += run;
        windowPosn += run;
        run = 0;
      }
      if (run < 0) {
        if (-run > blockRemaining) fail('overran the block');
        blockRemaining -= -run;
      }
    }

    // to the next 16-bit boundary
    if (left > 0) ensure(16);
    if (left & 15) remove(left & 15);

    // Intel E8 call translation (executables; rarely set in books)
    let piece = window.subarray(framePosn, framePosn + frameSize);
    if (intelStarted && intelFileSize && frame <= 32768 && frameSize > 10) {
      piece = piece.slice();
      let curpos = intelCurPos;
      for (let d = 0; d < frameSize - 10;) {
        if (piece[d++] !== 0xe8) { curpos++; continue; }
        const abs = piece[d] | (piece[d + 1] << 8) | (piece[d + 2] << 16) | (piece[d + 3] << 24);
        if (abs >= -curpos && abs < intelFileSize) {
          const rel = abs >= 0 ? abs - curpos : abs + intelFileSize;
          piece[d] = rel & 255; piece[d + 1] = (rel >> 8) & 255; piece[d + 2] = (rel >> 16) & 255; piece[d + 3] = (rel >> 24) & 255;
        }
        d += 4;
        curpos += 5;
      }
      intelCurPos += frameSize;
    } else if (intelFileSize) {
      intelCurPos += frameSize;
    }
    const n = Math.min(outLen - offset, frameSize);
    out.set(piece.subarray(0, n), offset);
    offset += n;
    framePosn += frameSize;
    frame++;
    if (windowPosn === windowSize) windowPosn = 0;
    if (framePosn === windowSize) framePosn = 0;
  }
  if (offset < outLen) fail('bytes left to output');
  return out;
}
