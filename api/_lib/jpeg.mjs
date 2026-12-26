// Strict, dependency-free JPEG decoder used to validate guestbook uploads.
//
// It decodes the whole image (Huffman decoding, dequantisation, inverse DCT,
// upsampling and colour conversion), so a file only passes if every block in
// it decodes cleanly. Supported: 8-bit baseline, extended-sequential and
// progressive Huffman JPEGs with 1 or 3 components. Anything else is rejected,
// including arithmetic coding, 12-bit samples, CMYK, unknown markers and any
// byte after the end-of-image marker.

export class JpegError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JpegError';
  }
}

const MAX_PIXELS = 1 << 22;
const MAX_SCANS = 64;

// Natural (row-major) position of each coefficient, in zigzag order.
const ZIGZAG = Uint8Array.from([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
]);

// C(u) * cos((2x + 1) * u * PI / 16) / 2, indexed [x * 8 + u].
const COS = new Float64Array(64);
for (let x = 0; x < 8; x++) {
  for (let u = 0; u < 8; u++) COS[x * 8 + u] = (u ? 1 : Math.SQRT1_2) * Math.cos((2 * x + 1) * u * Math.PI / 16) / 2;
}

const fail = message => { throw new JpegError(message); };

// Canonical Huffman decoding tables (ITU T.81, F.2.2.3).
const huffmanTable = (counts, symbols) => {
  const maxcode = new Int32Array(17).fill(-1), mincode = new Int32Array(17), valptr = new Int32Array(17);
  let code = 0, k = 0;
  for (let l = 1; l <= 16; l++) {
    const n = counts[l - 1];
    if (n) {
      valptr[l] = k;
      mincode[l] = code;
      code += n;
      k += n;
      maxcode[l] = code - 1;
    }
    if (code >= 1 << l) fail('bad Huffman table');
    code <<= 1;
  }
  return { maxcode, mincode, valptr, symbols };
};

/**
 * Decodes a JPEG. Throws JpegError if the data is not a complete, supported JPEG.
 * @param {Uint8Array} input
 * @param {{ width?: number, height?: number }} [expect] exact dimensions to require
 * @returns {{ width: number, height: number, components: number, progressive: boolean, data: Uint8ClampedArray }} RGB pixels
 */
