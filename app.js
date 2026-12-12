'use strict';
/* BioRadar app: audio capture -> WingbeatDetector -> clip + metadata in IndexedDB -> human label -> CSV export. */

const $ = (s) => document.querySelector(s);
const HOP = 2048;

// AudioWorklet that forwards raw mic samples in HOP-sized chunks.
const WORKLET_SRC = `
class Tap extends AudioWorkletProcessor {
  constructor(){ super(); this.b = new Float32Array(${HOP}); this.n = 0; }
  process(inputs){
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.b[this.n++] = ch[i];
      if (this.n === ${HOP}) { this.port.postMessage(this.b); this.b = new Float32Array(${HOP}); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('tap', Tap);`;

const S = {
  running: false, ctx: null, stream: null, det: null,
  ring: null, written: 0, frame: null, source: 'mic',
  pos: null, geoWatch: null, wakeLock: null, events: [],
};

/* ---------- IndexedDB ---------- */
let dbP = null;
function db() {
  if (!dbP) dbP = new Promise((res, rej) => {
    const r = indexedDB.open('bioradar', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('events', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbP;
}
async function store(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('events', mode), st = tx.objectStore('events');
    const req = fn(st);
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
  });
}
const dbAll = () => store('readonly', (s) => s.getAll());
const dbPut = (rec) => store('readwrite', (s) => s.put(rec));
const dbDel = (id) => store('readwrite', (s) => s.delete(id));

/* ---------- Audio ---------- */
async function start() {
  const source = $('#source').value;
  const ctx = new AudioContext();
  const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
  await ctx.audioWorklet.addModule(url);
  const tap = new AudioWorkletNode(ctx, 'tap');
  const warnings = [];
  let input;
  if (source === 'mic') {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const st = stream.getAudioTracks()[0].getSettings ? stream.getAudioTracks()[0].getSettings() : {};
    if (st.noiseSuppression) warnings.push('This browser kept noise suppression on; it can erase wingbeat tones.');
    if (st.echoCancellation) warnings.push('Echo cancellation is still on; detections may be weaker.');
    S.stream = stream;
    input = ctx.createMediaStreamSource(stream);
  } else {
    input = buildSynth(ctx);
  }
  input.connect(tap);
  const mute = ctx.createGain(); mute.gain.value = 0;
  tap.connect(mute).connect(ctx.destination); // keeps the graph pulling without playing anything

  S.ctx = ctx; S.source = source;
  S.det = new BioRadar.WingbeatDetector(ctx.sampleRate, { hopSize: HOP });
  S.ring = new Float32Array(ctx.sampleRate * 12);
  S.written = 0;
  S.frame = new Float32Array(S.det.o.frameSize);
  tap.port.onmessage = (e) => onChunk(e.data);

  if (ctx.sampleRate < 8000) warnings.push('Very low sample rate: ' + ctx.sampleRate);
  if ('geolocation' in navigator) {
    S.geoWatch = navigator.geolocation.watchPosition(
      (p) => { S.pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }; },
      () => { $('#warnings').textContent += ' Location unavailable: detections will be saved without it.'; },
      { enableHighAccuracy: true, maximumAge: 60000 });
  }
  try { if (navigator.wakeLock) S.wakeLock = await navigator.wakeLock.request('screen'); }
  catch (_) { warnings.push('Could not keep the screen awake; keep it on yourself.'); }

  $('#warnings').textContent = warnings.join(' ');
  S.running = true;
  setUi();
}

async function stop() {
  if (S.det) { const ev = S.det.flush(); if (ev) await saveEvent(ev); }
  if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
  if (S.ctx) await S.ctx.close();
  if (S.geoWatch != null) navigator.geolocation.clearWatch(S.geoWatch);
  if (S.wakeLock) S.wakeLock.release().catch(() => {});
  Object.assign(S, { running: false, ctx: null, stream: null, det: null, geoWatch: null, wakeLock: null });
  setUi();
}

function ringWrite(chunk) {
  const R = S.ring, n = R.length;
  let p = S.written % n;
  for (let i = 0; i < chunk.length; i++) { R[p++] = chunk[i]; if (p === n) p = 0; }
  S.written += chunk.length;
}
/** Copy absolute sample range [a, b) out of the ring buffer (clamped to what it still holds). */
function ringRead(a, b, out) {
  const R = S.ring, n = R.length;
  a = Math.max(a, S.written - n, 0); b = Math.min(b, S.written);
  const len = Math.max(0, b - a), dst = out || new Float32Array(len);
  for (let i = 0; i < len; i++) dst[i] = R[(a + i) % n];
  return dst;
}

let pendingSaves = Promise.resolve();
function onChunk(chunk) {
  if (!S.running) return;
  ringWrite(chunk);
  const N = S.frame.length;
  if (S.written < N) return;
  ringRead(S.written - N, S.written, S.frame);
  const r = S.det.process(S.frame);
  drawColumn(r);
  setStatus(r);
  if (r.event) { const ev = r.event; pendingSaves = pendingSaves.then(() => saveEvent(ev)); }
}

/* ---------- Synthetic source (for testing without a mosquito) ---------- */
function buildSynth(ctx) {
  const out = ctx.createGain();
  const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), d = nb.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.17; // sigma ~0.1
  const noise = ctx.createBufferSource(); noise.buffer = nb; noise.loop = true; noise.connect(out); noise.start();

  const harm = (a) => ctx.createPeriodicWave(new Float32Array(a.length), Float32Array.from(a), { disableNormalization: true });
  // A fan-like 300 Hz hum, present from the start: should be ignored.
  const hum = ctx.createOscillator(); hum.setPeriodicWave(harm([0, 1, 0.6, 0.3])); hum.frequency.value = 300;
  const hg = ctx.createGain(); hg.gain.value = 0.08; hum.connect(hg).connect(out); hum.start();
  // Mosquito-like flybys every 7 s, alternating 480 Hz and 650 Hz, with pitch wobble.
  const osc = ctx.createOscillator(); osc.setPeriodicWave(harm([0, 1, 0.6, 0.3]));
  const lfo = ctx.createOscillator(); lfo.frequency.value = 3;
  const lg = ctx.createGain(); lg.gain.value = 12; lfo.connect(lg).connect(osc.frequency);
  const env = ctx.createGain(); env.gain.value = 0;
  osc.connect(env).connect(out); osc.start(); lfo.start();
  const t = ctx.currentTime;
  for (let i = 0; i < 100; i++) {
    const t0 = t + 5 + i * 7;
    osc.frequency.setValueAtTime(i % 2 ? 650 : 480, t0);
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(0.08, t0 + 0.6);
    env.gain.linearRampToValueAtTime(0, t0 + 1.5);
  }
  return out;
}

