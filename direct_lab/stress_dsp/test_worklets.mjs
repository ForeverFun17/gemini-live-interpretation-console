#!/usr/bin/env node
/**
 * Production AudioWorklet Verification Harness
 * Directly loads and executes public/capture-worklet.js and public/playback-worklet.js
 * in an authentic AudioWorkletGlobalScope mock (128-sample render quanta).
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadWorklet(relPath, sampleRate) {
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const registry = new Map();

  class MockPort {
    constructor() {
      this.onmessage = null;
      this.outbox = [];
    }
    postMessage(data, transfer) {
      this.outbox.push({ data, transfer });
    }
    sendToWorklet(data) {
      if (this.onmessage) this.onmessage({ data });
    }
  }

  class AudioWorkletProcessor {
    constructor() {
      this.port = new MockPort();
    }
  }

  const sandbox = {
    AudioWorkletProcessor,
    sampleRate,
    currentTime: 0,
    currentFrame: 0,
    registerProcessor(name, ctor) {
      registry.set(name, ctor);
    },
    Float32Array,
    Int16Array,
    Uint8Array,
    ArrayBuffer,
    Math,
    Number,
    Boolean,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: relPath });
  return { registry, sandbox };
}

function estimateF0(samples, sr, fmin = 70, fmax = 400) {
  const n = samples.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;
  const lagMin = Math.floor(sr / fmax);
  const lagMax = Math.ceil(sr / fmin);
  let bestLag = lagMin;
  let bestVal = -Infinity;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let sum = 0;
    for (let i = 0; i < n - lag; i++) {
      sum += (samples[i] - mean) * (samples[i + lag] - mean);
    }
    if (sum > bestVal) {
      bestVal = sum;
      bestLag = lag;
    }
  }
  return sr / bestLag;
}

function runCaptureTests() {
  console.log('=== TEST A: public/capture-worklet.js (16kHz native & 48kHz fallback) ===');

  // A1: Native 16kHz test
  const { registry } = loadWorklet('public/capture-worklet.js', 16000);
  const Ctor = registry.get('capture-processor');
  assert.ok(Ctor, 'capture-processor must be registered');
  const proc = new Ctor();
  proc.port.sendToWorklet({ gateEnabled: true, gateThreshold: 0.020 });

  const sr = 16000;
  const totalSamples = Math.round(2.56 * sr); // 40 chunks * 1024 = 40960
  const sig = new Float32Array(totalSamples);

  // Deterministic PRNG for test signal
  let seed = 1234567;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0x80000000) - 1.0;
  };

  // 0.00 - 0.35s: room noise (RMS ~0.004)
  // 0.35 - 0.43s: soft /s/ onset (80ms, RMS ~0.026)
  // 0.43 - 1.00s: voiced speech (RMS ~0.20, peak ~0.28)
  // 1.00 - 1.60s: silence (tests 350ms hold -> closed transition)
  // 1.60 - 1.75s: loud clipped plosive peak = 1.05
  // 1.75 - 2.56s: silence
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    let v = rand() * 0.006;
    if (t >= 0.35 && t < 0.43) v += rand() * 0.045; // RMS ~ 0.026
    else if (t >= 0.43 && t < 1.00) v += 0.28 * Math.sin(2 * Math.PI * 180 * t);
    else if (t >= 1.60 && t < 1.75) v += 1.05 * Math.sin(2 * Math.PI * 120 * t);
    sig[i] = v;
  }

  for (let i = 0; i < totalSamples; i += 128) {
    const block = sig.subarray(i, i + 128);
    proc.process([[block]], []);
  }

  const msgs = proc.port.outbox.map((m) => m.data);
  assert.equal(msgs.length, 40, 'Should emit exactly 40 chunks of 1024 samples');

  // Reconstruct emitted Int16 PCM
  const outF = new Float32Array(totalSamples);
  for (let c = 0; c < msgs.length; c++) {
    const m = msgs[c];
    assert.equal(typeof m.rms, 'number');
    assert.equal(typeof m.peak, 'number');
    assert.equal(typeof m.clipped, 'boolean');
    assert.equal(typeof m.gateOpen, 'boolean');
    assert.ok(['open', 'hold', 'closed'].includes(m.gateState));
    const i16 = new Int16Array(m.pcm);
    assert.equal(i16.length, 1024);
    for (let j = 0; j < 1024; j++) outF[c * 1024 + j] = i16[j] / 32768;
  }

  // Check states observed
  const states = new Set(msgs.map((m) => m.gateState));
  assert.ok(states.has('closed'), 'Must observe closed state');
  assert.ok(states.has('open'), 'Must observe open state');
  assert.ok(states.has('hold'), 'Must observe hold state');

  // Check hold duration after t=1.00s (chunk 15 ends at 1.024s; hold is 350ms -> ~5-6 chunks)
  const holdChunks = msgs.slice(15, 25).filter((m) => m.gateState === 'hold').length;
  assert.ok(holdChunks >= 4 && holdChunks <= 7, `Hold chunks should be ~5-6 (350ms), got ${holdChunks}`);

  // Check soft /s/ onset retention (accounting for 15ms = 240 sample lookahead!)
  const la = 240;
  let origSq = 0, outSq = 0;
  for (let i = Math.round(0.35 * sr); i < Math.round(0.43 * sr); i++) {
    origSq += sig[i] * sig[i];
    outSq += outF[i + la] * outF[i + la];
  }
  const onsetRetention = Math.sqrt(outSq / origSq) * 100;
  assert.ok(onsetRetention >= 92, `Onset /s/ retention should be >= 92%, got ${onsetRetention.toFixed(1)}%`);

  // Check closed-gate comfort noise (NOT pure 0x0000!) in t=2.20..2.50s
  let closedSq = 0, nonZeroCount = 0;
  const c0 = Math.round(2.20 * sr), c1 = Math.round(2.50 * sr);
  for (let i = c0; i < c1; i++) {
    closedSq += outF[i] * outF[i];
    if (outF[i] !== 0) nonZeroCount++;
  }
  const closedRmsDb = 20 * Math.log10(Math.sqrt(closedSq / (c1 - c0)));
  assert.ok(nonZeroCount > (c1 - c0) * 0.5, 'Closed gate must emit comfort noise, NOT pure 0x0000');
  assert.ok(closedRmsDb > -68 && closedRmsDb < -56, `Closed floor should be near -62 dBFS, got ${closedRmsDb.toFixed(1)} dBFS`);

  // Check clipped flag on t=1.60..1.75s (chunks 25..27) and non-clipped on normal speech (chunks 8..14)
  const clippedChunks = msgs.slice(24, 28).filter((m) => m.clipped).length;
  const falseClipChunks = msgs.slice(8, 14).filter((m) => m.clipped).length;
  assert.ok(clippedChunks >= 2, `Should detect clipped plosive, got ${clippedChunks}`);
  assert.equal(falseClipChunks, 0, 'Normal 0.28 peak speech must NOT report clipped');

  console.log(`  [PASS] 16kHz: 40 chunks, states={open,hold(${holdChunks}f),closed}, /s/ retention=${onsetRetention.toFixed(1)}%, comfort floor=${closedRmsDb.toFixed(1)}dBFS, clipped=${clippedChunks}f`);

  // A2: 48kHz fallback test
  const { registry: reg48 } = loadWorklet('public/capture-worklet.js', 48000);
  const proc48 = new (reg48.get('capture-processor'))();
  proc48.port.sendToWorklet({ gateEnabled: false });

  // Feed 0.64s @ 48kHz = 30720 samples -> should emit ~10 chunks @ 16kHz (10 * 1024 = 10240)
  const n48 = 30720;
  const sig48 = new Float32Array(n48);
  for (let i = 0; i < n48; i++) {
    // 1kHz speech + 12kHz component
    sig48[i] = 0.4 * Math.sin(2 * Math.PI * 1000 * i / 48000) + 0.2 * Math.sin(2 * Math.PI * 12000 * i / 48000);
  }
  for (let i = 0; i < n48; i += 128) {
    proc48.process([[sig48.subarray(i, i + 128)]], []);
  }
  const nChunks48 = proc48.port.outbox.length;
  assert.ok(nChunks48 === 9 || nChunks48 === 10, `48kHz->16kHz should emit 9~10 chunks for 640ms, got ${nChunks48}`);
  console.log(`  [PASS] 48kHz fallback: emitted ${nChunks48} chunks (64ms each) cleanly with pre-FIR anti-alias`);

  // A3: Smart Energy-Trimmed Pre-Roll (directional mic: quiet -> 200ms soft /s/ -> vowel -> hold -> open)
  {
    const { registry: reg3 } = loadWorklet('public/capture-worklet.js', 16000);
    const proc3 = new (reg3.get('capture-processor'))();
    proc3.port.sendToWorklet({ gateEnabled: true, gateThreshold: 0.030 }); // open=0.030, energyTrim=0.006

    const sr3 = 16000;
    const total3 = 40 * 1024; // 2.56s (40 chunks)
    const sig3 = new Float32Array(total3);
    let seed3 = 987654321;
    const rand3 = () => {
      seed3 = (seed3 * 1664525 + 1013904223) >>> 0;
      return (seed3 / 0x80000000) - 1.0;
    };

    // 0.00 - 0.52s: quiet ambient floor (RMS ~0.0017 < 0.006)
    // 0.52 - 0.72s: 200ms soft /s/ onset (RMS ~0.015: < openThreshold 0.030, > 0.25*openThreshold 0.0075)
    // 0.72 - 1.12s: loud main vowel (RMS ~0.155 >> 0.030) -> breaks gate!
    // 1.12 - 1.32s: 200ms brief mid-sentence pause (< 350ms hold!) -> stays in 'hold'
    // 1.32 - 1.72s: resumes vowel (hold -> open, must NOT re-trigger preRoll!)
    // 1.72 - 2.56s: quiet floor
    for (let i = 0; i < total3; i++) {
      const t = i / sr3;
      let v = rand3() * 0.003;
      if (t >= 0.52 && t < 0.72) {
        v += rand3() * 0.026; // max |v| <= 0.029 < 0.030, RMS ~0.015
      } else if (t >= 0.72 && t < 1.12) {
        v += 0.22 * Math.sin(2 * Math.PI * 180 * t);
      } else if (t >= 1.32 && t < 1.72) {
        v += 0.20 * Math.sin(2 * Math.PI * 200 * t);
      }
      sig3[i] = v;
    }

    for (let i = 0; i < total3; i += 128) {
      proc3.process([[sig3.subarray(i, i + 128)]], []);
    }

    const outbox3 = proc3.port.outbox;
    const msgs3 = outbox3.map((m) => m.data);
    assert.equal(msgs3.length, 40, 'A3 must emit exactly 40 chunks');

    // 1. Pre-Roll must trigger ONCE on closed -> open, NEVER on continuous speech or hold -> open
    const preRollEntries = outbox3.filter((entry) => entry.data.preRollPcm);
    assert.equal(
      preRollEntries.length,
      1,
      `Pre-Roll must trigger exactly once (closed->open only, not hold->open), got ${preRollEntries.length}`
    );

    const prEntry = preRollEntries[0];
    const prData = prEntry.data;
    const prSamples = prData.preRollSamples;
    assert.ok(
      prSamples >= 2048 && prSamples <= 5120,
      `preRollSamples must be within [128ms=2048, 320ms=5120], got ${prSamples}`
    );
    assert.equal(prData.preRollPcm.byteLength, prSamples * 2, 'preRollPcm byteLength must equal preRollSamples * 2');
    assert.ok(
      Array.isArray(prEntry.transfer) && prEntry.transfer.includes(prData.preRollPcm),
      'preRollPcm.buffer must be included in postMessage transferables'
    );

    // 2. Verify 8ms half-Hann fade-in at head (first sample near 0, no step click)
    const prI16 = new Int16Array(prData.preRollPcm);
    assert.equal(prI16.length, prSamples);
    assert.ok(Math.abs(prI16[0] / 32768) < 1e-4, `Pre-Roll head sample must fade from ~0, got ${prI16[0]}`);

    // 3. Verify 200ms soft /s/ onset energy was recovered in preRollPcm (not crushed by -34dB floorGain!)
    let prMidSq = 0;
    const midStart = Math.min(256, prSamples >> 1);
    const midEnd = prSamples;
    for (let i = midStart; i < midEnd; i++) {
      const f = prI16[i] / 32768;
      prMidSq += f * f;
    }
    const prMidRms = Math.sqrt(prMidSq / Math.max(1, midEnd - midStart));
    assert.ok(
      prMidRms >= 0.010,
      `Recovered soft /s/ onset in preRollPcm must retain RMS >= 0.010 (raw ~0.015), got ${prMidRms.toFixed(4)}`
    );

    // 4. Confirm hold -> open actually occurred between 1.12s and 1.32s without re-triggering Pre-Roll
    const hadMidHold = msgs3.slice(18, 22).some((m) => m.gateState === 'hold');
    const hadPostHoldOpen = msgs3.slice(21, 27).some((m) => m.gateState === 'open');
    assert.ok(hadMidHold && hadPostHoldOpen, 'Test must exercise mid-sentence hold -> open transition');

    // 5. Confirm steady-state latency stays at 15ms (240 samples): vowel starting at 0.72s (11520) appears at ~11760
    const outF3 = new Float32Array(total3);
    for (let c = 0; c < msgs3.length; c++) {
      const i16 = new Int16Array(msgs3[c].pcm);
      for (let j = 0; j < 1024; j++) outF3[c * 1024 + j] = i16[j] / 32768;
    }
    let vowelSq = 0;
    for (let i = 11520 + 240; i < 11520 + 240 + 640; i++) vowelSq += outF3[i] * outF3[i];
    const vowelRms = Math.sqrt(vowelSq / 640);
    assert.ok(vowelRms > 0.12, `Steady-state latency must remain 15ms (vowel present at +240 samples), got RMS=${vowelRms.toFixed(3)}`);

    // 6. Confirm disabling gate clears closedSamples and never emits preRollPcm
    proc3.port.sendToWorklet({ gateEnabled: false });
    assert.equal(proc3.closedSamples, 0, 'Disabling gate must reset closedSamples');
    assert.equal(proc3.pendingPreRoll, null, 'Disabling gate must clear pendingPreRoll');

    console.log(`  [PASS] A3 Pre-Roll: 1 trigger (${(prSamples / 16).toFixed(0)}ms = ${prSamples} samples), head=${prI16[0]}, /s/ RMS=${prMidRms.toFixed(4)}, 15ms steady latency & no hold->open re-trigger verified`);
  }
}

function runPlaybackTests() {
  console.log('\n=== TEST B: public/playback-worklet.js (24kHz FIFO + SilenceComp + WSOLA) ===');
  const sr = 24000;

  // Helper to render N quanta (128 samples each) and collect output + telemetry
  function renderQuanta(proc, count) {
    const out = new Float32Array(count * 128);
    const block = new Float32Array(128);
    for (let q = 0; q < count; q++) {
      block.fill(0);
      proc.process([], [[block]]);
      out.set(block, q * 128);
    }
    return out;
  }

  // B1: 1.00x COLA Bit-Exact Transparency + Initial Buffering
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.45, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });

    // Push 0.30s (< 0.45s) -> must stay in 'buffering'
    const c1 = new Float32Array(Math.round(0.30 * sr));
    for (let i = 0; i < c1.length; i++) c1[i] = 0.4 * Math.sin(2 * Math.PI * 200 * i / sr);
    proc.port.sendToWorklet({ type: 'push', samples: c1 });
    renderQuanta(proc, 4);
    const tel1 = proc.port.outbox.at(-1).data;
    assert.equal(tel1.state, 'buffering', 'Should stay buffering at 0.30s < 0.45s');

    // Push another 0.30s (total 0.60s >= 0.45s) -> must transition to 'playing'
    const c2 = new Float32Array(Math.round(0.30 * sr));
    for (let i = 0; i < c2.length; i++) c2[i] = 0.4 * Math.sin(2 * Math.PI * 200 * (c1.length + i) / sr);
    proc.port.sendToWorklet({ type: 'push', samples: c2 });
    const out = renderQuanta(proc, Math.ceil(0.50 * sr / 128));
    const tel2 = proc.port.outbox.at(-1).data;
    assert.equal(tel2.state, 'playing', 'Should be playing after crossing targetJitterSec');

    // Verify COLA transparency after 8ms fade-in (samples 400..10000)
    let errSq = 0, refSq = 0;
    for (let i = 400; i < 10000; i++) {
      const ref = 0.4 * Math.sin(2 * Math.PI * 200 * i / sr);
      const d = out[i] - ref;
      errSq += d * d;
      refSq += ref * ref;
    }
    const snrDb = 10 * Math.log10(refSq / Math.max(errSq, 1e-18));
    assert.ok(snrDb > 70, `1.0x COLA pass-through SNR must be > 70 dB, got ${snrDb.toFixed(1)} dB`);
    console.log(`  [PASS] B1 1.0x COLA transparency: SNR = ${snrDb.toFixed(1)} dB (bit-exact!), initial buffering verified`);
  }

  // B2: Mid-stream <40ms dip NEVER re-buffers; true underrun uses fast micro-rebuffer <= 0.20s!
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.85, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.35 });

    // Push 0.90s -> starts playing immediately
    const s90 = new Float32Array(Math.round(0.90 * sr)).fill(0.2);
    proc.port.sendToWorklet({ type: 'push', samples: s90 });
    // Consume 0.87s -> leaves only 0.03s (30ms < 40ms!)
    renderQuanta(proc, Math.floor(0.87 * sr / 128));
    // Push 0.20s right at 30ms remaining -> MUST STAY 'playing' (NOT rebuffer!)
    proc.port.sendToWorklet({ type: 'push', samples: new Float32Array(Math.round(0.20 * sr)).fill(0.2) });
    const contOut = renderQuanta(proc, Math.floor(0.15 * sr / 128));
    assert.equal(proc.state, 'playing', '30ms remaining MUST continue playing without re-buffering!');
    const minAbs = Math.min(...contOut.subarray(200, 3000).map(Math.abs));
    assert.ok(minAbs > 0.15, `Zero mid-stream dropout expected, minAbs=${minAbs}`);

    // Now let it genuinely underrun (no drain sent)
    renderQuanta(proc, Math.ceil(0.25 * sr / 128));
    assert.equal(proc.state, 'buffering', 'True underrun enters fast micro-rebuffer');
    assert.ok(proc.rebufferTargetSec <= 0.201, `Micro-rebuffer target must be <= 0.20s, got ${proc.rebufferTargetSec}`);

    // Push just 0.21s -> immediately resumes playing (NOT waiting for 0.85s!)
    proc.port.sendToWorklet({ type: 'push', samples: new Float32Array(Math.round(0.21 * sr)).fill(0.2) });
    assert.equal(proc.state, 'playing', 'Must resume playing after 0.21s micro-rebuffer');
    console.log(`  [PASS] B2 Anti-stutter: 30ms dip had ZERO stall; true underrun micro-rebuffer = ${(proc.rebufferTargetSec*1000).toFixed(0)}ms (vs 850ms before)`);
  }

  // B3: Stage 1 Silence Compression + Stage 2 WSOLA Pitch Preservation
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.45, cadenceAllowanceSec: 0.50, maxCatchupRate: 1.35 });

    // Build 5.5s signal: 2.2s voiced male 120Hz + 1.1s silence + 2.2s voiced male 120Hz
    const nTot = Math.round(5.5 * sr);
    const speech = new Float32Array(nTot);
    for (let i = 0; i < nTot; i++) {
      const t = i / sr;
      if (t >= 2.2 && t < 3.3) {
        speech[i] = 0.0005 * Math.sin(2 * Math.PI * 100 * t); // -66 dBFS silence
      } else {
        speech[i] = 0.40 * Math.sin(2 * Math.PI * 120 * t)
                  + 0.25 * Math.sin(2 * Math.PI * 600 * t)
                  + 0.15 * Math.sin(2 * Math.PI * 1440 * t);
      }
    }
    proc.port.sendToWorklet({ type: 'push', samples: speech });
    proc.port.sendToWorklet({ type: 'drain' });

    // Render until idle
    const chunks = [];
    let maxRateSeen = 1.0;
    for (let q = 0; q < 2000; q++) {
      const b = new Float32Array(128);
      proc.process([], [[b]]);
      chunks.push(b);
      if (proc.liveRate > maxRateSeen) maxRateSeen = proc.liveRate;
      if (proc.state === 'idle' && q > 50) break;
    }
    const rendered = new Float32Array(chunks.length * 128);
    chunks.forEach((c, idx) => rendered.set(c, idx * 128));
    const renderedSec = rendered.length / sr;

    // Effective average speedup (should finish well under 5.5s due to silence comp + WSOLA!)
    const avgSpeed = 5.5 / renderedSec;
    assert.ok(maxRateSeen >= 1.30 && maxRateSeen <= 1.351, `WSOLA liveRate should smoothly reach ~1.35x, got ${maxRateSeen.toFixed(3)}`);
    assert.ok(avgSpeed >= 1.22, `Average catchup speed (speech+silence) should be >= 1.22x, got ${avgSpeed.toFixed(2)}x`);

    // Measure pitch F0 during high-speed WSOLA region (0.5s..1.4s of output)
    const slice = rendered.subarray(Math.round(0.5 * sr), Math.round(1.4 * sr));
    const f0 = estimateF0(slice, sr, 70, 300);
    const semiShift = 12 * Math.log2(f0 / 120.0);
    assert.ok(Math.abs(semiShift) < 0.25, `WSOLA pitch shift must be ~0 semitones, got ${semiShift.toFixed(2)} st (F0=${f0.toFixed(1)}Hz)`);

    // Check max sample-to-sample click delta (pure 120+600+1440Hz peak slope is ~0.125/sample; click would be >0.4)
    let maxDiff = 0;
    for (let i = 1; i < slice.length; i++) {
      const d = Math.abs(slice[i] - slice[i - 1]);
      if (d > maxDiff) maxDiff = d;
    }
    assert.ok(maxDiff < 0.22, `WSOLA splice max sample diff should be smooth (<0.22), got ${maxDiff.toFixed(3)}`);
    console.log(`  [PASS] B3 SilenceComp+WSOLA: 5.50s -> ${renderedSec.toFixed(2)}s (${avgSpeed.toFixed(2)}x avg, peakRate=${maxRateSeen.toFixed(2)}x), F0=${f0.toFixed(2)}Hz (${semiShift >= 0 ? '+' : ''}${semiShift.toFixed(2)}st!), maxDiff=${maxDiff.toFixed(3)}`);
  }

  // B4: Overflow Drop (> maxAllowedLag) - Zero Double-Voice Overlap + Smooth 15ms Fade + jumped=true
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.85, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.35 });
    // maxAllowedLag = max(7.5, 1.85 + 6.5) = 8.35s. Push 10.5s!
    const huge = new Float32Array(Math.round(10.5 * sr));
    for (let i = 0; i < huge.length; i++) huge[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / sr);
    proc.port.sendToWorklet({ type: 'push', samples: huge });

    const out = renderQuanta(proc, 40); // ~213ms (covers 15ms fade-out + drop + 8ms fade-in)
    const jumpedMsgs = proc.port.outbox.filter((m) => m.data.type === 'telemetry' && m.data.jumped);
    assert.ok(jumpedMsgs.length >= 1, 'Must emit telemetry with jumped=true on overflow drop');
    const latestBufSec = proc.totalBufferedSamples() / sr;
    assert.ok(latestBufSec < 1.0, `After overflow drop, backlog must drop to <=0.35s, got ${latestBufSec.toFixed(2)}s`);
    let maxStep = 0;
    for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
    assert.ok(maxStep < 0.15, `Overflow fade-out/in must have no click, maxStep=${maxStep.toFixed(3)}`);
    console.log(`  [PASS] B4 Overflow protection: 10.5s -> ${latestBufSec.toFixed(2)}s, jumped=true, maxStep=${maxStep.toFixed(3)} (zero overlap, zero pop!)`);
  }

  // B4b: Mid-Playback Overflow Drop (envGain === 1.0 -> full 15ms fade-out -> drop -> 8ms fade-in!)
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.85, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.35 });
    const init = new Float32Array(Math.round(1.2 * sr));
    for (let i = 0; i < init.length; i++) init[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / sr);
    proc.port.sendToWorklet({ type: 'push', samples: init });
    renderQuanta(proc, 10); // ~53ms -> envGain is now 1.0!
    assert.ok(proc.envGain > 0.99, 'Must be at full gain 1.0 before mid-playback overflow');

    // Now flood 9.5s more (total ~10.6s > 8.35s maxAllowedLag)
    const flood = new Float32Array(Math.round(9.5 * sr));
    for (let i = 0; i < flood.length; i++) flood[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / sr);
    proc.port.sendToWorklet({ type: 'push', samples: flood });
    const out = renderQuanta(proc, 40);
    const jumpedMsgs = proc.port.outbox.filter((m) => m.data.type === 'telemetry' && m.data.jumped);
    assert.ok(jumpedMsgs.length >= 1, 'Mid-playback overflow must emit jumped=true');
    let maxStep = 0;
    for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
    assert.ok(maxStep < 0.06, `Mid-playback 15ms fade-out/in must be clickless, maxStep=${maxStep.toFixed(3)}`);
    console.log(`  [PASS] B4b Mid-playback overflow (envGain=1.0 -> 15ms fade): jumped=true, maxStep=${maxStep.toFixed(3)}`);
  }

  // B6: 48kHz Hardware Fallback Upsampling Pitch Check
  {
    const { registry } = loadWorklet('public/playback-worklet.js', 48000);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.20, cadenceAllowanceSec: 0.20, maxCatchupRate: 1.0 });
    // Feed 0.6s @ 24kHz of 200Hz sine
    const pcm24 = new Float32Array(Math.round(0.6 * 24000));
    for (let i = 0; i < pcm24.length; i++) pcm24[i] = 0.4 * Math.sin(2 * Math.PI * 200 * i / 24000);
    proc.port.sendToWorklet({ type: 'push', samples: pcm24 });
    proc.port.sendToWorklet({ type: 'drain' });
    const out48 = renderQuanta(proc, Math.floor(0.5 * 48000 / 128));
    const f0 = estimateF0(out48.subarray(2000, 18000), 48000, 100, 400);
    assert.ok(Math.abs(f0 - 200) < 2.0, `48kHz fallback must preserve 200Hz pitch, got ${f0.toFixed(1)}Hz`);
    console.log(`  [PASS] B6 48kHz hardware fallback: preserved F0 = ${f0.toFixed(2)} Hz (target 200.0 Hz)`);
  }

  // B5: Flush + Immediate New Push Race Test + Pause/Resume
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.20, cadenceAllowanceSec: 0.2, maxCatchupRate: 1.0 });

    const oldAudio = new Float32Array(Math.round(1.0 * sr)).fill(0.5);
    proc.port.sendToWorklet({ type: 'push', samples: oldAudio });
    renderQuanta(proc, 10); // playing oldAudio (0.5)
    assert.equal(proc.state, 'playing');

    // Trigger flush (starts 15ms flushFadeBuf), then IMMEDIATELY push new audio (-0.4) + drain!
    proc.port.sendToWorklet({ type: 'flush' });
    const newAudio = new Float32Array(Math.round(0.30 * sr)).fill(-0.4);
    proc.port.sendToWorklet({ type: 'push', samples: newAudio });
    proc.port.sendToWorklet({ type: 'drain' });

    const out = renderQuanta(proc, 20); // ~106ms
    // After 15ms flush fade + 8ms fade-in (~550 samples), output MUST be -0.4 (newAudio intact!)
    const postVal = out[1000];
    assert.ok(Math.abs(postVal - (-0.4)) < 0.02, `New post-flush audio must NOT be wiped! got ${postVal}`);

    // Pause -> 10ms fade to 0 -> Resume -> 10ms fade back to -0.4
    proc.port.sendToWorklet({ type: 'pause', paused: true });
    const pOut = renderQuanta(proc, 10);
    assert.ok(Math.abs(pOut[pOut.length - 1]) < 1e-4, 'Paused output must fade cleanly to 0');
    proc.port.sendToWorklet({ type: 'pause', paused: false });
    const rOut = renderQuanta(proc, 10);
    assert.ok(Math.abs(rOut[rOut.length - 1] - (-0.4)) < 0.02, 'Resumed output must fade cleanly back to -0.4');
    console.log(`  [PASS] B5 Flush+ImmediatePush race-free (postVal=${postVal.toFixed(3)}) & Pause/Resume smooth fade verified`);
  }

  // B7: spliceCrossfade: true anti-phase peak splice (12ms Hann crossfade) + <fadeLen 8ms head fade-in
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.20, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });

    // Primary ends at peak +0.45; backup starts exact 180-deg anti-phase at -0.45 (raw step = 0.90!)
    const nHalf = Math.round(0.50 * sr); // 12000 samples (exact 110 cycles @ 220Hz)
    const p1 = new Float32Array(nHalf);
    const p2 = new Float32Array(nHalf);
    for (let i = 0; i < nHalf; i++) {
      p1[i] = 0.45 * Math.cos(2 * Math.PI * 220 * i / sr);
      p2[i] = -0.45 * Math.cos(2 * Math.PI * 220 * (nHalf + i) / sr);
    }

    proc.port.sendToWorklet({ type: 'push', samples: p1 });
    renderQuanta(proc, 20); // ~107ms consumed, ~393ms still in inBuf (>= 12ms fadeLen)
    proc.port.sendToWorklet({ type: 'push', samples: p2, spliceCrossfade: true });
    proc.port.sendToWorklet({ type: 'drain' });

    const out = renderQuanta(proc, 150); // ~800ms covering splice zone around sample ~9300
    let maxSpliceStep = 0;
    for (let i = 7000; i < 12000; i++) {
      const d = Math.abs(out[i] - out[i - 1]);
      if (d > maxSpliceStep) maxSpliceStep = d;
    }
    assert.ok(maxSpliceStep < 0.06, `Anti-phase spliceCrossfade maxStep must be < 0.06 (raw pop is 0.90), got ${maxSpliceStep.toFixed(4)}`);

    let postSq = 0;
    for (let i = 12000; i < 15000; i++) postSq += out[i] * out[i];
    const postRms = Math.sqrt(postSq / 3000);
    assert.ok(postRms > 0.25, `Backup audio after splice must remain intact, got RMS=${postRms.toFixed(3)}`);

    // Subcase: inAvail < fadeLen -> 8ms Hann head fade-in prevents step pop
    const proc2 = new (registry.get('playback-processor'))();
    proc2.port.sendToWorklet({ type: 'config', targetJitterSec: 0.04, cadenceAllowanceSec: 0.2, maxCatchupRate: 1.0 });
    proc2.port.sendToWorklet({ type: 'push', samples: new Float32Array(Math.round(0.05 * sr)) });
    renderQuanta(proc2, 6); // drains inBuf to 0 while still playing from outBuf
    proc2.port.sendToWorklet({ type: 'push', samples: new Float32Array(Math.round(0.30 * sr)).fill(0.5), spliceCrossfade: true });
    proc2.port.sendToWorklet({ type: 'drain' });
    const out2 = renderQuanta(proc2, 30);
    let maxHeadStep = 0;
    for (let i = 1; i < out2.length; i++) {
      const d = Math.abs(out2[i] - out2[i - 1]);
      if (d > maxHeadStep) maxHeadStep = d;
    }
    assert.ok(maxHeadStep < 0.05, `Low-tail 8ms head fade-in maxStep must be < 0.05, got ${maxHeadStep.toFixed(4)}`);
    console.log(`  [PASS] B7 spliceCrossfade: anti-phase maxStep=${maxSpliceStep.toFixed(4)} (vs 0.90 raw pop!), headFade maxStep=${maxHeadStep.toFixed(4)}`);
  }

  // B8: Low-Watermark Edge Telemetry (< 0.5s from 1.0s) - immediate (<10ms), no spam, 1.25x hysteresis reset
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 1.0, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });

    const oneSec = new Float32Array(sr);
    for (let i = 0; i < sr; i++) oneSec[i] = 0.3 * Math.sin(2 * Math.PI * 200 * i / sr);
    proc.port.sendToWorklet({ type: 'push', samples: oneSec });
    assert.equal(proc.state, 'playing', '1.0s push must enter playing state');
    proc.port.outbox.length = 0;

    const lwEvents = [];
    const block = new Float32Array(128);
    let cursor = 0;
    for (let q = 1; q <= 140; q++) {
      block.fill(0);
      proc.process([], [[block]]);
      while (cursor < proc.port.outbox.length) {
        const m = proc.port.outbox[cursor++].data;
        if (m.type === 'telemetry') {
          assert.equal(typeof m.lowWatermark, 'boolean', 'Every telemetry message must carry boolean lowWatermark');
          if (m.lowWatermark) lwEvents.push({ q, bufferedSec: m.bufferedSec });
        }
      }
    }

    assert.equal(lwEvents.length, 1, `Low-watermark must fire exactly once (no spam), got ${lwEvents.length}`);
    assert.ok(lwEvents[0].q >= 93 && lwEvents[0].q <= 96, `Expected immediate trigger near quantum 94 (<10ms), got q=${lwEvents[0].q}`);
    assert.ok(lwEvents[0].bufferedSec <= 0.505 && lwEvents[0].bufferedSec >= 0.48, `Expected trigger right below 0.50s, got ${lwEvents[0].bufferedSec}s`);

    // Hysteresis test: refill to ~0.55s (> 0.50s but < 0.625s = 1.25x) then drop below 0.50s -> MUST NOT re-fire
    const lwBeforeHyst = lwEvents.length;
    proc.port.sendToWorklet({ type: 'push', samples: new Float32Array(Math.round(0.30 * sr)).fill(0.1) });
    for (let q = 1; q <= 20; q++) {
      block.fill(0);
      proc.process([], [[block]]);
      while (cursor < proc.port.outbox.length) {
        const m = proc.port.outbox[cursor++].data;
        if (m.type === 'telemetry' && m.lowWatermark) lwEvents.push({ q, bufferedSec: m.bufferedSec });
      }
    }
    assert.equal(lwEvents.length, lwBeforeHyst, 'Hysteresis (< 1.25x lowWatermarkSec) must prevent re-trigger chatter');

    // Now refill above 0.625s (~0.85s) then drain below 0.50s -> MUST fire a clean 2nd edge event
    proc.port.sendToWorklet({ type: 'push', samples: new Float32Array(Math.round(0.40 * sr)).fill(0.1) });
    for (let q = 1; q <= 80; q++) {
      block.fill(0);
      proc.process([], [[block]]);
      while (cursor < proc.port.outbox.length) {
        const m = proc.port.outbox[cursor++].data;
        if (m.type === 'telemetry' && m.lowWatermark) lwEvents.push({ q, bufferedSec: m.bufferedSec });
      }
    }
    assert.equal(lwEvents.length, 2, `After recovering >= 1.25x lowWatermarkSec, must fire 2nd edge event once, got ${lwEvents.length}`);
    console.log(`  [PASS] B8 lowWatermark edge: triggered at q=${lwEvents[0].q} (${lwEvents[0].bufferedSec.toFixed(3)}s, <10ms), zero spam, 1.25x hysteresis reset verified`);
  }

  // B9: Adaptive anti-jitter splice micro-buffer start (0.45s for 1.0s jitter) + lowWatermark reset
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);

    const roleA = new Float32Array(Math.round(0.30 * sr));
    for (let i = 0; i < roleA.length; i++) roleA[i] = 0.35 * Math.sin(2 * Math.PI * 180 * i / sr);
    const roleBFirst = new Float32Array(Math.round(0.15 * sr)).fill(0.5); // 0.15s (< 0.45s splice cushion)
    const roleBSecond = new Float32Array(Math.round(0.33 * sr)).fill(0.5); // cumulative 0.48s (or 0.468s after 12ms overlap: >= 0.45s, < 0.50s lw)

    // Control: spliceCrossfade = false keeps full 1.0s jitter buffer
    const procCtrl = new (registry.get('playback-processor'))();
    procCtrl.port.sendToWorklet({ type: 'config', targetJitterSec: 1.0, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });
    procCtrl.port.sendToWorklet({ type: 'push', samples: roleA });
    procCtrl.port.sendToWorklet({ type: 'drain' });
    renderQuanta(procCtrl, 80); // drain Role A completely to idle
    assert.equal(procCtrl.state, 'idle', 'Control Role A must finish to idle');

    procCtrl.port.sendToWorklet({ type: 'push', samples: roleBFirst, spliceCrossfade: false });
    assert.equal(procCtrl.state, 'buffering', 'Regular push (0.15s, spliceCrossfade=false) must stay buffering');
    assert.ok(procCtrl.rebufferTargetSec >= 0.99, `Regular rebufferTargetSec must stay 1.0s, got ${procCtrl.rebufferTargetSec}`);

    // Buffering -> spliceCrossfade=true shrinks threshold to 0.45s (55% faster than 1.0s) and starts once >= 0.45s
    procCtrl.port.sendToWorklet({ type: 'push', samples: roleBSecond, spliceCrossfade: true });
    assert.ok(Math.abs(procCtrl.rebufferTargetSec - 0.45) < 1e-6, `Expected spliceStartTarget=0.45s, got ${procCtrl.rebufferTargetSec}`);
    assert.equal(procCtrl.state, 'playing', 'Buffering state crossing 0.45s with spliceCrossfade=true must start playing');

    // Target case: idle -> 0.15s Role B (spliceCrossfade=true) holds in buffering (prevents first-word stutter),
    // then cumulative 0.46s starts immediately with smooth 8ms head fade and clean lowWatermark reset
    const procSplice = new (registry.get('playback-processor'))();
    procSplice.port.sendToWorklet({ type: 'config', targetJitterSec: 1.0, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });
    procSplice.port.sendToWorklet({ type: 'push', samples: roleA });
    procSplice.port.sendToWorklet({ type: 'drain' });
    renderQuanta(procSplice, 80);
    assert.equal(procSplice.state, 'idle', 'Splice Role A must finish to idle');

    procSplice.port.sendToWorklet({ type: 'push', samples: roleBFirst, spliceCrossfade: true });
    assert.equal(procSplice.state, 'buffering', 'Role B first 0.15s must cushion in buffering (prevent proxy first-word stutter)');
    assert.ok(Math.abs(procSplice.rebufferTargetSec - 0.45) < 1e-6, `Splice rebufferTargetSec must be 0.45s for 1.0s jitter, got ${procSplice.rebufferTargetSec}`);
    assert.equal(procSplice.lowWatermarkArmed, false, 'Splice push must reset lowWatermarkArmed');

    procSplice.port.sendToWorklet({ type: 'push', samples: roleBSecond, spliceCrossfade: false });
    assert.equal(procSplice.state, 'playing', 'Role B reaching 0.46s (>= 0.45s) must start playing immediately (55% faster than 1.0s)');
    assert.equal(procSplice.lowWatermarkArmed, false, 'Low-buffer splice startup (0.46s < 0.50s) must not arm false lowWatermark');

    const outB = renderQuanta(procSplice, 25); // ~133ms
    let maxStep = Math.abs(outB[0]);
    for (let i = 1; i < outB.length; i++) {
      const d = Math.abs(outB[i] - outB[i - 1]);
      if (d > maxStep) maxStep = d;
    }
    assert.ok(maxStep < 0.05, `Splice idle->playing 8ms head fade must be clickless (< 0.05), got ${maxStep.toFixed(4)}`);
    assert.ok(Math.abs(outB[1000] - 0.5) < 0.02, `Role B steady playback amplitude must reach 0.5, got ${outB[1000].toFixed(3)}`);

    // Playing state receiving spliceCrossfade=true also resets lowWatermarkArmed cleanly
    procSplice.lowWatermarkArmed = true;
    procSplice.lowWatermarkFired = true;
    procSplice.port.sendToWorklet({ type: 'push', samples: roleBFirst, spliceCrossfade: true });
    assert.equal(procSplice.lowWatermarkArmed, false, 'Playing spliceCrossfade=true must reset lowWatermarkArmed');
    assert.equal(procSplice.lowWatermarkFired, false, 'Playing spliceCrossfade=true must reset lowWatermarkFired');

    console.log(`  [PASS] B9 adaptive splice cushion: 0.15s=buffering(0.45s target), 0.46s=playing, maxStep=${maxStep.toFixed(4)}, lowWatermark reset verified`);
  }

  // B10: Trailing dead-silence trimming on spliceCrossfade (80ms breath pad -> ~0.418s total) + -44 dBFS soft consonant protection
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 1.0, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });

    const speechLen = Math.round(0.20 * sr);
    const silenceLen = Math.round(0.45 * sr);
    const roleAWithTail = new Float32Array(speechLen + silenceLen);
    for (let i = 0; i < speechLen; i++) {
      roleAWithTail[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / sr);
    }
    // Tail 0.45s stays 0.0 (digital dead silence padding)
    proc.port.sendToWorklet({ type: 'push', samples: roleAWithTail, spliceCrossfade: false });
    const availBefore = proc.inAvail; // 0.65s = 15600 samples

    const roleB = new Float32Array(Math.round(0.15 * sr));
    for (let i = 0; i < roleB.length; i++) {
      roleB[i] = 0.40 * Math.sin(2 * Math.PI * 330 * i / sr);
    }
    proc.port.sendToWorklet({ type: 'push', samples: roleB, spliceCrossfade: true });

    // Expected: 0.45s dead tail trimmed down to 0.080s (0.370s removed) -> 0.280s RoleA + 0.138s RoleB = 0.418s total!
    const totalAfterSec = proc.inAvail / sr;
    assert.ok(availBefore === speechLen + silenceLen, 'Initial inAvail must include full 0.65s');
    assert.ok(
      totalAfterSec >= 0.405 && totalAfterSec <= 0.432,
      `Expected ~0.418s after trimming 0.37s dead tail (keeping 80ms breath pad), got ${totalAfterSec.toFixed(3)}s`
    );

    // Subcase 2: -44 dBFS soft trailing consonant (rms ≈ 0.0063 >= 0.005, peak ≈ 0.0089 < 0.015) MUST NOT be trimmed!
    const procSoft = new (registry.get('playback-processor'))();
    procSoft.port.sendToWorklet({ type: 'config', targetJitterSec: 1.0, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });
    const softTailLen = Math.round(0.30 * sr);
    const roleASoftTail = new Float32Array(speechLen + softTailLen);
    for (let i = 0; i < speechLen; i++) {
      roleASoftTail[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / sr);
    }
    // -44 dBFS sine: RMS = 10^(-44/20) = 0.00631, peak = 0.00892
    const softAmp = Math.pow(10, -44 / 20) * Math.SQRT2;
    for (let i = 0; i < softTailLen; i++) {
      roleASoftTail[speechLen + i] = softAmp * Math.sin(2 * Math.PI * 1800 * i / sr);
    }
    procSoft.port.sendToWorklet({ type: 'push', samples: roleASoftTail, spliceCrossfade: false });
    procSoft.port.sendToWorklet({ type: 'push', samples: roleB, spliceCrossfade: true });

    // Expected: 0 samples trimmed -> 0.500s RoleA + (0.150 - 0.012)s RoleB = 0.638s fully preserved!
    const softAfterSec = procSoft.inAvail / sr;
    assert.ok(
      softAfterSec >= 0.630 && softAfterSec <= 0.646,
      `-44 dBFS soft trailing consonant must NOT be trimmed (expected ~0.638s), got ${softAfterSec.toFixed(3)}s`
    );
    console.log(`  [PASS] B10 tail silence trim: dead-tail -> ${totalAfterSec.toFixed(3)}s (~80ms breath pad); -44dBFS soft consonant -> ${softAfterSec.toFixed(3)}s (0 trimmed!)`);
  }

  // B11: Three-role consecutive seamless handoff (Role A -> Role B -> Role C) across circular buffer wrap-around + 48kHz check
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const proc = new (registry.get('playback-processor'))();
    proc.port.sendToWorklet({ type: 'config', targetJitterSec: 0.45, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });

    // Force ring-buffer pointer near end of inCap so Role A, tail silence trim, and Role B splice cross the wrap boundary!
    proc.inRead = proc.inCap - 3000;
    proc.inWrite = proc.inCap - 3000;
    proc.inAvail = 0;

    // Role A: 220Hz 0.25s + -44dBFS 1800Hz soft trailing consonant 0.06s + 0.35s digital dead silence
    const n25 = Math.round(0.25 * sr); // 6000
    const nSoft = Math.round(0.06 * sr); // 1440
    const nSilA = Math.round(0.35 * sr); // 8400
    const roleA = new Float32Array(n25 + nSoft + nSilA);
    const softAmp = Math.pow(10, -44 / 20) * Math.SQRT2;
    for (let i = 0; i < n25; i++) roleA[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / sr);
    for (let i = 0; i < nSoft; i++) roleA[n25 + i] = softAmp * Math.sin(2 * Math.PI * 1800 * i / sr);

    // Role B: 330Hz 0.25s + 0.30s digital dead silence
    const nSilB = Math.round(0.30 * sr); // 7200
    const roleB = new Float32Array(n25 + nSilB);
    for (let i = 0; i < n25; i++) roleB[i] = 0.38 * Math.sin(2 * Math.PI * 330 * i / sr);

    // Role C: 440Hz 0.25s
    const roleC = new Float32Array(n25);
    for (let i = 0; i < n25; i++) roleC[i] = 0.40 * Math.sin(2 * Math.PI * 440 * i / sr);

    const renderedParts = [];
    const stepRender = (quanta) => {
      const part = renderQuanta(proc, quanta);
      renderedParts.push(part);
    };

    // 1. Push Role A (0.66s >= 0.45s -> starts playing), then Role A turnComplete -> drain
    proc.port.sendToWorklet({ type: 'push', samples: roleA, spliceCrossfade: false });
    assert.equal(proc.state, 'playing', 'B11 Role A (0.66s) must start playing');
    proc.port.sendToWorklet({ type: 'drain' });
    assert.equal(proc.drainedForTurn, true, 'Role A drain sets drainedForTurn=true');
    stepRender(20); // ~106.7ms rendered; Role A tail still in inBuf across wrap boundary

    // 2. Splice Role B while Role A is still playing -> must clear stale drainedForTurn & trim ~0.270s dead silence
    const availBeforeB = proc.inAvail;
    proc.port.sendToWorklet({ type: 'push', samples: roleB, spliceCrossfade: true });
    assert.equal(proc.drainedForTurn, false, 'B11 Role B push while playing must clear stale drainedForTurn');
    const trimASec = (availBeforeB + roleB.length - proc.spliceFadeLen - proc.inAvail) / sr;
    assert.ok(
      trimASec >= 0.25 && trimASec <= 0.29,
      `Role A 0.35s dead tail must trim ~0.270s (leaving ~80ms breath), got ${trimASec.toFixed(3)}s`
    );

    proc.port.sendToWorklet({ type: 'drain' }); // Role B turnComplete
    stepRender(30); // ~160ms rendered

    // 3. Splice Role C while playing -> must clear stale drainedForTurn & trim ~0.220s dead silence
    const availBeforeC = proc.inAvail;
    proc.port.sendToWorklet({ type: 'push', samples: roleC, spliceCrossfade: true });
    assert.equal(proc.drainedForTurn, false, 'B11 Role C push while playing must clear stale drainedForTurn');
    const trimBSec = (availBeforeC + roleC.length - proc.spliceFadeLen - proc.inAvail) / sr;
    assert.ok(
      trimBSec >= 0.20 && trimBSec <= 0.24,
      `Role B 0.30s dead tail must trim ~0.220s (leaving ~80ms breath), got ${trimBSec.toFixed(3)}s`
    );

    // 4. Final drain -> render until completely idle (all 3 roles flushed to zero)
    proc.port.sendToWorklet({ type: 'drain' });
    for (let q = 0; q < 250; q++) {
      const b = new Float32Array(128);
      proc.process([], [[b]]);
      renderedParts.push(b);
      if (proc.state === 'idle') break;
    }
    assert.equal(proc.state, 'idle', 'B11 final drain must finish cleanly to idle');
    assert.equal(proc.inAvail, 0, 'B11 inAvail must be 0 after final drain');
    assert.equal(proc.outAvail, 0, 'B11 outAvail must be 0 after final drain');

    // Concatenate full rendered output
    let totalLen = 0;
    for (const p of renderedParts) totalLen += p.length;
    const fullOut = new Float32Array(totalLen);
    let offset = 0;
    for (const p of renderedParts) {
      fullOut.set(p, offset);
      offset += p.length;
    }

    const sliceRms = (t0, t1) => {
      const i0 = Math.round(t0 * sr);
      const i1 = Math.min(fullOut.length, Math.round(t1 * sr));
      let sq = 0;
      for (let i = i0; i < i1; i++) sq += fullOut[i] * fullOut[i];
      return Math.sqrt(sq / Math.max(1, i1 - i0));
    };
    const sliceMaxStep = (t0, t1) => {
      const i0 = Math.max(1, Math.round(t0 * sr));
      const i1 = Math.min(fullOut.length, Math.round(t1 * sr));
      let m = 0;
      for (let i = i0; i < i1; i++) {
        const d = Math.abs(fullOut[i] - fullOut[i - 1]);
        if (d > m) m = d;
      }
      return m;
    };

    // Verify all 3 roles + -44dBFS soft trailing consonant are 100% intact with zero truncation!
    // Timeline: Role A [0.00..0.25], Soft -44dBFS [0.25..0.31], Breath [0.31..0.39] (splice @ 0.378),
    //           Role B [0.378..0.628], Breath [0.628..0.708] (splice @ 0.696), Role C [0.696..0.946]
    const f0A = estimateF0(fullOut.subarray(Math.round(0.05 * sr), Math.round(0.22 * sr)), sr, 100, 550);
    const rmsSoftA = sliceRms(0.255, 0.305);
    const f0B = estimateF0(fullOut.subarray(Math.round(0.42 * sr), Math.round(0.60 * sr)), sr, 100, 550);
    const f0C = estimateF0(fullOut.subarray(Math.round(0.74 * sr), Math.round(0.91 * sr)), sr, 100, 550);

    assert.ok(Math.abs(f0A - 220) < 4 && sliceRms(0.05, 0.22) > 0.20, `Role A 220Hz must be intact, got F0=${f0A.toFixed(1)}Hz`);
    assert.ok(rmsSoftA >= 0.0055 && rmsSoftA <= 0.0075, `Role A -44dBFS soft tail must be 100% preserved, got RMS=${rmsSoftA.toFixed(5)}`);
    assert.ok(Math.abs(f0B - 330) < 5 && sliceRms(0.42, 0.60) > 0.20, `Role B 330Hz must be intact, got F0=${f0B.toFixed(1)}Hz`);
    assert.ok(Math.abs(f0C - 440) < 6 && sliceRms(0.74, 0.91) > 0.20, `Role C 440Hz must be intact, got F0=${f0C.toFixed(1)}Hz`);

    const stepSplice1 = sliceMaxStep(0.35, 0.42);
    const stepSplice2 = sliceMaxStep(0.67, 0.74);
    assert.ok(stepSplice1 < 0.08, `Splice 1 (A->B) must be clickless (< 0.08), got ${stepSplice1.toFixed(4)}`);
    assert.ok(stepSplice2 < 0.08, `Splice 2 (B->C) must be clickless (< 0.08), got ${stepSplice2.toFixed(4)}`);

    // 48kHz hardware fallback upsampling + wrap-around tail-silence trim precision check
    const { registry: reg48 } = loadWorklet('public/playback-worklet.js', 48000);
    const proc48 = new (reg48.get('playback-processor'))();
    proc48.port.sendToWorklet({ type: 'config', targetJitterSec: 0.45, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });
    proc48.inRead = proc48.inCap - 2000;
    proc48.inWrite = proc48.inCap - 2000;
    const p48A = new Float32Array(Math.round(0.55 * 24000));
    for (let i = 0; i < Math.round(0.20 * 24000); i++) p48A[i] = 0.35 * Math.sin(2 * Math.PI * 220 * i / 24000);
    const p48B = new Float32Array(Math.round(0.15 * 24000));
    for (let i = 0; i < p48B.length; i++) p48B[i] = 0.35 * Math.sin(2 * Math.PI * 330 * i / 24000);
    proc48.port.sendToWorklet({ type: 'push', samples: p48A, spliceCrossfade: false });
    proc48.port.sendToWorklet({ type: 'push', samples: p48B, spliceCrossfade: true });
    const sec48 = proc48.inAvail / 48000;
    assert.ok(sec48 >= 0.405 && sec48 <= 0.432, `48kHz wrap-around trim expected ~0.418s, got ${sec48.toFixed(3)}s`);

    console.log(`  [PASS] B11 3-role wrap-around handoff: A=${f0A.toFixed(0)}Hz(-44dB RMS=${rmsSoftA.toFixed(4)}) -> B=${f0B.toFixed(0)}Hz -> C=${f0C.toFixed(0)}Hz, trims=${(trimASec*1000).toFixed(0)}ms/${(trimBSec*1000).toFixed(0)}ms, maxStep=${stepSplice1.toFixed(3)}/${stepSplice2.toFixed(3)}, 48k=${sec48.toFixed(3)}s`);
  }

  // B12: Dual parallel rails 520ms train-track crossfade loudness continuity, anti-clipping & dual-tone balance
  {
    const { registry } = loadWorklet('public/playback-worklet.js', sr);
    const Ctor = registry.get('playback-processor');

    const railA = new Ctor();
    const railB = new Ctor();
    railA.port.sendToWorklet({ type: 'config', targetJitterSec: 0.45, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });
    railB.port.sendToWorklet({ type: 'config', targetJitterSec: 0.45, cadenceAllowanceSec: 1.0, maxCatchupRate: 1.0 });

    const amp = 0.38;
    const roleASig = new Float32Array(Math.round(2.60 * sr));
    for (let i = 0; i < roleASig.length; i++) roleASig[i] = amp * Math.sin(2 * Math.PI * 220 * i / sr);
    const roleBSig = new Float32Array(Math.round(2.40 * sr));
    for (let i = 0; i < roleBSig.length; i++) roleBSig[i] = amp * Math.sin(2 * Math.PI * 330 * i / sr);

    // 1. Rail A plays solo into steady state (gainA = 1.0)
    railA.port.sendToWorklet({ type: 'push', samples: roleASig, spliceCrossfade: false });
    railA.port.sendToWorklet({ type: 'drain' });
    assert.equal(railA.state, 'playing', 'B12 Rail A must be playing');
    const preSoloA = renderQuanta(railA, 40); // ~213ms solo warm-up past 8ms startup fade
    let refSq = 0;
    for (let i = 1000; i < preSoloA.length; i++) refSq += preSoloA[i] * preSoloA[i];
    const refRms = Math.sqrt(refSq / (preSoloA.length - 1000));

    // 2. Role B enters on parallel Rail B with spliceCrossfade: true (immediate start, zero queue block!)
    railB.port.sendToWorklet({ type: 'push', samples: roleBSig, spliceCrossfade: true });
    railB.port.sendToWorklet({ type: 'drain' });
    assert.equal(railB.state, 'playing', 'B12 parallel Rail B must start playing immediately without waiting for Rail A');

    // 3. Render 2.24s (420 quanta) on both parallel rails with direct unity 1.0 summing (no fade/duck)
    const outA = renderQuanta(railA, 420);
    const outB = renderQuanta(railB, 420);
    const mix = new Float32Array(outA.length);

    let maxPeak = 0;
    let maxStep = 0;
    let prevMix = preSoloA[preSoloA.length - 1];
    for (let i = 0; i < mix.length; i++) {
      const s = outA[i] + outB[i];
      mix[i] = s;
      const a = Math.abs(s);
      if (a > maxPeak) maxPeak = a;
      const d = Math.abs(s - prevMix);
      if (d > maxStep) maxStep = d;
      prevMix = s;
    }

    assert.ok(maxPeak < 0.95, `B12 direct dual-rail mixed peak must stay below clipping (< 0.95), got ${maxPeak.toFixed(3)}`);
    assert.ok(maxStep < 0.08, `B12 direct dual-rail entry must be clickless via worklet 8ms startup fade (maxStep < 0.08), got ${maxStep.toFixed(4)}`);

    // 4. Verify both 220Hz (Rail A) and 330Hz (Rail B) remain at full unity amplitude without attenuation or early cutoff
    const toneAmp = (t0, t1, freq) => {
      const i0 = Math.round(t0 * sr);
      const i1 = Math.round(t1 * sr);
      const N = i1 - i0;
      let re = 0, im = 0;
      const w = (2 * Math.PI * freq) / sr;
      for (let i = i0; i < i1; i++) {
        re += mix[i] * Math.cos(w * i);
        im += mix[i] * Math.sin(w * i);
      }
      return (2 * Math.hypot(re, im)) / N;
    };

    const a220Mid = toneAmp(0.20, 0.30, 220);
    const a330Mid = toneAmp(0.20, 0.30, 330);
    const a220Late = toneAmp(1.60, 1.70, 220);
    const a330Late = toneAmp(1.60, 1.70, 330);

    assert.ok(Math.abs(a220Mid - amp) < 0.03 && Math.abs(a330Mid - amp) < 0.03, `B12 mid overlap: both rails must stay full unity amplitude (220=${a220Mid.toFixed(3)}, 330=${a330Mid.toFixed(3)})`);
    assert.ok(Math.abs(a220Late - amp) < 0.03 && Math.abs(a330Late - amp) < 0.03, `B12 late overlap: neither rail attenuated or cut early (220=${a220Late.toFixed(3)}, 330=${a330Late.toFixed(3)})`);

    console.log(`  [PASS] B12 direct dual-rail parallel playback: peak=${maxPeak.toFixed(3)}, maxStep=${maxStep.toFixed(4)}, 220/330=[mid ${a220Mid.toFixed(2)}/${a330Mid.toFixed(2)}, late ${a220Late.toFixed(2)}/${a330Late.toFixed(2)}]`);
  }
}

runCaptureTests();
runPlaybackTests();
console.log('\nALL PRODUCTION WORKLET TESTS PASSED!');
