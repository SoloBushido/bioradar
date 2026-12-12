/*
 * BioRadar wingbeat detector.
 *
 * Finds harmonic tones whose fundamental lies in the mosquito wingbeat band and
 * that are NOT part of the steady background (fans, fridges, mains hum).
 *
 * Method (deliberately simple and inspectable, no ML):
 *   1. Hann-windowed FFT of each frame.
 *   2. Reference level per bin = max(median noise floor, slow running average of
 *      that bin). Steady tones become part of the running average and stop
 *      triggering; a mosquito flying past is transient and stands out.
 *   3. A frame is a candidate if a spectral peak in [f0Min, f0Max] is
 *      fundSnrDb above reference AND at least one of its 2nd/3rd harmonics is
 *      harmSnrDb above reference. Peaks that are harmonics of a lower valid
 *      peak are discarded (avoids reporting 2*f0).
 *   4. Candidates are joined into a track while pitch stays continuous; a track
 *      lasting >= minEventSec becomes an event.
 *
 * This detects "a mosquito-like flight tone", nothing more. It does not and
 * cannot identify species: wingbeat bands overlap across species and shift
 * with temperature. Every event must be labelled by a human to become data.
 *
 * Works in the browser (window.BioRadar) and in Node (module.exports).
 */
(function (root) {
  'use strict';

  const DEFAULTS = {
    frameSize: 4096,      // samples; ~11.7 Hz resolution at 48 kHz
    hopSize: 2048,
    f0Min: 250,           // Hz, search band for the fundamental
    f0Max: 900,
    bandMax: 3000,        // Hz, highest bin used (3rd harmonic of 900 Hz = 2700)
    fundSnrDb: 12,
    harmSnrDb: 9,         // high enough that noise in the search window rarely passes
    minHarmonics: 1,      // of {2nd, 3rd}
    warmupSec: 3,         // learn the background, no detections
    fastTauSec: 0.5,      // background time constant during warm-up
    backgroundTauSec: 60, // ... and afterwards (a new steady tone is absorbed in a few s)
    minEventSec: 0.25,
    gapSec: 0.3,          // tolerated dropout inside an event
    maxJumpHz: 40,        // max pitch change between frames of one track
    stableStdHz: 2,       // events this steady and this long are flagged as
    stableMinSec: 3,      // probable machinery
  };

  function fftInPlace(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k, b = a + half;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }

  const db = (x) => 10 * Math.log10(x);

  class WingbeatDetector {
    constructor(sampleRate, opts) {
      const o = this.o = Object.assign({}, DEFAULTS, opts || {});
      const N = o.frameSize;
      if (N & (N - 1)) throw new Error('frameSize must be a power of two');
      this.sr = sampleRate;
      this.binHz = sampleRate / N;
      this.hopSec = o.hopSize / sampleRate;
      this.frameSec = N / sampleRate;
      this.win = new Float64Array(N);
      for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
      this.re = new Float64Array(N);
      this.im = new Float64Array(N);
      this.power = new Float64Array(N >> 1);
      this.ref = new Float64Array(N >> 1);
      this.bg = null;
      this.kLo = Math.max(1, Math.round(100 / this.binHz));
      this.kHi = Math.min((N >> 1) - 2, Math.round(o.bandMax / this.binHz));
      this.alphaFast = 1 - Math.exp(-this.hopSec / o.fastTauSec);
      this.alphaSlow = 1 - Math.exp(-this.hopSec / o.backgroundTauSec);
      this.minFrames = Math.max(1, Math.ceil(o.minEventSec / this.hopSec));
      this.gapFrames = Math.max(1, Math.ceil(o.gapSec / this.hopSec));
      this.frameIdx = 0;
      this.floor = 1e-20;
      this.track = null;
    }

    /** frame: Float32Array/array of frameSize samples. Returns per-frame result. */
    process(frame) {
      const o = this.o, N = o.frameSize, re = this.re, im = this.im, w = this.win, P = this.power;
      for (let i = 0; i < N; i++) { re[i] = frame[i] * w[i]; im[i] = 0; }
      fftInPlace(re, im);
      for (let k = 0; k < P.length; k++) P[k] = re[k] * re[k] + im[k] * im[k];

      const band = P.slice(this.kLo, this.kHi).sort();
      this.floor = Math.max(band[band.length >> 1], 1e-20);

      const t = this.frameIdx * this.hopSec;
      this.frameIdx++;
      const warm = t < o.warmupSec;

      if (!this.bg) this.bg = Float64Array.from(P);
      const ref = this.ref, bg = this.bg;
      for (let k = 0; k <= this.kHi + 1; k++) ref[k] = Math.max(this.floor, bg[k]);

      const cand = warm ? null : this._findF0(P, ref);

      const a = warm ? this.alphaFast : this.alphaSlow;
      for (let k = 0; k <= this.kHi + 1; k++) bg[k] += a * (P[k] - bg[k]);

      const event = this._track(t, cand);
      return { t, warm, cand, tracking: !!(this.track && this.track.confirmed), event };
    }

    /** Close any open event (call when recording stops). */
    flush() {
      const tr = this.track;
      this.track = null;
      return tr && tr.confirmed ? this._finish(tr) : null;
    }

    _peakSnr(P, ref, k, rad) {
      let best = 0;
      for (let j = Math.max(1, k - rad); j <= Math.min(this.kHi, k + rad); j++) {
        const r = P[j] / ref[j];
        if (r > best) best = r;
      }
      return best;
    }

    _findF0(P, ref) {
      const o = this.o, b = this.binHz;
      const k0 = Math.max(2, Math.ceil(o.f0Min / b)), k1 = Math.floor(o.f0Max / b);
      const th1 = Math.pow(10, o.fundSnrDb / 10), th2 = Math.pow(10, o.harmSnrDb / 10);
      const cands = [];
      for (let k = k0; k <= k1; k++) {
        const r = P[k] / ref[k];
        if (r < th1 || P[k] < P[k - 1] || P[k] < P[k + 1]) continue;
        const la = Math.log(P[k - 1] + 1e-30), lc = Math.log(P[k] + 1e-30), ld = Math.log(P[k + 1] + 1e-30);
        const den = la - 2 * lc + ld;
        const f = (k + (den < 0 ? 0.5 * (la - ld) / den : 0)) * b;
        let nh = 0, hs = 0;
        for (let h = 2; h <= 3; h++) {
          const kh = Math.round(h * f / b);
          if (kh + h > this.kHi) break;
          const s = this._peakSnr(P, ref, kh, h);
          if (s >= th2) { nh++; hs += db(s); }
        }
        if (nh < o.minHarmonics) continue;
        cands.push({ f0: f, snrDb: db(r), harmonics: nh, score: db(r) + hs });
      }
      const kept = [];
      for (const c of cands) {
        const isHarmonic = kept.some((l) => {
          const n = Math.round(c.f0 / l.f0);
          return n >= 2 && Math.abs(c.f0 - n * l.f0) < 3 * b;
        });
        if (!isHarmonic) kept.push(c);
      }
      let best = null;
      for (const c of kept) if (!best || c.score > best.score) best = c;
      return best;
    }

    _track(t, cand) {
      const o = this.o, tr = this.track;
      if (cand && tr && Math.abs(cand.f0 - tr.last) <= o.maxJumpHz) {
        tr.f0s.push(cand.f0); tr.snrs.push(cand.snrDb); tr.harm += cand.harmonics;
        tr.last = cand.f0; tr.end = t; tr.miss = 0;
        if (tr.f0s.length >= this.minFrames) tr.confirmed = true;
        return null;
      }
      let ev = null;
      if (tr) {
        tr.miss++;
        if (tr.miss > this.gapFrames || (cand && !tr.confirmed)) {
          if (tr.confirmed) ev = this._finish(tr);
          this.track = null;
        }
      }
      if (cand && !this.track) {
        this.track = { start: t, end: t, last: cand.f0, f0s: [cand.f0], snrs: [cand.snrDb],
          harm: cand.harmonics, miss: 0, confirmed: this.minFrames <= 1 };
      }
      return ev;
    }

    _finish(tr) {
      const f = tr.f0s.slice().sort((x, y) => x - y), n = f.length;
      const mean = f.reduce((s, x) => s + x, 0) / n;
      const std = Math.sqrt(f.reduce((s, x) => s + (x - mean) * (x - mean), 0) / n);
      const duration = tr.end - tr.start + this.frameSec;
      return {
        startSec: tr.start,
        endSec: tr.end + this.frameSec,
        durationSec: duration,
        f0Median: f[n >> 1],
        f0Min: f[0],
        f0Max: f[n - 1],
        f0Std: std,
        peakSnrDb: Math.max.apply(null, tr.snrs),
        harmonicsMean: tr.harm / n,
        frames: n,
        stableTone: std < this.o.stableStdHz && duration >= this.o.stableMinSec,
      };
    }
  }

  const api = { WingbeatDetector, DEFAULTS, fftInPlace };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BioRadar = api;
})(typeof self !== 'undefined' ? self : this);