/* ---------- Events ---------- */
function encodeWav(pcm, sr) {
  const buf = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

async function saveEvent(ev) {
  if (!S.ring) return;
  const sr = S.ctx ? S.ctx.sampleRate : S.det.sr;
  const a = Math.round((ev.startSec - 1) * sr), b = S.written; // 1 s pre-roll through now
  const pcm = ringRead(Math.max(a, b - 10 * sr), b);
  const temp = parseFloat($('#temp').value);
  const rec = {
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    time: new Date().toISOString(),
    lat: S.pos ? S.pos.lat : null, lon: S.pos ? S.pos.lon : null, accuracyM: S.pos ? Math.round(S.pos.acc) : null,
    tempC: Number.isFinite(temp) ? temp : null,
    source: S.source, sampleRate: sr,
    f0Median: ev.f0Median, f0Std: ev.f0Std, f0Min: ev.f0Min, f0Max: ev.f0Max,
    durationSec: ev.durationSec, peakSnrDb: ev.peakSnrDb, harmonicsMean: ev.harmonicsMean,
    stableTone: ev.stableTone, label: null, wav: encodeWav(pcm, sr),
  };
  await dbPut(rec);
  if (navigator.vibrate) navigator.vibrate(60);
  await render();
}

const LABELS = [['mosquito', 'Mosquito'], ['other', 'Something else'], ['unsure', 'Not sure']];
const urls = new Map();

async function render() {
  const all = (await dbAll()).sort((x, y) => (x.time < y.time ? 1 : -1));
  S.events = all;
  const labelled = all.filter((e) => e.label).length;
  $('#count').textContent = `Detections: ${all.length} (${labelled} labelled)`;
  const box = $('#events');
  if (!all.length) { box.innerHTML = '<p class="empty">No detections yet.</p>'; return; }
  box.innerHTML = '';
  for (const e of all) {
    if (!urls.has(e.id)) urls.set(e.id, URL.createObjectURL(e.wav));
    const div = document.createElement('div');
    div.className = 'ev';
    const where = e.lat != null ? `${e.lat.toFixed(4)}, ${e.lon.toFixed(4)} (±${e.accuracyM} m)` : 'no location';
    div.innerHTML = `
      <div class="head">
        <div><span class="f0">${e.f0Median.toFixed(0)} Hz</span>
          <span class="meta">±${e.f0Std.toFixed(0)} · ${e.durationSec.toFixed(1)} s · ${e.peakSnrDb.toFixed(0)} dB</span>
          ${e.stableTone ? '<span class="tag" title="Very steady pitch for several seconds: usually a machine">steady tone</span>' : ''}
          ${e.source === 'synth' ? '<span class="tag">synthetic</span>' : ''}</div>
        <button class="small" data-act="del">Delete</button>
      </div>
      <div class="meta">${new Date(e.time).toLocaleString()} · ${where}${e.tempC != null ? ' · ' + e.tempC + ' °C' : ''}</div>
      <audio controls preload="none" src="${urls.get(e.id)}"></audio>
      <div class="row">
        ${LABELS.map(([v, t]) => `<button class="small ${e.label === v ? 'on' : ''}" data-act="label" data-v="${v}">${t}</button>`).join('')}
        <a class="small" style="margin-left:auto;color:var(--dim)" download="bioradar-${e.id}.wav" href="${urls.get(e.id)}">.wav</a>
      </div>`;
    div.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button'); if (!btn) return;
      if (btn.dataset.act === 'label') { e.label = e.label === btn.dataset.v ? null : btn.dataset.v; await dbPut(e); }
      if (btn.dataset.act === 'del') {
        if (!confirm('Delete this detection and its recording?')) return;
        await dbDel(e.id); URL.revokeObjectURL(urls.get(e.id)); urls.delete(e.id);
      }
      render();
    });
    box.appendChild(div);
  }
}

