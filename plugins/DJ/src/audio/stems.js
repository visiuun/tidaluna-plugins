// Takes the voice out of a piece of music (and, with another network, takes it apart into drums, bass, voice and the rest). Self-contained (no imports), so the same text runs in the
// hidden page that does this for the DJ's mashups and in a test outside it.
//
// The work is done by a small neural network of the kind UVR5 uses (an "MDX-Net", 30 MB). It doesn't
// see sound, it sees a picture of it: for each stereo channel, how strong and at what phase every
// frequency is, 256 moments at a time (six seconds). What it returns is the same picture with only the
// voice left in it. Everything else here is making those pictures out of sound and sound out of them
// again, exactly the way the network was trained to expect.
//
// The network that takes a song apart for the full screen's sliders (an "SCNet", 43 MB) works on pictures of
// the same kind with other measurements, and answers with four of them: `Stems` is the voice's side of this,
// `Stems.make(...)` gives another's (see PARTS).
const makeStems = (N_FFT, FRAMES, opts) => {
  "use strict";
  opts = opts || {};
  // The network's own measurements (fixed when it was trained). The voice's:
  //   N_FFT 6144: samples that go into one column of the picture (0.14 s)
  //   FRAMES 256: columns it takes at a time
  const HOP = 1024; // samples from one column to the next
  const BINS = opts.bins || 2048; // rows the network looks at: the lowest 2048 frequencies (the voice's: everything below 14.7 kHz)
  const CHUNK = HOP * (FRAMES - 1); // samples in one picture
  const PAD = N_FFT / 2; // (each picture's sound is folded back over this much at either end: half a column)
  const TRIM = opts.trim || PAD; // of each picture's sound, this much at either end is thrown away (it is unreliable there)
  const GEN = CHUNK - 2 * TRIM; // ...and this much is kept
  const SHAPE = [1, 4, BINS, FRAMES];
  const OUTS = opts.outs || 1; // how many sounds the network answers with (each a picture like the one it was given)

  // ------------------ FOURIER TRANSFORM ------------------
  // 6144 is 3 x 2048: three ordinary power-of-two transforms of every third sample, put together.
  // (The others' sizes are powers of two themselves: one transform, see forward and inverse.)
  const THIRDS = N_FFT % 3 === 0;
  const M = THIRDS ? N_FFT / 3 : N_FFT;
  const LOG = Math.log2(M);
  const rev = new Uint16Array(M);
  for (let i = 0; i < M; i++) {
    let r = 0;
    for (let b = 0; b < LOG; b++) r |= ((i >> b) & 1) << (LOG - 1 - b);
    rev[i] = r;
  }
  const cosM = new Float64Array(M / 2);
  const sinM = new Float64Array(M / 2);
  for (let i = 0; i < M / 2; i++) {
    cosM[i] = Math.cos((2 * Math.PI * i) / M);
    sinM[i] = Math.sin((2 * Math.PI * i) / M);
  }
  /** In-place transform of M complex points; sign -1 forward, +1 inverse (not divided by M) */
  const fftM = (re, im, sign) => {
    for (let i = 0; i < M; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    for (let size = 2; size <= M; size <<= 1) {
      const half = size >> 1;
      const step = M / size;
      for (let start = 0; start < M; start += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const wr = cosM[t];
          const wi = sign * sinM[t];
          const a = start + k;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
  };
  const cosN = new Float64Array(N_FFT);
  const sinN = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) {
    cosN[i] = Math.cos((2 * Math.PI * i) / N_FFT);
    sinN[i] = Math.sin((2 * Math.PI * i) / N_FFT);
  }
  // A periodic Hann window, as the network's training used (`flat`: none, and the picture scaled by the root of its columns' length)
  const win = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) win[i] = opts.flat ? 1 / Math.sqrt(N_FFT) : 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);

  const fr = [new Float64Array(M), new Float64Array(M), new Float64Array(M)];
  const fi = [new Float64Array(M), new Float64Array(M), new Float64Array(M)];
  /** The first BINS frequencies of one windowed frame (N_FFT real samples in `frame`) into outRe/outIm at `at`, every `stride` */
  const forward = (frame, outRe, outIm, at, stride) => {
    if (!THIRDS) {
      const a = fr[0];
      const b = fi[0];
      for (let m = 0; m < M; m++) {
        a[m] = frame[m];
        b[m] = 0;
      }
      fftM(a, b, -1);
      for (let k = 0; k < BINS; k++) {
        outRe[at + k * stride] = a[k];
        outIm[at + k * stride] = b[k];
      }
      return;
    }
    for (let r = 0; r < 3; r++) {
      const a = fr[r];
      const b = fi[r];
      for (let m = 0; m < M; m++) {
        a[m] = frame[3 * m + r];
        b[m] = 0;
      }
      fftM(a, b, -1);
    }
    for (let k = 0; k < BINS; k++) {
      // X[k] = F0[k] + w^k F1[k] + w^2k F2[k], with w = e^(-2 pi i / N)
      const c1 = cosN[k];
      const s1 = -sinN[k];
      const k2 = (2 * k) % N_FFT;
      const c2 = cosN[k2];
      const s2 = -sinN[k2];
      outRe[at + k * stride] = fr[0][k] + fr[1][k] * c1 - fi[1][k] * s1 + fr[2][k] * c2 - fi[2][k] * s2;
      outIm[at + k * stride] = fi[0][k] + fr[1][k] * s1 + fi[1][k] * c1 + fr[2][k] * s2 + fi[2][k] * c2;
    }
  };
  /** The real frame (N_FFT samples, into `frame`) whose first BINS frequencies are given; the rest are taken as zero */
  const inverse = (inRe, inIm, at, stride, frame) => {
    if (!THIRDS) {
      // (the spectrum of a real signal mirrors itself: X[N - k] is X[k] turned over; nothing from BINS up)
      const a = fr[0];
      const b = fi[0];
      a.fill(0);
      b.fill(0);
      for (let k = 0; k < BINS; k++) {
        const xr = inRe[at + k * stride];
        const xi = inIm[at + k * stride];
        a[k] += xr;
        // (the middle frequency is its own mirror image, and has no phase)
        if (2 * k !== M) b[k] += xi;
        if (k > 0 && 2 * k !== M) {
          a[M - k] += xr;
          b[M - k] -= xi;
        }
      }
      fftM(a, b, 1);
      for (let m = 0; m < M; m++) frame[m] = a[m] / N_FFT;
      return;
    }
    // The spectrum of a real signal mirrors itself: X[N - k] is X[k] turned over. With nothing from
    // BINS up, the only parts that exist are k < BINS and their mirror images at N - k.
    for (let r = 0; r < 3; r++) {
      const a = fr[r];
      const b = fi[r];
      for (let q = 0; q < M; q++) {
        // G_r[q] = sum over j of X[q + jM] e^(2 pi i (q + jM) r / N): j = 0 is X[q] itself, j = 2 the mirror of X[M - q]
        let re = 0;
        let im = 0;
        if (q < BINS) {
          const xr = inRe[at + q * stride];
          const xi = inIm[at + q * stride];
          const t = (q * r) % N_FFT;
          re += xr * cosN[t] - xi * sinN[t];
          im += xr * sinN[t] + xi * cosN[t];
        }
        const mirror = M - q; // X[q + 2M] = conj(X[N - q - 2M]) = conj(X[M - q])
        if (q > 0 && mirror < BINS) {
          const xr = inRe[at + mirror * stride];
          const xi = -inIm[at + mirror * stride];
          const t = ((q + 2 * M) * r) % N_FFT;
          re += xr * cosN[t] - xi * sinN[t];
          im += xr * sinN[t] + xi * cosN[t];
        }
        a[q] = re;
        b[q] = im;
      }
      fftM(a, b, 1);
      for (let m = 0; m < M; m++) frame[3 * m + r] = a[m] / N_FFT;
    }
  };

  // ------------------ SOUND TO PICTURE AND BACK ------------------
  const padded = new Float64Array(CHUNK + N_FFT);
  const frame = new Float64Array(N_FFT);
  const PLANE = BINS * FRAMES;
  /** One channel's chunk (CHUNK samples from `x` at `from`; past either end counts as silence) into planes `re` and `im` of the picture */
  const toPicture = (x, from, picture, re, im) => {
    // The chunk, with its own ends folded back over half a window either side
    for (let i = 0; i < CHUNK; i++) {
      const s = from + i;
      padded[PAD + i] = s >= 0 && s < x.length ? x[s] : 0;
    }
    for (let i = 0; i < PAD; i++) {
      padded[PAD - 1 - i] = padded[PAD + 1 + i];
      padded[PAD + CHUNK + i] = padded[PAD + CHUNK - 2 - i];
    }
    for (let t = 0; t < FRAMES; t++) {
      const o = t * HOP;
      for (let i = 0; i < N_FFT; i++) frame[i] = padded[o + i] * win[i];
      // (planes are rows of frequency, each FRAMES long)
      forward(frame, picture.subarray(re * PLANE), picture.subarray(im * PLANE), t, FRAMES);
    }
  };
  const acc = new Float64Array(CHUNK + N_FFT);
  const norm = new Float64Array(CHUNK + N_FFT);
  for (let t = 0; t < FRAMES; t++) for (let i = 0; i < N_FFT; i++) norm[t * HOP + i] += win[i] * win[i];
  /** The kept middle of one channel's chunk (GEN samples) out of planes `re` and `im`, into `out` at `to` (as far as `out` goes) */
  const fromPicture = (picture, re, im, out, to) => {
    acc.fill(0);
    const R = picture.subarray(re * PLANE);
    const I = picture.subarray(im * PLANE);
    for (let t = 0; t < FRAMES; t++) {
      inverse(R, I, t, FRAMES, frame);
      const o = t * HOP;
      for (let i = 0; i < N_FFT; i++) acc[o + i] += frame[i] * win[i];
    }
    // (acc holds the chunk from PAD on; of the chunk, the first and last TRIM samples are dropped)
    for (let i = 0; i < GEN; i++) {
      const d = to + i;
      if (d < 0 || d >= out.length) continue;
      const a = PAD + TRIM + i;
      out[d] = acc[a] / norm[a];
    }
  };

  // ------------------ THE SAME, BOTH CHANNELS AT ONCE ------------------
  // Where a column is a power of two long (not the voice's), a stereo pair is one transform of complex numbers, the
  // left their real part and the right their imaginary one: half the transforms. The picture is read and written on
  // its side meanwhile (column after column, as the transforms go), and turned in one go.
  const padL = THIRDS ? null : new Float64Array(CHUNK + N_FFT);
  const padR = THIRDS ? null : new Float64Array(CHUNK + N_FFT);
  const accL = THIRDS ? null : new Float64Array(CHUNK + N_FFT);
  const accR = THIRDS ? null : new Float64Array(CHUNK + N_FFT);
  const turned = THIRDS ? null : new Float32Array(4 * PLANE);
  const fold = (x, from, pad) => {
    for (let i = 0; i < CHUNK; i++) {
      const s = from + i;
      pad[PAD + i] = s >= 0 && s < x.length ? x[s] : 0;
    }
    for (let i = 0; i < PAD; i++) {
      pad[PAD - 1 - i] = pad[PAD + 1 + i];
      pad[PAD + CHUNK + i] = pad[PAD + CHUNK - 2 - i];
    }
  };
  /** Both channels' chunk into the picture's four planes (left's two, then right's) */
  const toPicturePair = (xl, xr, from, picture) => {
    fold(xl, from, padL);
    fold(xr, from, padR);
    const a = fr[0];
    const b = fi[0];
    for (let t = 0; t < FRAMES; t++) {
      const o = t * HOP;
      for (let i = 0; i < M; i++) {
        a[i] = padL[o + i] * win[i];
        b[i] = padR[o + i] * win[i];
      }
      fftM(a, b, -1);
      // (of Z = L + iR: L[k] is half of Z[k] and Z[N - k] turned over put together, R[k] half their difference, over i)
      const base = t * BINS;
      for (let k = 0; k < BINS; k++) {
        const j = (M - k) & (M - 1);
        turned[base + k] = (a[k] + a[j]) / 2;
        turned[PLANE + base + k] = (b[k] - b[j]) / 2;
        turned[2 * PLANE + base + k] = (b[k] + b[j]) / 2;
        turned[3 * PLANE + base + k] = (a[j] - a[k]) / 2;
      }
    }
    for (let p = 0; p < 4; p++) {
      const src = p * PLANE;
      for (let k = 0; k < BINS; k++) {
        const row = src + k * FRAMES;
        for (let t = 0; t < FRAMES; t++) picture[row + t] = turned[src + t * BINS + k];
      }
    }
  };
  /** The kept middle of both channels' chunk out of the four planes from `first` on, into `outL` and `outR` at `to` */
  const fromPicturePair = (picture, first, outL, outR, to) => {
    for (let p = 0; p < 4; p++) {
      const src = (first + p) * PLANE;
      const dst = p * PLANE;
      for (let k = 0; k < BINS; k++) {
        const row = src + k * FRAMES;
        for (let t = 0; t < FRAMES; t++) turned[dst + t * BINS + k] = picture[row + t];
      }
    }
    accL.fill(0);
    accR.fill(0);
    const a = fr[0];
    const b = fi[0];
    const whole = 2 * (BINS - 1) >= M;
    for (let t = 0; t < FRAMES; t++) {
      const base = t * BINS;
      if (!whole) {
        a.fill(0);
        b.fill(0);
      }
      for (let k = 0; k < BINS; k++) {
        const lr = turned[base + k];
        const li = turned[PLANE + base + k];
        const rr = turned[2 * PLANE + base + k];
        const ri = turned[3 * PLANE + base + k];
        // (the lowest and the middle frequency are their own mirror images, and have no phase)
        if (k === 0 || 2 * k === M) {
          a[k] = lr;
          b[k] = rr;
        } else {
          a[k] = lr - ri;
          b[k] = li + rr;
          a[M - k] = lr + ri;
          b[M - k] = rr - li;
        }
      }
      fftM(a, b, 1);
      const o = t * HOP;
      for (let i = 0; i < M; i++) {
        const w = win[i] / N_FFT;
        accL[o + i] += a[i] * w;
        accR[o + i] += b[i] * w;
      }
    }
    for (let i = 0; i < GEN; i++) {
      const d = to + i;
      if (d < 0 || d >= outL.length) continue;
      const at = PAD + TRIM + i;
      outL[d] = accL[at] / norm[at];
      outR[d] = accR[at] / norm[at];
    }
  };

  /**
   * The voice in a stretch of stereo sound.
   *   left, right: Float32Array at 44.1 kHz
   *   run: gives the network a picture (Float32Array, SHAPE) and resolves to its answer (same size)
   *   level: what the network's answer is multiplied by (it comes out a little quiet; see COMPENSATE)
   *   progress: called with 0..1
   *   lead, keep: only `keep` samples from sample `lead` on are wanted (the rest is there for the network to
   *     hear what is around them, and comes back as silence). Without them: all of it, taken to have silence around it
   * Resolves to { left, right }: the voice. The music without it is the original minus this.
   * (`separateAll`: to one { left, right } for each sound the network answers with; `only`: those of them that are
   * wanted, by their place among the answers. The others come back as silence.)
   */
  const separateAll = async (left, right, run, level, progress, lead = 0, keep = left.length - lead, only) => {
    const n = left.length;
    const outs = Array.from({ length: OUTS }, () => ({ left: new Float32Array(n), right: new Float32Array(n) }));
    const chunks = Math.max(1, Math.ceil(keep / GEN));
    let ready = null;
    const prepare = (c) => {
      const picture = new Float32Array(4 * PLANE);
      const from = lead + c * GEN - TRIM;
      if (!THIRDS) {
        toPicturePair(left, right, from, picture);
        return picture;
      }
      toPicture(left, from, picture, 0, 1);
      toPicture(right, from, picture, 2, 3);
      return picture;
    };
    for (let c = 0; c < chunks; c++) {
      const picture = ready || prepare(c);
      const job = run(picture);
      // (The next picture is made while the network works on this one)
      ready = c + 1 < chunks ? prepare(c + 1) : null;
      const answer = await job;
      for (let o = 0; o < OUTS; o++) {
        if (only && !only.includes(o)) continue;
        if (!THIRDS) {
          fromPicturePair(answer, 4 * o, outs[o].left, outs[o].right, lead + c * GEN);
          continue;
        }
        fromPicture(answer, 4 * o, 4 * o + 1, outs[o].left, lead + c * GEN);
        fromPicture(answer, 4 * o + 2, 4 * o + 3, outs[o].right, lead + c * GEN);
      }
      if (progress) progress((c + 1) / chunks);
    }
    if (level !== 1) {
      for (const o of outs)
        for (let i = 0; i < n; i++) {
          o.left[i] *= level;
          o.right[i] *= level;
        }
    }
    return outs;
  };
  const separate = async (...args) => (await separateAll(...args))[0];

  return { separate, separateAll, SHAPE, CHUNK, GEN, TRIM, N_FFT, HOP, BINS, FRAMES, OUTS, forward, inverse, toPicture, fromPicture };
};
const Stems = makeStems(6144, 256);
Stems.make = makeStems;
// For the full screen's sliders a song is worked on in pieces of PIECE samples (five seconds), each kept with LAP
// more at either end, over which it and its neighbours cross.
Stems.PIECE = 221184;
Stems.LAP = 1024;
// The network that takes a whole song apart works on eleven seconds at a time, and answers for two pieces at once
// (and their laps): it has heard half a second either side of all it answers for (PARTS_MARGIN, laps included).
// Its answers, in this order: drums, bass, the rest, voice.
Stems.PARTS_MARGIN = (1024 * 475 - 2 * Stems.PIECE) / 2;
Stems.parts = () => (Stems.partsCore ||= makeStems(4096, 476, { bins: 2049, flat: true, outs: 4, trim: Stems.PARTS_MARGIN - Stems.LAP }));
if (typeof module !== "undefined") module.exports = Stems;