export const decodeJpeg = (input, expect = {}) => {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) fail('not a JPEG');

  const u16 = p => (data[p] << 8) | data[p + 1];
  const qt = [], dcTables = [], acTables = [];
  let frame = null, restart = 0, adobe = -1, scans = 0, pos = 2;
  let bitBuf = 0, bitCnt = 0, eobrun = 0, ss = 0, se = 63, ah = 0, al = 0;

  /* ---- entropy decoding ---- */
  const readBit = () => {
    if (!bitCnt) {
      if (pos >= data.length) fail('unexpected end of data');
      bitBuf = data[pos++];
      if (bitBuf === 0xff) {
        if (data[pos] !== 0) fail('unexpected marker inside scan');
        pos++;
      }
      bitCnt = 8;
    }
    return (bitBuf >> --bitCnt) & 1;
  };
  const receive = n => {
    let v = 0;
    while (n--) v = (v << 1) | readBit();
    return v;
  };
  const receiveExtend = n => {
    if (!n) return 0;
    const v = receive(n);
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  };
  const decodeHuffman = t => {
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      code = (code << 1) | readBit();
      if (code <= t.maxcode[l]) return t.symbols[t.valptr[l] + code - t.mincode[l]];
    }
    return fail('bad Huffman code');
  };
  // 8-bit samples bound DC coefficients to about +-1024 and AC to +-1023 (T.81, F.1.2).
  const dcValue = (c, diff, shift) => {
    c.pred += diff;
    const v = c.pred * (1 << shift);
    if (v > 2047 || v < -2048) fail('DC out of range');
    return v;
  };
  const acValue = (s, shift) => {
    const v = receiveExtend(s) * (1 << shift);
    if (v > 1023 || v < -1023) fail('AC out of range');
    return v;
  };

  const decodeBaseline = (c, off) => {
    const t = decodeHuffman(c.dc);
    if (t > 11) fail('bad DC code');
    c.coefs[off] = dcValue(c, receiveExtend(t), 0);
    for (let k = 1; k < 64;) {
      const rs = decodeHuffman(c.ac), s = rs & 15, r = rs >> 4;
      if (!s) {
        if (r < 15) break;
        k += 16;
        if (k > 64) fail('bad AC run');
        continue;
      }
      if (s > 10) fail('bad AC code');
      k += r;
      if (k > 63) fail('bad AC run');
      c.coefs[off + ZIGZAG[k++]] = acValue(s, 0);
    }
  };
  const decodeDcFirst = (c, off) => {
    const t = decodeHuffman(c.dc);
    if (t > 11) fail('bad DC code');
    c.coefs[off] = dcValue(c, receiveExtend(t), al);
  };
  const decodeDcRefine = (c, off) => {
    if (readBit()) c.coefs[off] |= 1 << al;
  };
  const decodeAcFirst = (c, off) => {
    if (eobrun) { eobrun--; return; }
    for (let k = ss; k <= se;) {
      const rs = decodeHuffman(c.ac), s = rs & 15, r = rs >> 4;
      if (!s) {
        if (r < 15) {
          eobrun = (1 << r) - 1;
          if (r) eobrun += receive(r);
          break;
        }
        k += 16;
        if (k > se + 1) fail('bad AC run');
        continue;
      }
      if (s > 10) fail('bad AC code');
      k += r;
      if (k > se) fail('bad AC run');
      c.coefs[off + ZIGZAG[k++]] = acValue(s, al);
    }
  };
  // Successive-approximation refinement of AC coefficients (mirrors libjpeg's decode_mcu_AC_refine).
  const decodeAcRefine = (c, off) => {
    const p1 = 1 << al, m1 = -1 << al, co = c.coefs;
    const refine = z => {
      if (readBit() && (co[z] & p1) === 0) co[z] += co[z] >= 0 ? p1 : m1;
    };
    let k = ss;
    if (!eobrun) {
      for (; k <= se; k++) {
        const rs = decodeHuffman(c.ac);
        let r = rs >> 4, s = rs & 15;
        if (s) {
          if (s !== 1) fail('bad refinement code');
          s = readBit() ? p1 : m1;
        } else if (r !== 15) {
          eobrun = 1 << r;
          if (r) eobrun += receive(r);
          break;
        }
        while (k <= se) {
          const z = off + ZIGZAG[k];
          if (co[z]) refine(z);
          else if (--r < 0) break;
          k++;
        }
        if (s) {
          if (k > se) fail('bad refinement run');
          co[off + ZIGZAG[k]] = s;
        }
      }
    }
    if (eobrun) {
      for (; k <= se; k++) {
        const z = off + ZIGZAG[k];
        if (co[z]) refine(z);
      }
      eobrun--;
    }
  };

  const decodeScan = (comps, decodeBlock) => {
    const single = comps.length === 1;
    const total = single ? comps[0].bpl * comps[0].bpc : frame.mcusX * frame.mcusY;
    let expected = 0;
    eobrun = 0;
    bitCnt = 0;
    for (const c of comps) c.pred = 0;
    for (let m = 0; m < total; m++) {
      if (restart && m && m % restart === 0) {
        bitCnt = 0;
        if (data[pos] !== 0xff || data[pos + 1] !== 0xd0 + expected) fail('missing restart marker');
        pos += 2;
        expected = (expected + 1) & 7;
        eobrun = 0;
        for (const c of comps) c.pred = 0;
      }
      if (single) {
        const c = comps[0], row = Math.floor(m / c.bpl), col = m % c.bpl;
        decodeBlock(c, (row * c.bplMcu + col) * 64);
      } else {
        const my = Math.floor(m / frame.mcusX), mx = m % frame.mcusX;
        for (const c of comps) {
          for (let v = 0; v < c.v; v++) {
            for (let h = 0; h < c.h; h++) decodeBlock(c, ((my * c.v + v) * c.bplMcu + mx * c.h + h) * 64);
          }
        }
      }
    }
    bitCnt = 0;
  };

  /* ---- marker segments ---- */
  const parseDqt = (s, e) => {
    for (let p = s; p < e;) {
      const pq = data[p] >> 4, tq = data[p] & 15, size = pq ? 128 : 64;
      p++;
      if (pq > 1 || tq > 3 || p + size > e) fail('bad quantization table');
      const t = new Uint16Array(64);
      for (let i = 0; i < 64; i++) {
        const v = pq ? u16(p + i * 2) : data[p + i];
        if (!v) fail('bad quantization table');
        t[ZIGZAG[i]] = v;
      }
      qt[tq] = t;
      p += size;
    }
  };
  const parseDht = (s, e) => {
    for (let p = s; p < e;) {
      if (p + 17 > e) fail('bad Huffman table');
      const tc = data[p] >> 4, th = data[p] & 15, counts = data.subarray(p + 1, p + 17);
      let total = 0;
      for (let i = 0; i < 16; i++) total += counts[i];
      if (tc > 1 || th > 3 || total > 256 || p + 17 + total > e) fail('bad Huffman table');
      (tc ? acTables : dcTables)[th] = huffmanTable(counts, data.slice(p + 17, p + 17 + total));
      p += 17 + total;
    }
  };
  const parseSof = (marker, s, e) => {
    if (frame) fail('more than one frame');
    if (e - s < 6) fail('bad frame header');
    const precision = data[s], h = u16(s + 1), w = u16(s + 3), n = data[s + 5];
    if (precision !== 8) fail('unsupported sample precision');
    if (!w || !h) fail('bad dimensions');
    if ((expect.width && w !== expect.width) || (expect.height && h !== expect.height)) fail('unexpected dimensions');
    if (w * h > MAX_PIXELS) fail('image too large');
    if (n !== 1 && n !== 3) fail('unsupported component count');
    if (e - s !== 6 + n * 3) fail('bad frame header');
    const comps = [];
    for (let i = 0; i < n; i++) {
      const p = s + 6 + i * 3, id = data[p], ch = data[p + 1] >> 4, cv = data[p + 1] & 15, tq = data[p + 2];
      if (ch < 1 || ch > 4 || cv < 1 || cv > 4 || tq > 3 || comps.some(c => c.id === id)) fail('bad component');
      comps.push({ id, h: ch, v: cv, tq, pred: 0, seen: false });
    }
    const hmax = Math.max(...comps.map(c => c.h)), vmax = Math.max(...comps.map(c => c.v));
    const mcusX = Math.ceil(w / (8 * hmax)), mcusY = Math.ceil(h / (8 * vmax));
    for (const c of comps) {
      if (hmax % c.h || vmax % c.v) fail('unsupported sampling factors');
      c.bpl = Math.ceil(Math.ceil(w * c.h / hmax) / 8);
      c.bpc = Math.ceil(Math.ceil(h * c.v / vmax) / 8);
      c.bplMcu = mcusX * c.h;
      c.bpcMcu = mcusY * c.v;
      c.coefs = new Int16Array(c.bplMcu * c.bpcMcu * 64);
    }
    frame = { progressive: marker === 0xc2, w, h, comps, hmax, vmax, mcusX, mcusY };
  };
  const parseSos = (s, e) => {
    if (!frame) fail('scan before frame header');
    if (++scans > MAX_SCANS) fail('too many scans');
    const n = data[s];
    if (n < 1 || n > 4 || e - s !== 4 + n * 2) fail('bad scan header');
    const comps = [];
    for (let i = 0; i < n; i++) {
      const id = data[s + 1 + i * 2], t = data[s + 2 + i * 2], c = frame.comps.find(x => x.id === id);
      if (!c || comps.includes(c)) fail('bad scan component');
      c.dc = dcTables[t >> 4];
      c.ac = acTables[t & 15];
      comps.push(c);
    }
    const p = s + 1 + n * 2;
    ss = data[p];
    se = data[p + 1];
    ah = data[p + 2] >> 4;
    al = data[p + 2] & 15;
    let decodeBlock, needDc = false, needAc = false;
    if (!frame.progressive) {
      if (ss !== 0 || se !== 63 || ah || al) fail('bad sequential scan');
      decodeBlock = decodeBaseline;
      needDc = needAc = true;
    } else if (ss === 0) {
      if (se !== 0 || al > 13 || (ah && ah !== al + 1)) fail('bad DC scan');
      decodeBlock = ah ? decodeDcRefine : decodeDcFirst;
      needDc = !ah;
    } else {
      if (n !== 1 || se < ss || se > 63 || al > 13 || (ah && ah !== al + 1)) fail('bad AC scan');
      decodeBlock = ah ? decodeAcRefine : decodeAcFirst;
      needAc = true;
    }
    if (n > 1 && comps.reduce((sum, c) => sum + c.h * c.v, 0) > 10) fail('bad MCU size');
    for (const c of comps) {
      if ((needDc && !c.dc) || (needAc && !c.ac)) fail('missing Huffman table');
      if (ss === 0) c.seen = true;
    }
    pos = e;
    decodeScan(comps, decodeBlock);
  };

  /* ---- marker loop ---- */
  let ended = false;
  while (pos < data.length) {
    if (data[pos] !== 0xff) fail('expected a marker');
    while (data[pos] === 0xff) pos++;
    if (pos >= data.length) fail('truncated');
    const marker = data[pos++];
    if (marker === 0xd9) { ended = true; break; }
    if (pos + 2 > data.length) fail('truncated');
    const len = u16(pos), s = pos + 2, e = pos + len;
    if (len < 2 || e > data.length) fail('bad segment length');
    pos = e;
    if (marker === 0xdb) parseDqt(s, e);
    else if (marker === 0xc4) parseDht(s, e);
    else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) parseSof(marker, s, e);
    else if (marker === 0xda) parseSos(s, e);
    else if (marker === 0xdd) {
      if (len !== 4) fail('bad restart interval');
      restart = u16(s);
    } else if (marker === 0xee) {
      if (e - s >= 12 && String.fromCharCode(...data.subarray(s, s + 5)) === 'Adobe') adobe = data[s + 11];
    } else if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) fail(`unsupported marker 0x${marker.toString(16)}`);
  }
  if (!ended) fail('missing end-of-image marker');
  if (pos !== data.length) fail('data after end-of-image marker');
  if (!frame) fail('no frame header');
  for (const c of frame.comps) {
    if (!c.seen) fail('incomplete image');
    if (!qt[c.tq]) fail('missing quantization table');
  }

  /* ---- reconstruction ---- */
  const { w, h, comps, hmax, vmax } = frame;
  const tmp = new Float64Array(64);
  const planes = comps.map(c => {
    const pw = c.bplMcu * 8, plane = new Uint8ClampedArray(pw * c.bpcMcu * 8), q = qt[c.tq], co = c.coefs;
    for (let by = 0; by < c.bpcMcu; by++) {
      for (let bx = 0; bx < c.bplMcu; bx++) {
        const off = (by * c.bplMcu + bx) * 64;
        for (let v = 0; v < 8; v++) {
          for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let u = 0; u < 8; u++) {
              const f = co[off + v * 8 + u];
              if (f) sum += COS[x * 8 + u] * f * q[v * 8 + u];
            }
            tmp[v * 8 + x] = sum;
          }
        }
        for (let x = 0; x < 8; x++) {
          for (let y = 0; y < 8; y++) {
            let sum = 0;
            for (let v = 0; v < 8; v++) sum += COS[y * 8 + v] * tmp[v * 8 + x];
            plane[(by * 8 + y) * pw + bx * 8 + x] = sum + 128;
          }
        }
      }
    }
    return { plane, pw, fx: c.h / hmax, fy: c.v / vmax };
  });

  const rgb = new Uint8ClampedArray(w * h * 3);
  const ycc = comps.length === 3 && adobe !== 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      const at = p => p.plane[Math.floor(y * p.fy) * p.pw + Math.floor(x * p.fx)];
      if (comps.length === 1) {
        rgb[o] = rgb[o + 1] = rgb[o + 2] = at(planes[0]);
      } else if (ycc) {
        const Y = at(planes[0]), cb = at(planes[1]) - 128, cr = at(planes[2]) - 128;
        rgb[o] = Y + 1.402 * cr;
        rgb[o + 1] = Y - 0.344136 * cb - 0.714136 * cr;
        rgb[o + 2] = Y + 1.772 * cb;
      } else {
        rgb[o] = at(planes[0]);
        rgb[o + 1] = at(planes[1]);
        rgb[o + 2] = at(planes[2]);
      }
    }
  }
  return { width: w, height: h, components: comps.length, progressive: frame.progressive, data: rgb };
};
