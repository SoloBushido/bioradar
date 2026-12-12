// Run: node test/detector.test.js
// Synthetic scenarios. Passing these proves the signal path is sane; it does
// NOT prove the detector works on real mosquitoes. That needs labelled field audio.
'use strict';
const { WingbeatDetector } = require('../detector.js');

const SR = 48000;

function rng(seed) {
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
}

/** parts: fn(tSec) -> sample, summed with gaussian noise sigma. */
function synth(seconds, sigma, parts, seed = 1) {
  const g = rng(seed), n = Math.round(seconds * SR), x = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = sigma * g(); for (const p of parts) s += p(i / SR, i); x[i] = s; }
  return x;
}

/** Harmonic tone with optional pitch wobble and a time envelope. */
function tone({ f0, amps = [1, 0.6, 0.3], amp = 0.1, start = 0, dur = Infinity, wobbleHz = 0, wobbleRate = 3, ramp = 0.3 }) {
  let phase = 0, lastI = -1;
  return (t, i) => {
    const f = f0 + wobbleHz * Math.sin(2 * Math.PI * wobbleRate * t);
    if (i !== lastI + 1) phase = 0;
    lastI = i;
    phase += 2 * Math.PI * f / SR;
    if (t < start || t > start + dur) return 0;
    const e = Math.min(1, (t - start) / ramp, (start + dur - t) / ramp);
    let s = 0;
    for (let h = 0; h < amps.length; h++) s += amps[h] * Math.sin((h + 1) * phase);
    return amp * e * s;
  };
}

function run(x, opts) {
  const d = new WingbeatDetector(SR, opts), N = d.o.frameSize, H = d.o.hopSize, events = [];
  for (let s = 0; s + N <= x.length; s += H) { const r = d.process(x.subarray(s, s + N)); if (r.event) events.push(r.event); }
  const last = d.flush(); if (last) events.push(last);
  return events;
}

let failed = 0;
function check(name, cond, info) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
  if (!cond) failed++;
}
const fmt = (evs) => evs.map((e) => `[${e.startSec.toFixed(2)}s ${e.durationSec.toFixed(2)}s f0=${e.f0Median.toFixed(1)}±${e.f0Std.toFixed(1)} snr=${e.peakSnrDb.toFixed(1)}${e.stableTone ? ' STABLE' : ''}]`).join(' ') || 'none';

// 1. Pure noise: no events.
{ const ev = run(synth(30, 0.1, [], 11)); check('noise only -> 0 events', ev.length === 0, fmt(ev)); }

// 2. Female-like flyby, 480 Hz with wobble, 1.5 s.
{
  const ev = run(synth(12, 0.1, [tone({ f0: 480, wobbleHz: 15, amp: 0.1, start: 5, dur: 1.5 })], 2));
  check('480 Hz flyby -> 1 event', ev.length === 1, fmt(ev));
  check('480 Hz flyby pitch within 20 Hz', ev.length === 1 && Math.abs(ev[0].f0Median - 480) < 20);
  check('480 Hz flyby timing', ev.length === 1 && Math.abs(ev[0].startSec - 5) < 0.6);
  check('flyby not flagged stable', ev.length === 1 && !ev[0].stableTone);
}

// 3. Male-like flyby at 650 Hz.
{ const ev = run(synth(10, 0.1, [tone({ f0: 650, wobbleHz: 10, amp: 0.1, start: 4, dur: 1 })], 3));
  check('650 Hz flyby -> 1 event near 650', ev.length === 1 && Math.abs(ev[0].f0Median - 650) < 20, fmt(ev)); }

// 4. Fan-like harmonic hum (300 Hz) present from the start: absorbed during warm-up.
{ const ev = run(synth(30, 0.1, [tone({ f0: 300, amp: 0.1, ramp: 0.001 })], 4));
  check('steady 300 Hz hum from start -> 0 events', ev.length === 0, fmt(ev)); }

// 5. Same hum, plus a mosquito at 520 Hz: mosquito still found.
{ const ev = run(synth(15, 0.1, [tone({ f0: 300, amp: 0.1, ramp: 0.001 }), tone({ f0: 520, wobbleHz: 12, amp: 0.1, start: 8, dur: 1.5 })], 5));
  check('mosquito over hum -> 1 event near 520', ev.length === 1 && Math.abs(ev[0].f0Median - 520) < 20, fmt(ev)); }

// 6. Appliance switching on mid-session: at most one event, and it is flagged stable.
{ const ev = run(synth(40, 0.1, [tone({ f0: 360, amp: 0.1, start: 10, ramp: 0.05 })], 6));
  check('appliance switch-on -> <=1 event, flagged stable', ev.length <= 1 && ev.every((e) => e.stableTone), fmt(ev)); }

// 7. Pure sine (no harmonics), e.g. a whistle: rejected.
{ const ev = run(synth(10, 0.1, [tone({ f0: 500, amps: [1], amp: 0.1, start: 4, dur: 1.5, wobbleHz: 10 })], 7));
  check('pure sine whistle -> 0 events', ev.length === 0, fmt(ev)); }

// 8. Sensitivity sweep: how faint can a flyby be? (Informational.)
for (const amp of [0.06, 0.04, 0.03, 0.02]) {
  const ev = run(synth(10, 0.1, [tone({ f0: 480, wobbleHz: 15, amp, start: 4, dur: 1.5 })], 8));
  console.log(`INFO  flyby amp/noise=${(amp / 0.1).toFixed(2)} -> ${fmt(ev)}`);
}

// 9. Throughput: real-time factor.
{
  const x = synth(60, 0.1, [], 9), t0 = process.hrtime.bigint(); run(x);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check('runs faster than 10x real time', ms < 6000, `${ms.toFixed(0)} ms for 60 s of audio`);
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
