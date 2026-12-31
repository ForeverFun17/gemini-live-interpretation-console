import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppSandbox } from './harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

const results = [];
function report(id, title, bugConfirmed, metrics) {
  results.push({ id, title, bugConfirmed, metrics });
  const tag = bugConfirmed ? '[BUG REPRODUCED]' : '[OK / NO BUG]';
  console.log(`${tag} ${id}: ${title}`);
  for (const [k, v] of Object.entries(metrics)) {
    console.log(`    ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
}

async function startAndHandshake(sb, opts = {}) {
  await sb.advanceTime(20); // allow loadConfig + checkNetwork to settle
  const startPromise = sb.elements.startBtn.onclick();
  await sb.advanceTime(opts.keyDelayMs ? opts.keyDelayMs + 30 : 30);
  await startPromise;
  const ws = sb.getLatestWs();
  ws._serverOpen();
  await sb.advanceTime(10);
  ws._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);
  return ws;
}

// ============================================================================
// T01: Framing Mismatch & End-to-End Latency Budget Audit
// ============================================================================
async function test01_FramingAndLatencyBudget() {
  const workletSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'capture-worklet.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');

  const chunkMatch = workletSrc.match(/this\.chunkSize\s*=\s*(\d+)/);
  const holdMatch = workletSrc.match(/this\.holdChunks\s*=\s*(\d+)/);
  const silenceMatch = appSrc.match(/SILENCE_FRAME_B64\s*=\s*bytesToB64\(new Int16Array\((\d+)\)/);

  const workletSamples = Number(chunkMatch[1]);
  const workletMs = (workletSamples / 16000) * 1000;
  const holdChunks = Number(holdMatch[1]);
  const silenceSamples = Number(silenceMatch[1]);
  const silenceMs = (silenceSamples / 16000) * 1000;

  // Measure actual cadence flush wait & silence boundary wait in balanced mode
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey' });
  const ws = await startAndHandshake(sb);
  ws.sentMessages.length = 0;

  // Speak 2 frames (128ms) in balanced mode -> should NOT flush yet (needs 3)
  sb.emitMicFrame(true, 0.3);
  await sb.advanceTime(64);
  sb.emitMicFrame(true, 0.3);
  await sb.advanceTime(64);
  const sentAfter2Frames = ws.sentMessages.length;

  // Wait 5 seconds with no new frames (or pause): does cadenceFlushTimer ever flush them?
  await sb.advanceTime(5000);
  const sentAfter5sWait = ws.sentMessages.length;

  // Check if cadenceFlushTimer is ever set in app.js
  const setCadenceTimerMatches = appSrc.match(/cadenceFlushTimer\s*=\s*setTimeout/g) || [];

  report('T01', 'Framing Mismatch (64ms vs 80ms) & Dead cadenceFlushTimer',
    workletMs !== silenceMs && setCadenceTimerMatches.length === 0 && sentAfter5sWait === 0,
    {
      workletChunkMs: `${workletMs}ms (${workletSamples} samples)`,
      silenceFrameMs: `${silenceMs}ms (${silenceSamples} samples)`,
      gateHoldPlusTailMs: `${(holdChunks + 3) * workletMs}ms (${holdChunks} hold + 3 tail chunks)`,
      sentAfter2Frames,
      sentAfter5sWait,
      cadenceFlushTimerSetCount: setCadenceTimerMatches.length,
    });
}

// ============================================================================
// T02: Mid-Stream Micro-Jitter Secondary Re-Buffering Freeze (The Anti-Smoothness Trap)
// ============================================================================
async function test02_MidStreamSecondaryRebufferFreeze() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey', initialJitterSec: '0.85' });
  const ws = await startAndHandshake(sb);
  const playCtx = sb.getPlayCtx();

  // Turn starts: send 5 chunks of 0.20s = 1.00s -> exceeds 0.85s -> drains immediately at t0
  for (let i = 0; i < 5; i++) {
    ws._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.20) } }] } } });
  }
  await sb.advanceTime(10);
  const initialNodes = sb.metrics.scheduledNodes.length;
  const firstBatchEndSec = sb.metrics.scheduledNodes[initialNodes - 1].end;

  // Scenario A: NEAR-MISS (0ms underrun! Audio STILL playing with 30ms left before end!)
  // Because app.js:1024 requires `nextTime > now + 0.04`, arriving at 30ms left triggers FULL re-buffer!
  const remainingSec = firstBatchEndSec - playCtx.currentTime;
  const advanceTo30msLeft = Math.max(0, (remainingSec - 0.030) * 1000);
  await sb.advanceTime(advanceTo30msLeft);

  const countBeforeNearMiss = sb.metrics.scheduledNodes.length;
  // Send next chunk (0.20s) while hardware STILL HAS 30ms of audio playing!
  ws._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.20) } }] } } });
  await sb.advanceTime(10);
  const scheduledImmediately = sb.metrics.scheduledNodes.length > countBeforeNearMiss;
  const badgeAfterNearMiss = sb.elements.jitterStateBadge.textContent;

  // Now simulate slow/tail arrival: 0.20s chunks arriving every 250ms until 0.85s is refilled (4 more chunks = 1000ms wall clock!)
  const freezeStartWallMs = sb.getNowMs();
  let resumedWallMs = null;
  for (let i = 0; i < 4; i++) {
    await sb.advanceTime(250);
    ws._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.20) } }] } } });
    if (resumedWallMs === null && sb.metrics.scheduledNodes.length > countBeforeNearMiss) {
      resumedWallMs = sb.getNowMs();
    }
  }
  const actualAudioGapSec = sb.metrics.scheduledNodes[countBeforeNearMiss].start - firstBatchEndSec;

  report('T02', 'Mid-Stream Near-Miss (30ms left) Triggers Artificial Secondary Re-Buffering Freeze',
    !scheduledImmediately && actualAudioGapSec >= 0.8,
    {
      hardwareRemainingWhenPacketArrivedMs: 30,
      scheduledImmediatelyOnArrival: scheduledImmediately,
      badgeState: badgeAfterNearMiss,
      artificialDeadSilenceGapSec: Number(actualAudioGapSec.toFixed(3)),
      wallClockFreezeMs: resumedWallMs - freezeStartWallMs,
    });
}

// ============================================================================
// T03: maxAllowedLag Hard-Drop Causes Simultaneous Dual-Voice Audio Overlap!
// ============================================================================
async function test03_MaxAllowedLagDualVoiceOverlap() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey', initialJitterSec: '0.85' });
  const ws = await startAndHandshake(sb);
  // balanced mode: cadenceAllowance=1.0, targetJitterSec=0.85 -> safeBaselineSec=1.85 -> maxAllowedLag=8.35s
  // Feed a fast burst of 12 seconds of PCM (30 chunks x 0.40s) arriving faster than realtime
  for (let i = 0; i < 30; i++) {
    ws._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.40) } }] } } });
    await sb.advanceTime(5);
  }

  // Compute simultaneous overlapping scheduled AudioBufferSourceNodes
  const nodes = sb.metrics.scheduledNodes.filter((n) => n.stoppedAt == null);
  let maxConcurrentVoices = 0;
  let totalOverlapSec = 0;
  let overlapPairs = 0;
  let jumpNodeRate = null;

  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const ovStart = Math.max(nodes[i].start, nodes[j].start);
      const ovEnd = Math.min(nodes[i].end, nodes[j].end);
      if (ovEnd - ovStart > 0.005) {
        overlapPairs++;
        totalOverlapSec += (ovEnd - ovStart);
        if (jumpNodeRate === null) jumpNodeRate = nodes[j].rate;
      }
    }
  }
  // Sweep line for max concurrent voices
  const events = [];
  for (const n of nodes) {
    events.push({ t: n.start, d: 1 }, { t: n.end, d: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.d - b.d);
  let cur = 0;
  for (const e of events) {
    cur += e.d;
    if (cur > maxConcurrentVoices) maxConcurrentVoices = cur;
  }

  report('T03', 'maxAllowedLag Jump Resets nextTime Without Stopping Old Nodes -> Dual-Voice Cacophony',
    maxConcurrentVoices >= 2 && overlapPairs > 0,
    {
      totalScheduledNodes: nodes.length,
      maxSimultaneousVoices: maxConcurrentVoices,
      overlappingNodePairs: overlapPairs,
      totalOverlapDurationSec: Number(totalOverlapSec.toFixed(2)),
      staleExcessLagRateUsedOnJumpNode: jumpNodeRate,
    });
}

// ============================================================================
// T04: Zero ws.bufferedAmount Backpressure Control -> Weak-Net Latency Avalanche
// ============================================================================
async function test04_UplinkBackpressureAvalanche() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey' });
  const ws = await startAndHandshake(sb);
  ws.sentMessages.length = 0;

  // Simulate congested cross-border proxy: only 16 KB/s (128 kbps) uplink throughput
  // Balanced mode generates ~43 KB/s (Base64+JSON of 16kHz Int16 PCM)
  sb.wsConfig.uplinkBytesPerSec = 16000;

  // Stream continuous speech for 15 seconds (234 frames x 64ms)
  for (let f = 0; f < 234; f++) {
    sb.emitMicFrame(true, 0.35);
    await sb.advanceTime(64);
  }
  ws._drainBuffer();
  const bufferedBytes = ws.bufferedAmount;
  const queuedAudioLatencySec = bufferedBytes / 16000;

  report('T04', 'Zero ws.bufferedAmount Backpressure Control -> Unbounded Uplink Latency Avalanche',
    bufferedBytes > 250000 && queuedAudioLatencySec > 15,
    {
      simulatedUplinkCapKbps: 128,
      speechDurationSec: 15.0,
      wsSentMessageCount: ws.sentMessages.length,
      wsBufferedAmountBytes: bufferedBytes,
      queuedStaleDrainLatencySec: Number(queuedAudioLatencySec.toFixed(1)),
    });
}

// ============================================================================
// T05: Continuous Speech & Noise-Gate-Off SILENCE_FRAME_B64 Starvation
// ============================================================================
async function test05_SilenceBoundaryStarvation() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey' });
  const ws = await startAndHandshake(sb);
  ws.sentMessages.length = 0;

  // Case A: Noise gate disabled (gateOpen is always true) for 10 seconds
  sb.elements.gateEnable.checked = false;
  sb.elements.gateEnable.onchange();
  for (let f = 0; f < 150; f++) {
    sb.emitMicFrame(true, 0.01); // quiet pause, but gate disabled => gateOpen=true
    await sb.advanceTime(64);
  }
  // Check if any 80ms silence frame (base64 length of 1280*2=2560 bytes -> 3416 chars) was sent
  const silenceB64Len = Buffer.alloc(1280 * 2).toString('base64').length;
  const silenceFramesWhenGateOff = ws.sentMessages.filter((m) => {
    const parsed = JSON.parse(m.data);
    return parsed.realtimeInput?.audio?.data?.length === silenceB64Len;
  }).length;

  // Case B: Gate enabled, continuous speech with short 128ms breaths (2 frames < 3 required)
  ws.sentMessages.length = 0;
  for (let cycle = 0; cycle < 5; cycle++) {
    for (let s = 0; s < 15; s++) { sb.emitMicFrame(true, 0.3); await sb.advanceTime(64); }
    for (let b = 0; b < 2; b++) { sb.emitMicFrame(false, 0.005); await sb.advanceTime(64); }
  }
  const silenceFramesOnShortBreaths = ws.sentMessages.filter((m) => {
    const parsed = JSON.parse(m.data);
    return parsed.realtimeInput?.audio?.data?.length === silenceB64Len;
  }).length;

  report('T05', 'SILENCE_FRAME_B64 Never Triggers When Gate Disabled or Continuous Speech (<448ms breaths)',
    silenceFramesWhenGateOff === 0 && silenceFramesOnShortBreaths === 0,
    {
      silenceFramesWhenGateOff,
      silenceFramesOnShortBreaths,
    });
}

// ============================================================================
// T06: Access-Code Auth + reconfigureSessionIfRunning() Empty-Key Split-Brain & Orphan WS
// ============================================================================
async function test06_ReconfigureEmptyKeyAndOrphanWs() {
  // User logs in via Access Code (ui.key is EMPTY!)
  const sb = createAppSandbox({
    initialKey: '',
    initialCode: '8888',
    requiresCode: true,
    serverApiKey: 'AIzaSyFROM_SERVER_KV',
    serverHfRelayUrl: 'https://my-vps.example.com',
  });
  const ws1 = await startAndHandshake(sb);
  const initialUrl = ws1.url;

  // 1) User switches Connection Route from 'hf' -> 'direct' mid-session!
  const directBtn = sb.elements.connModeGroup.querySelectorAll('.pill-btn')[1];
  directBtn.onclick();
  await sb.advanceTime(20);
  const ws2 = sb.getLatestWs();
  const urlAfterSwitchToDirect = ws2.url;
  const failedToSwitchEndpoint = urlAfterSwitchToDirect.includes('my-vps.example.com');

  // 2) Test missing `sock !== ws` guard in `sock.onmessage`:
  // Before ws1 finishes closing (or if ws1 had in-flight message while ws2 became active),
  // ws1 delivers audio & error!
  ws2._serverOpen();
  ws2._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  const sb2 = createAppSandbox({ initialKey: 'AIzaTestKey' });
  const oldSock = await startAndHandshake(sb2);
  // Switch target language -> triggers ws.close(1000,'reconfig') + connect() (newSock)
  sb2.elements.targetLang.value = 'ja';
  sb2.elements.targetLang.onchange();
  const newSock = sb2.getLatestWs();
  // Immediately (before oldSock async close fires in 5ms), an in-flight server error/audio arrives on oldSock!
  oldSock._serverMessage({ error: 'Old session closing error' });
  await sb2.advanceTime(20);
  const newSessionKilledByOldSock = sb2.elements.status.className.includes('error') && newSock.closedWith !== null;

  // 3) Reconfigure during reconnect backoff -> uncancelled retryTimer leaks orphan WebSocket!
  const sb3 = createAppSandbox({ initialKey: 'AIzaTestKey' });
  const sA = await startAndHandshake(sb3);
  sA._serverClose(1006, 'net drop'); // schedules retryTimer in 1000ms
  await sb3.advanceTime(200);
  // User changes voice while reconnecting
  sb3.elements.voiceSelect.value = 'Charon';
  sb3.elements.voiceSelect.onchange(); // calls connect() -> sB, does NOT clear retryTimer!
  const sB = sb3.getLatestWs();
  sB._serverOpen();
  sB._serverMessage({ setupComplete: {} });
  // Advance 1000ms -> uncancelled retryTimer fires and creates sC, orphaning sB STILL OPEN!
  await sb3.advanceTime(1000);
  const sC = sb3.getLatestWs();
  const sBStillOpenOrphan = sB !== sC && sB.readyState === 1;

  // Prove orphan sB STILL pushes audio into playCtx even though ws === sC!
  const nodesBeforeOrphan = sb3.metrics.scheduledNodes.length;
  for (let i = 0; i < 5; i++) {
    sB._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb3.makeOutPcmB64(0.20) } }] } } });
  }
  await sb3.advanceTime(10);
  const orphanPlayedAudio = sb3.metrics.scheduledNodes.length > nodesBeforeOrphan;

  report('T06', 'reconfigureSessionIfRunning() Empty-Key Split-Brain + Missing sock!==ws Guard + Uncancelled retryTimer Orphan WS',
    failedToSwitchEndpoint && newSessionKilledByOldSock && sBStillOpenOrphan && orphanPlayedAudio,
    {
      initialUrl: initialUrl.replace(/key=.*/, 'key=REDACTED'),
      urlAfterSwitchingToDirect: urlAfterSwitchToDirect.replace(/key=.*/, 'key=REDACTED'),
      failedToSwitchEndpoint,
      newSessionKilledByOldSockMessage: newSessionKilledByOldSock,
      orphanSocketLeftOpenByUncancelledRetryTimer: sBStillOpenOrphan,
      orphanSocketInjectedAudioIntoLiveSession: orphanPlayedAudio,
    });
}

// ============================================================================
// T07: Disconnect / Reconnect Buffer Poisoning (50-frame storm + stale cadenceBuffer + stale jitterQueue)
// ============================================================================
async function test07_ReconnectBufferPoisoning() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey', initialJitterSec: '0.85' });
  const ws1 = await startAndHandshake(sb);
  ws1.sentMessages.length = 0;

  // 1) Put 2 frames (fillVal=1111) into cadenceBuffer (balanced needs 3 to flush)
  sb.emitMicFrame(true, 0.3, 1024, 1111);
  await sb.advanceTime(64);
  sb.emitMicFrame(true, 0.3, 1024, 1111);
  await sb.advanceTime(64);

  // 2) Put 0.40s partial sentence into jitterQueue (below 0.85s threshold)
  ws1._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.40) } }] } } });
  await sb.advanceTime(10);

  // 3) Network drops!
  ws1._serverClose(1006, 'drop');

  // 4) During 4 seconds offline, mic keeps producing 60 frames (fillVal=2222) -> fills prebuffer to max 50
  for (let i = 0; i < 60; i++) {
    sb.emitMicFrame(true, 0.25, 1024, 2222);
    await sb.advanceTime(64);
  }

  // Reconnect happens at ~1000ms -> ws2 created; assume ws2 opens & completes setup now
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  await sb.advanceTime(10);
  const beforeSetupCompleteCount = ws2.sentMessages.length;
  ws2._serverMessage({ setupComplete: {} });
  const burstFramesOnSetupComplete = ws2.sentMessages.length - beforeSetupCompleteCount;

  // 5) Next live frame (fillVal=3333) arrives -> pushes into UNCLEARED cadenceBuffer [1111, 1111, 3333]!
  sb.emitMicFrame(true, 0.3, 1024, 3333);
  const lastMsg = JSON.parse(ws2.sentMessages[ws2.sentMessages.length - 1].data);
  const decoded = Buffer.from(lastMsg.realtimeInput.audio.data, 'base64');
  const i16 = new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 2);
  const firstSample = i16[0];
  const lastSample = i16[i16.length - 1];
  const timeWarpedCadenceConcat = (firstSample === 1111 && lastSample === 3333);

  report('T07', 'Reconnect Blasts 50 Prebuffer Frames + Concatenates Stale Pre-Disconnect cadenceBuffer (Time-Warp)',
    burstFramesOnSetupComplete === 50 && timeWarpedCadenceConcat,
    {
      burstFramesSentInSingleTickOnSetupComplete: burstFramesOnSetupComplete,
      mergedChunkSamples: i16.length,
      firstSampleFromPreDisconnect: firstSample,
      lastSampleFromPostReconnect: lastSample,
      timeWarpedCadenceConcat,
    });
}

// ============================================================================
// T08: togglePause() Audio Leakage & Reconnect Status Corruption
// ============================================================================
async function test08_PauseLeakageAndStatusCorruption() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey', initialJitterSec: '0.08' });
  const ws1 = await startAndHandshake(sb);

  // User clicks Pause
  sb.elements.pauseBtn.onclick();
  await sb.advanceTime(10);
  const statusAfterPause = sb.elements.status.className;
  const nodesBeforePauseMsg = sb.metrics.scheduledNodes.length;

  // In-flight / delayed Gemini audio arrives WHILE PAUSED
  ws1._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.30) } }] } } });
  await sb.advanceTime(10);
  const audioPlayedWhilePaused = sb.metrics.scheduledNodes.length > nodesBeforePauseMsg;

  // Idle timeout drops WS while paused -> auto-reconnects -> setupComplete overwrites status to 'live'!
  ws1._serverClose(1006, 'idle timeout');
  await sb.advanceTime(1100);
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  ws2._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);
  const statusCorruptedToLiveWhilePaused = sb.elements.status.className.includes('live');

  report('T08', 'togglePause() Leaks Arriving Audio & Reconnect Overwrites Paused Status to Live',
    audioPlayedWhilePaused && statusCorruptedToLiveWhilePaused,
    {
      statusAfterPause,
      audioPlayedWhilePaused,
      statusAfterReconnectWhileStillPaused: sb.elements.status.className,
      statusCorruptedToLiveWhilePaused,
    });
}

// ============================================================================
// T09: Mobile Backgrounding (AudioContext suspended) & wakeLock Permanent Loss
// ============================================================================
async function test09_MobileBackgroundingAndWakeLock() {
  const sb = createAppSandbox({ initialKey: 'AIzaTestKey', initialJitterSec: '0.45' });
  const ws = await startAndHandshake(sb);
  const playCtx = sb.getPlayCtx();

  // Check if visibilitychange listener exists at all
  const visListeners = sb.getDocumentListeners().get('visibilitychange') || [];

  // Mobile OS suspends AudioContext in background -> currentTime freezes!
  await playCtx.suspend();
  const frozenTime = playCtx.currentTime;

  // Server delivers 6 seconds of audio while playCtx is suspended
  for (let i = 0; i < 15; i++) {
    ws._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.40) } }] } } });
    await sb.advanceTime(400);
  }
  const backlogTextWhileSuspended = sb.elements.backlog.textContent;
  const playCtxStillSuspended = playCtx.state === 'suspended';

  report('T09', 'Mobile Backgrounding: Zero visibilitychange/AudioContext Recovery -> Frozen Clock & Backlog Explosion',
    visListeners.length === 0 && playCtxStillSuspended && Number(backlogTextWhileSuspended) >= 4.0,
    {
      visibilityChangeListenersRegistered: visListeners.length,
      playCtxStateAfter15Chunks: playCtx.state,
      playCtxFrozenTimeSec: frozenTime,
      reportedBacklogSec: backlogTextWhileSuspended,
      wakeLockRequestsCount: sb.metrics.wakeLockRequests,
    });
}

// ============================================================================
// T10: Double-Click start() Race & Relay m.error Permanently Kills Auto-Reconnect
// ============================================================================
async function test10_DoubleStartRaceAndRelayErrorAbort() {
  // Part A: Double click Start while /api/key takes 200ms
  const sb = createAppSandbox({
    initialKey: '',
    initialCode: '1234',
    requiresCode: true,
    apiKeyDelayMs: 200,
  });
  await sb.advanceTime(20);
  const p1 = sb.elements.startBtn.onclick();
  await sb.advanceTime(50);
  // Button is STILL NOT disabled during /api/key fetch!
  const disabledDuringFetch = sb.elements.startBtn.disabled;
  const p2 = sb.elements.startBtn.onclick();
  await sb.advanceTime(300);
  await Promise.all([p1, p2]);
  const duplicateWsCount = sb.metrics.wsInstances.length;
  const duplicateMediaStreams = sb.metrics.mediaStreams.length;

  // Part B: Relay (Deno/HF) sends {"error": "Google 断开 (1011)"} on transient disconnect -> fail() kills reconnect!
  const sb2 = createAppSandbox({ initialKey: 'AIzaTestKey' });
  const ws = await startAndHandshake(sb2);
  ws._serverMessage({ error: 'Google 断开 (1011: Service temporarily unavailable)' });
  await sb2.advanceTime(5000);
  const wsCountAfterRelayError = sb2.metrics.wsInstances.length;
  const permanentlyStopped = sb2.elements.status.className.includes('error') && !sb2.elements.startBtn.disabled;

  report('T10', 'Double-Click start() Race (2x WS/Mic) & Relay JSON Error Kills Auto-Reconnect',
    !disabledDuringFetch && duplicateWsCount >= 2 && permanentlyStopped && wsCountAfterRelayError === 1,
    {
      startBtnDisabledDuringKeyFetch: disabledDuringFetch,
      wsInstancesCreatedOnDoubleClick: duplicateWsCount,
      mediaStreamsCreatedOnDoubleClick: duplicateMediaStreams,
      relayTransientErrorPermanentlyAbortedSession: permanentlyStopped,
      reconnectAttemptsAfterRelayError: wsCountAfterRelayError - 1,
    });
}

// ============================================================================
// T11: checkNetwork() False-Green on HTTP 502/404 Broken Reverse Proxy
// ============================================================================
async function test11_CheckNetworkFalseGreen() {
  const sb = createAppSandbox({
    initialKey: 'AIzaTestKey',
    serverHfRelayUrl: 'https://broken-502-proxy.example.com',
  });
  // Our harness returns opaque { type: 'opaque', ok: false, status: 0 } just like real Fetch mode:'no-cors' on HTTP 502!
  await sb.advanceTime(50);
  const showsGreenReady = sb.elements.netDot.className.includes('ok');

  report('T11', 'checkNetwork() Reports False-Green Ready on HTTP 502/404 Broken Proxy (no-cors opaque fetch)',
    showsGreenReady,
    {
      netDotClass: sb.elements.netDot.className,
      netText: sb.elements.netText.textContent,
    });
}

async function main() {
  console.log('=== Gemini Live Simultaneous Interpretation: Fluency & Chaos Stress Suite ===\n');
  await test01_FramingAndLatencyBudget();
  await test02_MidStreamSecondaryRebufferFreeze();
  await test03_MaxAllowedLagDualVoiceOverlap();
  await test04_UplinkBackpressureAvalanche();
  await test05_SilenceBoundaryStarvation();
  await test06_ReconfigureEmptyKeyAndOrphanWs();
  await test07_ReconnectBufferPoisoning();
  await test08_PauseLeakageAndStatusCorruption();
  await test09_MobileBackgroundingAndWakeLock();
  await test10_DoubleStartRaceAndRelayErrorAbort();
  await test11_CheckNetworkFalseGreen();

  const confirmed = results.filter((r) => r.bugConfirmed).length;
  console.log(`\n=== SUMMARY: ${confirmed}/${results.length} chaos defects deterministically reproduced ===`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
