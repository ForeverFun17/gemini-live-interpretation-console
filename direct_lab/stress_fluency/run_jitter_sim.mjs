import { createAppSandbox } from './harness.mjs';

/**
 * 60-second Cross-Border Weak-Network Jitter Simulation across all 5 targetJitterSec presets.
 * Quantifies:
 *  - Turn-start buffering overhead (ms)
 *  - Mid-sentence artificial re-buffering freeze count & duration (gaps > 200ms)
 *  - PlaybackRate step oscillation count (1.0x <-> 1.175x <-> 1.35x)
 *  - Dual-voice overlap count & seconds
 */
async function simulatePreset(jitterPreset, spikeMs = 450) {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey', initialJitterSec: String(jitterPreset) });
  await sb.advanceTime(20);
  const sp = sb.elements.startBtn.onclick();
  await sb.advanceTime(30);
  await sp;
  const ws = sb.getLatestWs();
  ws._serverOpen();
  await sb.advanceTime(10);
  ws._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  // Deterministic PRNG for reproducible weak-network cross-border jitter
  let seed = 20261129;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const turnStartOverheads = [];
  let midSentenceGaps = [];

  for (let turn = 0; turn < 10; turn++) {
    const isShort = turn % 3 === 0;
    const numChunks = isShort ? 3 : 20; // 0.6s vs 4.0s
    const startNodeIdx = sb.metrics.scheduledNodes.length;
    const firstChunkArrivalSec = sb.getPlayCtx().currentTime;

    for (let c = 0; c < numChunks; c++) {
      ws._serverMessage({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.20) } }] },
        },
      });
      let intervalMs = 150 + Math.floor(rand() * 60);
      if (!isShort && (c === 7 || c === 14)) intervalMs = spikeMs;
      await sb.advanceTime(intervalMs);
    }

    await sb.advanceTime(isShort ? 900 : 150);
    ws._serverMessage({ serverContent: { turnComplete: true } });
    await sb.advanceTime(20);

    const turnNodes = sb.metrics.scheduledNodes.slice(startNodeIdx);
    if (turnNodes.length > 0) {
      turnStartOverheads.push((turnNodes[0].start - firstChunkArrivalSec) * 1000);
      for (let i = 1; i < turnNodes.length; i++) {
        const gapMs = (turnNodes[i].start - turnNodes[i - 1].end) * 1000;
        if (gapMs > 100) {
          midSentenceGaps.push({ turn, chunk: i, gapMs: Math.round(gapMs) });
        }
      }
    }
    await sb.advanceTime(3000);
  }

  const all = sb.metrics.scheduledNodes;
  let rateSwitches = 0;
  for (let i = 1; i < all.length; i++) {
    if (Math.abs(all[i].rate - all[i - 1].rate) > 0.01) rateSwitches++;
  }
  const avgStartMs = Math.round(turnStartOverheads.reduce((a, b) => a + b, 0) / turnStartOverheads.length);
  const maxGapMs = midSentenceGaps.length ? Math.max(...midSentenceGaps.map((g) => g.gapMs)) : 0;
  const totalFreezeMs = midSentenceGaps.reduce((a, g) => a + g.gapMs, 0);

  return {
    preset: `${jitterPreset}s`,
    avgStartMs,
    freezeCount: midSentenceGaps.length,
    maxFreezeMs: maxGapMs,
    totalFreezeMs,
    rateSwitches,
  };
}

async function main() {
  console.log('=== Scenario A: Moderate Cross-Border Jitter (2x 450ms spikes/long turn) ===');
  const rowsA = [];
  for (const preset of [0.08, 0.45, 0.85, 1.5, 2.4]) {
    rowsA.push(await simulatePreset(preset, 450));
  }
  console.table(rowsA);

  console.log('\n=== Scenario B: Severe Cross-Border TCP Stall (2x 1600ms stalls/long turn -> Underrun Re-Buffer Amplification!) ===');
  const rowsB = [];
  for (const preset of [0.08, 0.45, 0.85, 1.5, 2.4]) {
    rowsB.push(await simulatePreset(preset, 1600));
  }
  console.table(rowsB);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