function exportCsv() {
  const coarse = $('#coarse').checked;
  const r = (x) => (x == null ? '' : coarse ? x.toFixed(3) : x.toFixed(6));
  const cols = ['id', 'time', 'lat', 'lon', 'accuracy_m', 'temp_c', 'f0_median_hz', 'f0_std_hz', 'f0_min_hz', 'f0_max_hz',
    'duration_s', 'peak_snr_db', 'harmonics_mean', 'steady_tone', 'label', 'source', 'sample_rate'];
  const rows = S.events.map((e) => [e.id, e.time, r(e.lat), r(e.lon), coarse && e.accuracyM != null ? Math.max(e.accuracyM, 100) : e.accuracyM ?? '',
    e.tempC ?? '', e.f0Median.toFixed(1), e.f0Std.toFixed(1), e.f0Min.toFixed(1), e.f0Max.toFixed(1),
    e.durationSec.toFixed(2), e.peakSnrDb.toFixed(1), e.harmonicsMean.toFixed(2), e.stableTone, e.label ?? '', e.source, e.sampleRate].join(','));
  const blob = new Blob([cols.join(',') + '\n' + rows.join('\n') + '\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `bioradar-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
}

/* ---------- UI ---------- */
const cv = $('#spec'), g = cv.getContext('2d');
g.fillStyle = '#000'; g.fillRect(0, 0, cv.width, cv.height);
function color(v) { // v in 0..1
  const r = Math.round(255 * Math.min(1, Math.max(0, 1.6 * v - 0.4)));
  const gr = Math.round(255 * Math.min(1, Math.max(0, 1.4 * v - 0.1)) * 0.9);
  const b = Math.round(255 * Math.min(1, Math.max(0, 0.9 - Math.abs(v - 0.35) * 2)) * 0.8);
  return [r, gr, b];
}
const col = g.createImageData(1, cv.height);
function drawColumn(r) {
  const d = S.det, H = cv.height, maxF = 2000;
  g.drawImage(cv, -1, 0);
  for (let y = 0; y < H; y++) {
    const k = Math.round((maxF * (1 - y / H)) / d.binHz);
    const v = Math.min(1, Math.max(0, (10 * Math.log10(d.power[k] / d.floor + 1e-12)) / 40));
    const [cr, cg, cb] = color(v);
    col.data.set([cr, cg, cb, 255], y * 4);
  }
  g.putImageData(col, cv.width - 1, 0);
  if (r.cand) {
    g.fillStyle = '#f0a030';
    g.fillRect(cv.width - 2, Math.round(H * (1 - r.cand.f0 / maxF)) - 1, 2, 3);
  }
}

function setStatus(r) {
  let html;
  if (r.warm) html = '<span class="dot live"></span>Learning background noise…';
  else if (r.tracking) html = `<span class="dot hit"></span>Wingbeat-like tone at ${r.cand ? r.cand.f0.toFixed(0) : '…'} Hz`;
  else html = '<span class="dot live"></span>Listening';
  $('#status').innerHTML = html;
}

function setUi() {
  const b = $('#startBtn');
  b.textContent = S.running ? 'Stop' : 'Start';
  b.classList.toggle('stop', S.running);
  $('#source').disabled = S.running;
  if (!S.running) $('#status').innerHTML = '<span class="dot"></span>Idle';
}

$('#startBtn').addEventListener('click', async () => {
  const b = $('#startBtn'); b.disabled = true;
  try { S.running ? await stop() : await start(); }
  catch (err) {
    $('#warnings').textContent = (err && err.name === 'NotAllowedError')
      ? 'Microphone permission was refused.' : 'Could not start: ' + (err && err.message || err);
    await stop().catch(() => {});
  } finally { b.disabled = false; }
});
$('#exportBtn').addEventListener('click', exportCsv);
document.addEventListener('visibilitychange', () => {
  if (S.running && document.visibilityState === 'hidden') $('#warnings').textContent = 'The page went to the background; the phone may have paused the microphone.';
});
if (!window.isSecureContext) $('#warnings').textContent = 'The microphone needs HTTPS (or localhost). Open this page over https://';

render();
// Exposed for automated checks only.
window.__bioradar = S;
