import { createAppSandbox } from './harness.mjs';

let passed = 0;
let failed = 0;

function assert(id, title, cond, details = {}) {
  if (cond) {
    passed++;
    console.log(`[PASS] ${id}: ${title}`);
  } else {
    failed++;
    console.log(`[FAIL] ${id}: ${title}`);
  }
  for (const [k, v] of Object.entries(details)) {
    console.log(`    ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
}

async function startAndHandshake(sb, keyDelayMs = 0) {
  await sb.advanceTime(30);
  const p = sb.elements.startBtn.onclick();
  await sb.advanceTime(keyDelayMs + 40);
  await p;
  const ws = sb.getLatestWs();
  ws._serverOpen();
  await sb.advanceTime(10);
  ws._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);
  return ws;
}

// R01: Unified Single-Model Live Translate Setup Protocol (Gemini 4 Voice + Auto + Echo + 85-Lang + Legacy 3.5 Lock)
async function testR01_UnifiedTranslateProtocol() {
  const sb = createAppSandbox({
    initialKey: 'AIzaKey',
    localStorage: { preferred_engine_mode: 'fixed_voice' },
  });
  const ws1 = await startAndHandshake(sb);
  const setup1 = JSON.parse(ws1.sentMessages[0].data).setup;

  // (a) Default single model models/gemini-4-live-translate with Kore sends translationConfig + speechConfig, omits systemInstruction
  const defaultTranslateOk =
    setup1.model === 'models/gemini-4-live-translate' &&
    setup1.generationConfig?.translationConfig?.targetLanguageCode === 'en' &&
    setup1.generationConfig?.translationConfig?.echoTargetLanguage === false &&
    setup1.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName === 'Kore' &&
    setup1.systemInstruction === undefined &&
    setup1.realtimeInputConfig === undefined &&
    setup1.sessionResumption !== undefined &&
    sb.elements.voiceSelect.disabled === false &&
    !('preferred_engine_mode' in sb.getLocalStorageSnapshot());

  // (b) voice='auto' on Gemini 4 Translate -> omits speechConfig (follow speaker prosody)
  sb.elements.voiceSelect.value = 'auto';
  sb.elements.voiceSelect.onchange();
  await sb.advanceTime(15);
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  await sb.advanceTime(10);
  const setup2 = JSON.parse(ws2.sentMessages[0].data).setup;
  const autoVoiceOk =
    setup2.model === 'models/gemini-4-live-translate' &&
    setup2.generationConfig?.translationConfig?.echoTargetLanguage === false &&
    setup2.generationConfig?.speechConfig === undefined &&
    sb.elements.voiceSelect.disabled === false;

  // (c) voice='Puck' on Gemini 4 Translate -> carries speechConfig.prebuiltVoiceConfig.voiceName === 'Puck'
  sb.elements.voiceSelect.value = 'Puck';
  sb.elements.voiceSelect.onchange();
  await sb.advanceTime(15);
  const ws3 = sb.getLatestWs();
  ws3._serverOpen();
  await sb.advanceTime(10);
  const setup3 = JSON.parse(ws3.sentMessages[0].data).setup;
  const puckVoiceOk =
    setup3.model === 'models/gemini-4-live-translate' &&
    setup3.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName === 'Puck' &&
    setup3.generationConfig?.translationConfig?.echoTargetLanguage === false;

  // (d) Echo target language toggle (#echoTargetLang) -> checked sends true, unchecked sends false
  sb.elements.echoTargetLang.checked = true;
  sb.elements.echoTargetLang.onchange();
  await sb.advanceTime(15);
  const wsEchoOn = sb.getLatestWs();
  wsEchoOn._serverOpen();
  await sb.advanceTime(10);
  const setupEchoOn = JSON.parse(wsEchoOn.sentMessages[0].data).setup;

  sb.elements.echoTargetLang.checked = false;
  sb.elements.echoTargetLang.onchange();
  await sb.advanceTime(15);
  const wsEchoOff = sb.getLatestWs();
  wsEchoOff._serverOpen();
  await sb.advanceTime(10);
  const setupEchoOff = JSON.parse(wsEchoOff.sentMessages[0].data).setup;
  const echoToggleOk =
    setupEchoOn.generationConfig?.translationConfig?.echoTargetLanguage === true &&
    setupEchoOff.generationConfig?.translationConfig?.echoTargetLanguage === false;

  // (e) Extended 85-language code ('sw' -> Swahili) + Cantonese ('yue' / legacy 'zh-HK' migration + Cantonese systemInstruction)
  sb.elements.targetLang.value = 'sw';
  sb.elements.targetLang.onchange();
  await sb.advanceTime(15);
  const ws4 = sb.getLatestWs();
  ws4._serverOpen();
  await sb.advanceTime(10);
  const setupSw = JSON.parse(ws4.sentMessages[0].data).setup;
  const swLangOk = setupSw.generationConfig?.translationConfig?.targetLanguageCode === 'sw' && setupSw.systemInstruction === undefined;

  sb.elements.targetLang.value = 'zh-HK';
  sb.elements.targetLang.onchange();
  await sb.advanceTime(15);
  const wsYue = sb.getLatestWs();
  wsYue._serverOpen();
  await sb.advanceTime(10);
  const setupYue = JSON.parse(wsYue.sentMessages[0].data).setup;
  const cantoneseOk =
    setupYue.generationConfig?.translationConfig?.targetLanguageCode === 'yue' &&
    Boolean(setupYue.systemInstruction?.parts?.[0]?.text?.includes('Cantonese'));

  // (f) Dynamic /api/config override to legacy models/gemini-3.5-live-translate-preview -> locks #voiceSelect & omits speechConfig
  const sbDyn = createAppSandbox({
    initialKey: 'AIzaKey',
    configOverrides: {
      translateModel: 'models/gemini-3.5-live-translate-preview',
    },
  });
  sbDyn.elements.voiceSelect.value = 'Puck';
  const wsDyn = await startAndHandshake(sbDyn);
  const dynSetup = JSON.parse(wsDyn.sentMessages[0].data).setup;
  const legacyLockOk =
    dynSetup.model === 'models/gemini-3.5-live-translate-preview' &&
    dynSetup.generationConfig?.speechConfig === undefined &&
    sbDyn.elements.voiceSelect.disabled === true;

  assert('R01', 'Unified Live Translate buildSetup() (Gemini 4 Voice + Auto + Echo + Swahili + Cantonese yue + Legacy 3.5 Lock)',
    defaultTranslateOk && autoVoiceOk && puckVoiceOk && echoToggleOk && swLangOk && cantoneseOk && legacyLockOk, {
      defaultModel: setup1.model,
      defaultVoice: setup1.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName,
      autoHasSpeechConfig: Boolean(setup2.generationConfig?.speechConfig),
      puckVoice: setup3.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName,
      echoToggleOk,
      swLangOk,
      cantoneseOk,
      legacyLockOk,
    });
}

// R02: sessionResumption Caching, Carry on Reconnect, Clear on Config Change, Fallback on 1008
async function testR02_SessionResumption() {
  // Use single route so non-parallel reconnect stays on same route and carries session handle
  const sb = createAppSandbox({
    initialKey: 'AIzaKey',
    proxyRoutes: [{ id: 'sg_main', name: '新加坡主线', url: 'https://sg-proxy.example.com' }],
  });
  const ws1 = await startAndHandshake(sb);
  ws1._serverMessage({ sessionResumptionUpdate: { resumable: true, newHandle: 'HANDLE_ABC_123' } });
  await sb.advanceTime(10);

  ws1._serverClose(1006, 'net drop');
  await sb.advanceTime(1100);
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  await sb.advanceTime(10);
  const setup2 = JSON.parse(ws2.sentMessages[0].data).setup;
  const carriedHandle = setup2.sessionResumption?.handle === 'HANDLE_ABC_123';

  ws2._serverClose(1008, 'expired handle');
  await sb.advanceTime(20);
  const ws3 = sb.getLatestWs();
  ws3._serverOpen();
  await sb.advanceTime(10);
  const setup3 = JSON.parse(ws3.sentMessages[0].data).setup;
  const fellBackCleanly = ws3 !== ws2 && !setup3.sessionResumption?.handle;

  ws3._serverMessage({ setupComplete: {} });
  ws3._serverMessage({ sessionResumptionUpdate: { resumable: true, newHandle: 'HANDLE_NEW_456' } });
  sb.elements.targetLang.value = 'ja';
  sb.elements.targetLang.onchange();
  await sb.advanceTime(15);
  const ws4 = sb.getLatestWs();
  ws4._serverOpen();
  await sb.advanceTime(10);
  const setup4 = JSON.parse(ws4.sentMessages[0].data).setup;
  const clearedOnLangChange = !setup4.sessionResumption?.handle;

  assert('R02', 'sessionResumption Carry + 1008 Handle-Free Fallback + Clear on Reconfig',
    carriedHandle && fellBackCleanly && clearedOnLangChange,
    { carriedHandle, fellBackCleanly, clearedOnLangChange });
}

// R03: goAway Make-Before-Break Seamless Handoff
async function testR03_GoAwayMakeBeforeBreak() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sb);
  ws1._serverMessage({ sessionResumptionUpdate: { resumable: true, newHandle: 'H_GOAWAY' } });

  ws1._serverMessage({ goAway: { timeLeft: '30s' } });
  await sb.advanceTime(10);
  const ws2 = sb.getLatestWs();
  const ws1StillOpenDuringPrewarm = ws2 !== ws1 && ws1.readyState === 1;

  ws2._serverOpen();
  await sb.advanceTime(10);
  const standbySetup = JSON.parse(ws2.sentMessages[0].data).setup;
  ws2._serverMessage({ setupComplete: {} });
  await sb.advanceTime(20);

  const promotedAndOldClosed = ws1.closedWith?.reason === 'goAway_handoff' && sb.elements.status.className.includes('live');
  const zeroReconnectPenalty = sb.elements.reconnects.textContent === '0';

  assert('R03', 'goAway Make-Before-Break Seamless Handoff (Zero Blind Gap)',
    ws1StillOpenDuringPrewarm && standbySetup.sessionResumption?.handle === 'H_GOAWAY' && promotedAndOldClosed && zeroReconnectPenalty,
    { ws1StillOpenDuringPrewarm, carriedHandle: standbySetup.sessionResumption?.handle, oldCloseReason: ws1.closedWith?.reason });
}

// R04: sc.interrupted -> flush + reset state, sc.turnComplete -> drain
async function testR04_InterruptedAndTurnComplete() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws = await startAndHandshake(sb);
  sb.emitPlayTelemetry({ backlogSec: 0.5, bufferedSec: 0.5, state: 'playing', bufferPct: 100, liveRate: 1.0, jumped: false });
  sb.metrics.playWorkletMessages.length = 0;

  ws._serverMessage({ serverContent: { interrupted: true } });
  // Immediate short chunk right after interrupted -> must trigger shortTurnDrainTimer (proving playWorkletState reset to idle!)
  ws._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.15) } }] } } });
  await sb.advanceTime(950); // targetJitterSec=0.45 -> fallback drain at 900ms!
  const drainedAfterInterruptedShortChunk = sb.metrics.playWorkletMessages.some((m) => m.type === 'drain');

  sb.metrics.playWorkletMessages.length = 0;
  ws._serverMessage({ serverContent: { turnComplete: true } });
  const turnCompleteDrained = sb.metrics.playWorkletMessages.some((m) => m.type === 'drain');

  assert('R04', 'sc.interrupted Resets State & Flushes (#25 Fix) + sc.turnComplete Drains',
    drainedAfterInterruptedShortChunk && turnCompleteDrained,
    { drainedAfterInterruptedShortChunk, turnCompleteDrained });
}

// R05: Near-Field Capture DSP Chain + Playback Worklet + playCtx 48kHz Fallback (#25 Fix)
async function testR05_DspAndWorkletIntegration() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', reject24kPlayCtx: true });
  await startAndHandshake(sb);

  const capCtx = sb.getCapCtx();
  const playCtx = sb.getPlayCtx();
  const capFilters = sb.metrics.biquadFilters.filter((f) => f.ctxId === capCtx.id);
  const hpFilters = capFilters.filter((f) => f.type === 'highpass');
  const shelf = capFilters.find((f) => f.type === 'lowshelf');
  const playHp = sb.metrics.biquadFilters.find((f) => f.ctxId === playCtx.id && f.type === 'highpass');
  const playLimiter = sb.metrics.compressors.find((c) => c.ctxId === playCtx.id);
  const capWaveShaper = sb.metrics.waveShapers.find((w) => w.ctxId === capCtx.id);

  const initFreq = hpFilters[0]?.frequency.value;
  const initShelfGain = shelf?.gain.value;
  sb.elements.proximityEqEnable.checked = false;
  sb.elements.proximityEqEnable.onchange();
  const offFreq = hpFilters[0]?.frequency.value;
  const offShelfGain = shelf?.gain.value;

  sb.emitPlayTelemetry({ backlogSec: 1.4, bufferedSec: 1.6, state: 'playing', bufferPct: 100, liveRate: 1.24, jumped: true });
  await sb.advanceTime(10);

  const telemetryOk =
    sb.elements.backlog.textContent === '1.4' &&
    sb.elements.liveRateChip.textContent === '1.24x' &&
    sb.elements.liveRateChip.classList.contains('active') &&
    sb.elements.liveRateChip.classList.contains('jumped') &&
    sb.elements.jitterStateBadge.classList.contains('streaming');

  assert('R05', 'Near-Field DSP + Hot Proximity EQ + playCtx 48kHz Fallback (#25) + Telemetry',
    playCtx.sampleRate === 48000 && hpFilters.length === 2 && initFreq === 130 && initShelfGain === -6.5 &&
    offFreq === 100 && offShelfGain === 0 && Boolean(capWaveShaper?.curve) &&
    playHp?.frequency.value === 110 && playLimiter?.ratio.value === 20 && telemetryOk,
    { playCtxFallbackRate: playCtx.sampleRate, proxOn: `${initFreq}Hz/${initShelfGain}dB`, proxOff: `${offFreq}Hz/${offShelfGain}dB` });
}

// R06: Active cadenceFlushTimer (180ms) + Fixed 2-Frame Batching + Zero Fake Silence + Pre-Roll (preRollPcm) 0ms Attack & Prebuffer Ordering
async function testR06_CadenceFlushAndNoSilenceInjection() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws = await startAndHandshake(sb);
  ws.sentMessages.length = 0;

  sb.emitMicFrame({ gateState: 'open', rms: 0.25 });
  await sb.advanceTime(50);
  const sentAt50ms = ws.sentMessages.length;
  await sb.advanceTime(150);
  const sentAt200ms = ws.sentMessages.length;

  ws.sentMessages.length = 0;
  sb.emitMicFrame({ gateState: 'open', rms: 0.25 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.25 });
  const batchCount = ws.sentMessages.length;
  const mergedBytes = Buffer.from(JSON.parse(ws.sentMessages[0].data).realtimeInput.audio.data, 'base64').byteLength;

  ws.sentMessages.length = 0;
  for (let i = 0; i < 10; i++) {
    sb.emitMicFrame({ gateState: 'closed', rms: 0.001 });
    await sb.advanceTime(64);
  }
  const has80msFakeSilence = ws.sentMessages.some((m) => {
    const b = Buffer.from(JSON.parse(m.data).realtimeInput.audio.data, 'base64').byteLength;
    return b === 2560;
  });

  // Pre-Roll (preRollPcm) onset check: flush prior pending closed frame, then immediately send [preRollPcm + open pcm] with 0ms wait
  ws.sentMessages.length = 0;
  sb.emitMicFrame({ gateState: 'closed', rms: 0.001, fillVal: 0 });
  sb.emitMicFrame({
    gateState: 'open',
    rms: 0.35,
    samples: 1024,
    fillVal: 5555,
    preRollSamples: 2048,
    preRollFillVal: 4444,
  });
  const preRollSentImmediately = ws.sentMessages.length === 2;
  const preRollRaw = preRollSentImmediately
    ? Buffer.from(JSON.parse(ws.sentMessages[1].data).realtimeInput.audio.data, 'base64')
    : Buffer.alloc(0);
  const preRollI16 = new Int16Array(preRollRaw.buffer, preRollRaw.byteOffset, preRollRaw.byteLength / 2);
  const livePreRollOrderOk =
    preRollSentImmediately &&
    preRollRaw.byteLength === (2048 + 1024) * 2 &&
    preRollI16[0] === 4444 &&
    preRollI16[2047] === 4444 &&
    preRollI16[2048] === 5555 &&
    preRollI16[3071] === 5555;

  // Offline prebuffer preserves preRollPcm strictly before current open frame on reconnect
  ws._serverClose(1006, 'brief drop');
  sb.emitMicFrame({
    gateState: 'open',
    rms: 0.35,
    samples: 1024,
    fillVal: 7777,
    preRollSamples: 2048,
    preRollFillVal: 6666,
  });
  await sb.advanceTime(1100);
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  await sb.advanceTime(10);
  const preCount = ws2.sentMessages.length;
  ws2._serverMessage({ setupComplete: {} });
  const offlinePreRollRaw = ws2.sentMessages.length > preCount
    ? Buffer.from(JSON.parse(ws2.sentMessages[preCount].data).realtimeInput.audio.data, 'base64')
    : Buffer.alloc(0);
  const offlineI16 = new Int16Array(offlinePreRollRaw.buffer, offlinePreRollRaw.byteOffset, offlinePreRollRaw.byteLength / 2);
  const offlinePreRollOrderOk =
    offlinePreRollRaw.byteLength === (2048 + 1024) * 2 &&
    offlineI16[0] === 6666 &&
    offlineI16[2047] === 6666 &&
    offlineI16[2048] === 7777 &&
    offlineI16[3071] === 7777;

  assert('R06', 'cadenceFlushTimer (180ms) + 2-Frame Batch + Zero Fake Silence + Pre-Roll (preRollPcm) 0ms & Offline Ordering',
    sentAt50ms === 0 && sentAt200ms === 1 && batchCount === 1 && mergedBytes === 4096 && !has80msFakeSilence &&
    livePreRollOrderOk && offlinePreRollOrderOk,
    { sentAt50ms, sentAt200ms, batchCount, mergedBytes, has80msFakeSilence, livePreRollOrderOk, offlinePreRollOrderOk });
}

// R07: Uplink ws.bufferedAmount Backpressure Valve Caps Queue & Triggers Congestion Reconnect
async function testR07_UplinkBackpressureValve() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const ws = await startAndHandshake(sb);
  ws.sentMessages.length = 0;

  sb.wsConfig.uplinkBytesPerSec = 16000;
  for (let f = 0; f < 240; f++) {
    sb.emitMicFrame({ gateState: 'open', rms: 0.3 });
    await sb.advanceTime(64);
  }
  const maxBuffered = ws.bufferedAmount;
  const triggeredCongestionReconnect = ws.closedWith?.reason === 'uplink_congestion';

  assert('R07', 'Uplink ws.bufferedAmount Valve Caps Queue & Triggers Congestion Reconnect',
    maxBuffered < 220000 && triggeredCongestionReconnect,
    { bufferedAtCloseBytes: maxBuffered, closeReason: ws.closedWith?.reason });
}

// R08: Access-Code Auth + reconfigureSessionIfRunning() + sessionGen Guard + No Orphan WS
async function testR08_ReconfigAndSessionGenGuard() {
  const sb = createAppSandbox({
    initialKey: '',
    initialCode: '8888',
    requiresCode: true,
    serverApiKey: 'AIzaSyFROM_SERVER_KV',
  });
  const ws1 = await startAndHandshake(sb);
  const directBtn = sb.elements.connModeGroup.querySelectorAll('.pill-btn')[1];
  await directBtn.onclick();
  await sb.advanceTime(20);
  const ws2 = sb.getLatestWs();
  const switchedToDirect = ws2.url.startsWith('wss://generativelanguage.googleapis.com/') && ws2.url.includes('AIzaSyFROM_SERVER_KV');

  ws2._serverOpen();
  ws2._serverMessage({ setupComplete: {} });
  ws1._serverMessage({ error: 'API key invalid from dying socket' });
  await sb.advanceTime(20);
  const ws2SurvivedOldError = sb.elements.status.className.includes('live') && ws2.closedWith === null;

  ws2._serverClose(1006, 'drop');
  await sb.advanceTime(200);
  sb.elements.voiceSelect.value = 'Charon';
  sb.elements.voiceSelect.onchange();
  const ws3 = sb.getLatestWs();
  ws3._serverOpen();
  ws3._serverMessage({ setupComplete: {} });
  await sb.advanceTime(1500);
  const noOrphanCreated = sb.getLatestWs() === ws3;

  assert('R08', 'Access-Code Reconfig Updates connUrl + sessionGen Blocks Dying Socket + No Orphan WS',
    switchedToDirect && ws2SurvivedOldError && noOrphanCreated,
    { switchedToDirect, ws2SurvivedOldError, noOrphanCreated });
}

// R09: Bounded Merged Prebuffer (<=2 Packets) + Clean cadenceBuffer
async function testR09_ReconnectCleanBuffers() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sb);

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  ws1._serverClose(1006, 'drop');

  for (let i = 0; i < 30; i++) {
    sb.emitMicFrame({ gateState: 'open', rms: 0.25, fillVal: 2222 });
    await sb.advanceTime(64);
  }
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  await sb.advanceTime(10);
  const beforeSetup = ws2.sentMessages.length;
  ws2._serverMessage({ setupComplete: {} });
  const burstPackets = ws2.sentMessages.length - beforeSetup;

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 3333 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 3333 });
  const lastDecoded = Buffer.from(JSON.parse(ws2.sentMessages[ws2.sentMessages.length - 1].data).realtimeInput.audio.data, 'base64');
  const i16 = new Int16Array(lastDecoded.buffer, lastDecoded.byteOffset, lastDecoded.byteLength / 2);
  const noTimeWarp = i16[0] === 3333 && i16[i16.length - 1] === 3333;

  assert('R09', 'Reconnect Merges Bounded Prebuffer (<=2 Packets) & Eliminates Stale cadenceBuffer Time-Warp',
    burstPackets <= 2 && burstPackets >= 1 && noTimeWarp,
    { burstPacketsOnSetupComplete: burstPackets, firstSample: i16[0], lastSample: i16[i16.length - 1] });
}

// R10: togglePause() Sends flush BEFORE pause:true (#25 Fix) + Blocks Audio + Preserves Status
async function testR10_PauseIsolation() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sb);

  sb.metrics.playWorkletMessages.length = 0;
  sb.elements.pauseBtn.onclick();
  const pauseSeq = sb.metrics.playWorkletMessages.map((m) => m.type);
  const flushBeforePause = pauseSeq[0] === 'flush' && pauseSeq[1] === 'pause';

  sb.metrics.playWorkletMessages.length = 0;
  ws1._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.25) } }] } } });
  await sb.advanceTime(10);
  const pushedWhilePaused = sb.metrics.playWorkletMessages.some((m) => m.type === 'push');

  ws1._serverClose(1006, 'idle');
  await sb.advanceTime(1100);
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  ws2._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);
  const stayedPaused = sb.elements.status.className.includes('paused');

  assert('R10', 'togglePause() Sends flush->pause (#25) + Blocks Audio + Preserves Paused Across Reconnect',
    flushBeforePause && !pushedWhilePaused && stayedPaused,
    { pauseSeq, pushedWhilePaused, statusAfterReconnect: sb.elements.status.className });
}

// R11: Mobile visibilitychange + window.online Instant Reconnect
async function testR11_MobileLifecycleAndOnlineWakeup() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sb);
  const capCtx = sb.getCapCtx();
  const playCtx = sb.getPlayCtx();
  const initialWakeLocks = sb.metrics.wakeLockRequests;

  sb.sandbox.document.visibilityState = 'hidden';
  sb.sandbox.document.dispatchEvent('visibilitychange');
  await capCtx.suspend();
  await playCtx.suspend();

  sb.sandbox.document.visibilityState = 'visible';
  sb.sandbox.document.dispatchEvent('visibilitychange');
  await sb.advanceTime(20);
  const recoveredWakeLock = sb.metrics.wakeLockRequests > initialWakeLocks;
  const resumedAudio = capCtx.state === 'running' && playCtx.state === 'running';

  ws1._serverClose(1006, 'wifi switch');
  await sb.advanceTime(100);
  const wsCountBeforeOnline = sb.metrics.wsInstances.length;
  sb.sandbox.window.dispatchEvent('online');
  await sb.advanceTime(20);
  const instantOnlineReconnect = sb.metrics.wsInstances.length > wsCountBeforeOnline;

  assert('R11', 'Mobile visibilitychange Recovers wakeLock + AudioContext & window.online Wakes Reconnect',
    recoveredWakeLock && resumedAudio && instantOnlineReconnect,
    { wakeLockRequests: sb.metrics.wakeLockRequests, instantOnlineReconnect });
}

// R12: Double-Click start() Lock + 403 openKeyBlocked + Relay Transient Error Auto-Reconnect
async function testR12_StartLockOpenKeyAndRelayError() {
  const sb = createAppSandbox({ initialKey: '', initialCode: '1234', requiresCode: true, apiKeyDelayMs: 200 });
  await sb.advanceTime(30);
  const p1 = sb.elements.startBtn.onclick();
  await sb.advanceTime(50);
  const p2 = sb.elements.startBtn.onclick();
  await sb.advanceTime(550);
  await Promise.all([p1, p2]);
  const singleStart = sb.metrics.wsInstances.length === 1 && sb.metrics.mediaStreams.length === 1;

  const sbBlocked = createAppSandbox({ initialKey: '', requiresCode: false, openKeyBlocked: true });
  await sbBlocked.advanceTime(30);
  await sbBlocked.elements.startBtn.onclick();
  await sbBlocked.advanceTime(20);
  const blockedHandled = sbBlocked.elements.advancedDrawer.open === true && sbBlocked.elements.msg.textContent.includes('访问码');

  const sbRelay = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sbRelay);
  ws1._serverMessage({ error: 'Google 断开 (1011: temporarily unavailable)' });
  await sbRelay.advanceTime(1200);
  const autoReconnected = sbRelay.metrics.wsInstances.length >= 2 && !sbRelay.elements.status.className.includes('error');

  assert('R12', 'Double-Click start() Lock + 403 openKeyBlocked + Relay Transient Error Auto-Reconnect',
    singleStart && blockedHandled && autoReconnected,
    { wsOnDoubleStart: sb.metrics.wsInstances.length, blockedDrawerOpen: sbBlocked.elements.advancedDrawer.open, wsAfterRelayError: sbRelay.metrics.wsInstances.length });
}

// R13: Honest checkNetwork() Drives #healthMonitorBar (Rejects 502 + Probes /api/health Before Passcode + Handles Empty Routes)
async function testR13_HonestHealthCheckAndPasscodeMode() {
  const sb502 = createAppSandbox({ initialKey: 'AIzaKey', requiresCode: false, probeStatus: 502 });
  await sb502.advanceTime(50);
  const rejected502 =
    sb502.elements.hmHealthBadge.classList.contains('poor') &&
    sb502.elements.hmLiveRtt.classList.contains('poor');

  // When requiresCode=true and no passcode entered yet -> probes /api/health and shows good health + ms RTT
  const sbLocked = createAppSandbox({ initialKey: '', initialCode: '', requiresCode: true });
  await sbLocked.advanceTime(50);
  const probedHealth = sbLocked.metrics.fetchCalls.some((c) => c.url === '/api/health');
  const greenBeforePasscode =
    sbLocked.elements.hmHealthBadge.classList.contains('good') &&
    sbLocked.elements.hmLiveRtt.textContent.endsWith('ms');

  // When no proxy routes configured -> cleanly shows '-- ms' and poor badge with zero errors
  const sbEmpty = createAppSandbox({ initialKey: 'AIzaKey', requiresCode: false, proxyRoutes: [] });
  await sbEmpty.advanceTime(50);
  const emptyRoutesHandled =
    sbEmpty.elements.hmHealthBadge.classList.contains('poor') &&
    sbEmpty.elements.hmLiveRtt.textContent === '-- ms' &&
    sbEmpty.metrics.uncaughtErrors.length === 0;

  assert('R13', 'Honest checkNetwork() Drives #healthMonitorBar (502 Poor + /api/health Good + Empty Routes Safe)',
    rejected502 && probedHealth && greenBeforePasscode && emptyRoutesHandled,
    {
      badge502: sb502.elements.hmHealthBadge.className,
      rtt502: sb502.elements.hmLiveRtt.textContent,
      probedHealth,
      badgeLocked: sbLocked.elements.hmHealthBadge.className,
      rttLocked: sbLocked.elements.hmLiveRtt.textContent,
      emptyRoutesHandled,
    });
}

// R14: Booth Anti-Misop + Simplified Pure-Duration Jitter Labels
async function testR14_BoothUxAndAntiMisop() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  await startAndHandshake(sb);

  const noRawImgTag = !sb.elements.ptLabel.innerHTML.includes('<img');
  const pureJitterLabels = sb.elements.jitterBufferSelect.options.every((o) => /^\d+\.\d{2}s$/.test(o.textContent));

  sb.sandbox.window.dispatchEvent('keydown', { code: 'Space', key: ' ', ctrlKey: true });
  const ctrlSpaceIgnored = sb.elements.passthroughBtn.className.includes('idle');

  sb.sandbox.window.dispatchEvent('keydown', { code: 'Space', key: ' ' });
  const plainSpaceActive = sb.elements.passthroughBtn.className.includes('charging');
  sb.sandbox.window.dispatchEvent('blur');
  const blurReleased = sb.elements.passthroughBtn.className.includes('idle');

  sb.emitMicFrame({ gateState: 'hold', rms: 0.5, peak: 0.99, clipped: true });
  const meterUsesScaleX = String(sb.elements.meterBar.style.transform || '').startsWith('scaleX(');
  const clipLit = sb.elements.clipLed.classList.contains('clipped');
  const gateHoldOk = sb.elements.gateState.classList.contains('hold');

  sb.elements.langToggleBtn.onclick();
  const keptLiveOnLangToggle = sb.elements.status.textContent === 'On Air';

  sb.elements.stopBtn.onclick();
  const armedNotStopped = sb.elements.stopBtn.classList.contains('confirming') && !sb.elements.stopBtn.disabled;
  sb.elements.stopBtn.onclick();
  const stoppedOnSecondClick = sb.elements.stopBtn.disabled === true;

  assert('R14', 'Booth Anti-Misop + Pure Jitter Labels + dBFS scaleX + i18n Live + XSS Escape',
    noRawImgTag && pureJitterLabels && ctrlSpaceIgnored && plainSpaceActive && blurReleased &&
    meterUsesScaleX && clipLit && gateHoldOk && keptLiveOnLangToggle && armedNotStopped && stoppedOnSecondClick,
    { noRawImgTag, pureJitterLabels, ctrlSpaceIgnored, plainSpaceActive, blurReleased, keptLiveOnLangToggle });
}

// R15: System Audio track.onended Auto-Fallback to Mic
async function testR15_SystemTrackEndedFallback() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  await startAndHandshake(sb);
  const sysBtn = sb.elements.audioSourceGroup.querySelectorAll('.pill-btn')[1];
  sysBtn.onclick();
  await sb.advanceTime(30);
  const sysStream = sb.metrics.mediaStreams[sb.metrics.mediaStreams.length - 1];
  const outSpanFullInSys = sb.elements.outDevRow.classList.contains('span-full');

  sysStream.audioTrack.onended();
  await sb.advanceTime(30);
  const fellBackToMic = sb.metrics.mediaStreams[sb.metrics.mediaStreams.length - 1].kind === 'mic' &&
    !sb.elements.outDevRow.classList.contains('span-full');

  assert('R15', 'System Audio Stop-Sharing (track.onended) Auto-Falls Back to Mic + .span-full Sync',
    outSpanFullInSys && fellBackToMic,
    { outSpanFullInSys, fellBackToMic });
}

// R16 (NEW): Method A Strict URL Hiding (Zero URLs in DOM / localStorage / Config) + Custom Key routesOnly Fetch
async function testR16_MethodAUrlHidingAndRoutesOnly() {
  const secretUrl1 = 'https://secret-sg-node.internal-relay.net';
  const secretUrl2 = 'https://secret-jp-node.internal-relay.net';
  const sb = createAppSandbox({
    initialKey: 'AIzaCustomUserKey',
    initialCode: '9527',
    requiresCode: true,
    localStorage: { hf_relay_url: 'https://legacy-leaked-url.example.com' },
    proxyRoutes: [
      { id: 'r_sg', name: '新加坡主线', url: secretUrl1 },
      { id: 'r_jp', name: '东京备线', url: secretUrl2 },
    ],
  });
  await sb.advanceTime(40);
  await startAndHandshake(sb);

  const lsDump = JSON.stringify(sb.getLocalStorageSnapshot());
  const optionDump = sb.elements.proxyRouteSelect.options.map((o) => `${o.value}:${o.textContent}`).join('|');
  const summaryDump = sb.elements.advancedSummaryText.textContent;
  const msgDump = sb.elements.msg.textContent;
  const allPublicSurfaces = lsDump + optionDump + summaryDump + msgDump;

  const noUrlLeakedAnywhere =
    !allPublicSurfaces.includes('secret-sg-node') &&
    !allPublicSurfaces.includes('secret-jp-node') &&
    !allPublicSurfaces.includes('legacy-leaked-url') &&
    !('hf_relay_url' in sb.getLocalStorageSnapshot());

  const calledRoutesOnly = sb.metrics.fetchCalls.some(
    (c) => c.url === '/api/key' && c.init?.body && JSON.parse(c.init.body).routesOnly === true
  );
  const connectedViaManagedRouteWithCustomKey =
    sb.getLatestWs().url.includes('secret-sg-node.internal-relay.net') &&
    sb.getLatestWs().url.includes('AIzaCustomUserKey');

  assert('R16', 'Method A Strict URL Hiding (DOM/localStorage Clean) + Custom Key routesOnly Fetch',
    noUrlLeakedAnywhere && calledRoutesOnly && connectedViaManagedRouteWithCustomKey,
    { noUrlLeakedAnywhere, calledRoutesOnly, summary: summaryDump, options: optionDump });
}

// R17 (NEW): Auto-Mode Picks Lowest-RTT Route + Non-Parallel Failover Rotates Candidate Routes
async function testR17_AutoRttSelectionAndRoundRobinFailover() {
  const routes = [
    { id: 'us_slow', name: '美西慢线', url: 'https://us-slow.example.com' },
    { id: 'sg_fast', name: '新加坡极速', url: 'https://sg-fast.example.com' },
    { id: 'jp_mid', name: '东京中速', url: 'https://jp-mid.example.com' },
  ];
  const sb = createAppSandbox({
    initialKey: 'AIzaKey',
    requiresCode: false,
    parallelBackup: false,
    proxyRoutes: routes,
    routeProbeMap: {
      'https://us-slow.example.com': { status: 200, delayMs: 280 },
      'https://sg-fast.example.com': { status: 200, delayMs: 45 },
      'https://jp-mid.example.com': { status: 200, delayMs: 140 },
    },
  });
  await sb.advanceTime(350); // let concurrent probe finish

  const p = sb.elements.startBtn.onclick();
  await sb.advanceTime(40);
  await p;
  const ws1 = sb.getLatestWs();
  ws1._serverOpen();
  ws1._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  const pickedFastestFirst = ws1.url.includes('sg-fast.example.com');
  const summaryShowsFastest = sb.elements.advancedSummaryText.textContent.includes('新加坡极速');

  // Non-parallel primary drop -> scheduleReconnect MUST rotate to next best route (jp-mid), NOT hammer sg-fast!
  ws1._serverClose(1006, 'sg drop');
  await sb.advanceTime(1100);
  const ws2 = sb.getLatestWs();
  const rotatedToSecondFastest = ws2 !== ws1 && ws2.url.includes('jp-mid.example.com');

  assert('R17', 'Auto-Mode Selects Lowest-RTT Route (45ms) & Non-Parallel Reconnect Rotates to Next Best (140ms)',
    pickedFastestFirst && summaryShowsFastest && rotatedToSecondFastest,
    { firstUrl: ws1.url.split('?')[0], secondUrl: ws2.url.split('?')[0], summary: sb.elements.advancedSummaryText.textContent });
}

// R18 (NEW): Parallel Hot-Standby Failover (Mirrored Uplink, Zero Echo, 0ms Atomic Promotion + Replay + Watchdog + Refill)
async function testR18_ParallelHotStandbyFailover() {
  const routes = [
    { id: 'sg_main', name: '新加坡主线', url: 'https://sg-main.example.com' },
    { id: 'jp_hot', name: '东京热备', url: 'https://jp-hot.example.com' },
    { id: 'hk_third', name: '香港三线', url: 'https://hk-third.example.com' },
  ];
  const sb = createAppSandbox({
    initialKey: 'AIzaKey',
    requiresCode: false,
    parallelBackup: true,
    proxyRoutes: routes,
    routeProbeMap: {
      'https://sg-main.example.com': { status: 200, delayMs: 50 },
      'https://jp-hot.example.com': { status: 200, delayMs: 90 },
      'https://hk-third.example.com': { status: 200, delayMs: 130 },
    },
  });
  await sb.advanceTime(200);

  const p = sb.elements.startBtn.onclick();
  await sb.advanceTime(40);
  await p;

  // Two WebSockets created simultaneously: primary (sg-main) + backup (jp-hot)
  const primaryWs = sb.metrics.wsInstances[0];
  const backupWs = sb.metrics.wsInstances[1];
  const dualCreated = primaryWs?.url.includes('sg-main') && backupWs?.url.includes('jp-hot');

  primaryWs._serverOpen();
  backupWs._serverOpen();
  await sb.advanceTime(10);
  primaryWs._serverMessage({ setupComplete: {} });
  backupWs._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  // 1) Mirrored uplink PCM frames sent to BOTH primary & backup
  primaryWs.sentMessages.length = 0;
  backupWs.sentMessages.length = 0;
  sb.emitMicFrame({ gateState: 'open', rms: 0.3 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3 });
  const uplinkMirrored = primaryWs.sentMessages.length === 1 && backupWs.sentMessages.length === 1;

  // 2) Backup downlink audio MUST NOT play directly (zero echo!)
  sb.metrics.playWorkletMessages.length = 0;
  primaryWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.10) } }] } } });
  const pushesFromPrimaryOnly = sb.metrics.playWorkletMessages.filter((m) => m.type === 'push').length;

  await sb.advanceTime(100);
  // Backup emits 1 overlapping chunk (0.00..0.10s) + 2 newer chunks (0.10..0.30s) -> must stay buffered (ZERO echo!)
  backupWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.10) } }] } } });
  await sb.advanceTime(100);
  backupWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.10) } }] } } });
  await sb.advanceTime(100);
  backupWs._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.10) } }] },
      outputTranscription: { text: 'Backup seamlessly caught up.' },
    },
  });
  const pushesBeforeFailover = sb.metrics.playWorkletMessages.filter((m) => m.type === 'push').length;
  const zeroEchoWhileStandby = pushesFromPrimaryOnly === 1 && pushesBeforeFailover === 1;

  // 3) Primary drops abruptly -> 0ms atomic promotion to jp-hot, deduplicates first 0.10s, replays ONLY 2 newer chunks with spliceCrossfade on first!
  primaryWs._serverClose(1006, 'primary severed');
  await sb.advanceTime(20);
  const allPushesAfterPromotion = sb.metrics.playWorkletMessages.filter((m) => m.type === 'push');
  const pushesAfterPromotion = allPushesAfterPromotion.length;
  const firstSpliceHadCrossfade = allPushesAfterPromotion[1]?.spliceCrossfade === true && allPushesAfterPromotion[2]?.spliceCrossfade === false;
  const replayedStandbyAudioAndSub =
    pushesAfterPromotion === 3 &&
    firstSpliceHadCrossfade &&
    sb.elements.dstText.textContent.includes('Backup seamlessly caught up.') &&
    sb.elements.status.className.includes('live') &&
    sb.elements.advancedSummaryText.textContent.includes('东京热备') &&
    !sb.elements.advancedSummaryText.textContent.includes('jp-hot.example.com');

  // 4) 1.5s later -> background refills new backup (hk-third) to restore dual redundancy!
  await sb.advanceTime(1600);
  const refilledBackupWs = sb.metrics.wsInstances[2];
  const refilledBackupOk = refilledBackupWs?.url.includes('hk-third.example.com');
  refilledBackupWs._serverOpen();
  refilledBackupWs._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  // 5) Watchdog test: promoted primary (jp-hot) silently freezes >4.5s while new backup (hk-third) receives audio!
  await sb.advanceTime(4600);
  refilledBackupWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.10) } }] } } });
  await sb.advanceTime(600); // watchdog runs every 500ms -> promotes hk-third!
  const watchdogPromotedThird =
    sb.elements.advancedSummaryText.textContent.includes('香港三线') &&
    backupWs.closedWith?.reason === 'failover_primary_stalled_watchdog';

  assert('R18', 'Parallel Hot-Standby: Dual Mirror + Zero Echo + 0ms Close Promotion + Replay + Refill + 4.5s Watchdog',
    dualCreated && uplinkMirrored && zeroEchoWhileStandby && replayedStandbyAudioAndSub && refilledBackupOk && watchdogPromotedThird,
    {
      dualCreated,
      uplinkMirrored,
      zeroEchoWhileStandby,
      pushesAfterPromotion,
      refilledUrl: refilledBackupWs?.url?.split('?')[0],
      watchdogPromotedThird,
      finalSummary: sb.elements.advancedSummaryText.textContent,
    });
}

// R19 (NEW): 1.00s Buffer Low-Watermark (<0.5s) Pre-Emptive Failover + "1234567 -> 8" Text Anchor, Sample Trim, Lag Catchup & 12ms Crossfade
async function testR19_LowWatermarkAndContinuityAlignment() {
  const routes = [
    { id: 'sg_main', name: '新加坡主线', url: 'https://sg-main.example.com' },
    { id: 'jp_hot', name: '东京热备', url: 'https://jp-hot.example.com' },
  ];

  // Part A: Low-Watermark (<0.5s under 1.00s buffer) pre-emptively promotes ahead backup ("1234567" -> "89") with sample-level trim & spliceCrossfade
  const sbA = createAppSandbox({
    initialKey: 'AIzaKey',
    initialJitterSec: '1.0',
    requiresCode: false,
    parallelBackup: true,
    proxyRoutes: routes,
    routeProbeMap: {
      'https://sg-main.example.com': { status: 200, delayMs: 40 },
      'https://jp-hot.example.com': { status: 200, delayMs: 80 },
    },
  });
  await sbA.advanceTime(120);
  const pA = sbA.elements.startBtn.onclick();
  await sbA.advanceTime(40);
  await pA;

  const cfgMsg = sbA.metrics.playWorkletMessages.find((m) => m.type === 'config');
  const configOk = cfgMsg?.targetJitterSec === 1.0 && cfgMsg?.lowWatermarkSec === -1;

  const primaryA = sbA.metrics.wsInstances[0];
  const backupA = sbA.metrics.wsInstances[1];
  primaryA._serverOpen();
  backupA._serverOpen();
  await sbA.advanceTime(10);
  primaryA._serverMessage({ setupComplete: {} });
  backupA._serverMessage({ setupComplete: {} });
  await sbA.advanceTime(10);

  sbA.metrics.playWorkletMessages.length = 0;
  // Primary outputs "1234567" (0.70s)
  primaryA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbA.makeOutPcmB64(0.70) } }] },
      outputTranscription: { text: '1234567' },
    },
  });
  await sbA.advanceTime(400); // Primary stalls >300ms

  // Backup already received "123456789" across 0.50s + 0.40s (= 0.90s total; cut point at 7/9 * 0.90 = 0.70s!)
  backupA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbA.makeOutPcmB64(0.50) } }] },
    },
  });
  backupA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbA.makeOutPcmB64(0.40) } }] },
      outputTranscription: { text: '123456789' },
    },
  });

  // Playback worklet fires lowWatermark (<0.50s remaining while playing) -> pre-emptive failover!
  sbA.emitPlayTelemetry({
    backlogSec: 0.45,
    bufferedSec: 0.45,
    state: 'playing',
    bufferPct: 100,
    liveRate: 1.0,
    jumped: false,
    lowWatermark: true,
  });
  await sbA.advanceTime(10);

  const pushesA = sbA.metrics.playWorkletMessages.filter((m) => m.type === 'push');
  const spliceChunkA = pushesA[1]; // index 0 was primary 0.70s, index 1 is trimmed backup tail 0.20s!
  const lowWatermarkPromoted =
    primaryA.closedWith?.reason === 'failover_low_watermark' &&
    sbA.elements.dstText.textContent === '123456789' &&
    pushesA.length === 2 &&
    spliceChunkA?.spliceCrossfade === true &&
    Math.abs((spliceChunkA?.samples?.length || 0) - Math.round(0.20 * 24000)) <= 48;

  // Part B: Lagging backup ("12345" vs primary "1234567") -> silently drops "67", plays "8" with spliceCrossfade!
  const sbB = createAppSandbox({
    initialKey: 'AIzaKey',
    initialJitterSec: '1.0',
    requiresCode: false,
    parallelBackup: true,
    proxyRoutes: routes,
    routeProbeMap: {
      'https://sg-main.example.com': { status: 200, delayMs: 40 },
      'https://jp-hot.example.com': { status: 200, delayMs: 80 },
    },
  });
  await sbB.advanceTime(120);
  const pB = sbB.elements.startBtn.onclick();
  await sbB.advanceTime(40);
  await pB;

  const primaryB = sbB.metrics.wsInstances[0];
  const backupB = sbB.metrics.wsInstances[1];
  primaryB._serverOpen();
  backupB._serverOpen();
  await sbB.advanceTime(10);
  primaryB._serverMessage({ setupComplete: {} });
  backupB._serverMessage({ setupComplete: {} });
  await sbB.advanceTime(10);

  sbB.metrics.playWorkletMessages.length = 0;
  primaryB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbB.makeOutPcmB64(0.70) } }] },
      outputTranscription: { text: '1234567' },
    },
  });
  // Backup lagged behind at "12345" (0.50s)
  backupB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbB.makeOutPcmB64(0.50) } }] },
      outputTranscription: { text: '12345' },
    },
  });

  // Primary drops -> promotion skips all buffered "12345", sets 0.20s + "67" silent skip
  primaryB._serverClose(1006, 'drop');
  await sbB.advanceTime(10);
  const pushesRightAfterLagPromote = sbB.metrics.playWorkletMessages.filter((m) => m.type === 'push').length;

  // Newly promoted backupB delivers overlapping "67" (0.20s) -> MUST be silently dropped!
  backupB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbB.makeOutPcmB64(0.20) } }] },
      outputTranscription: { text: '67' },
    },
  });
  const pushesAfterSkipped67 = sbB.metrics.playWorkletMessages.filter((m) => m.type === 'push').length;
  const subAfterSkipped67 = sbB.elements.dstText.textContent;

  // Now "8" (0.20s) arrives -> MUST play with spliceCrossfade: true & append '8' -> exact '12345678'!
  backupB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: sbB.makeOutPcmB64(0.20) } }] },
      outputTranscription: { text: '8' },
    },
  });
  const pushesAfter8 = sbB.metrics.playWorkletMessages.filter((m) => m.type === 'push');
  const lagCatchupExact =
    pushesRightAfterLagPromote === 1 &&
    pushesAfterSkipped67 === 1 &&
    subAfterSkipped67 === '1234567' &&
    pushesAfter8.length === 2 &&
    pushesAfter8[1]?.spliceCrossfade === true &&
    sbB.elements.dstText.textContent === '12345678';

  assert('R19', '1.00s Low-Watermark Pre-Emptive Failover + "1234567->8" Text Anchor / Trim / Lag Skip + 12ms Crossfade',
    configOk && lowWatermarkPromoted && lagCatchupExact,
    {
      configOk,
      partADst: sbA.elements.dstText.textContent,
      partASpliceSamples: spliceChunkA?.samples?.length,
      partASpliceCrossfade: spliceChunkA?.spliceCrossfade,
      partBDst: sbB.elements.dstText.textContent,
      partB8Crossfade: pushesAfter8[1]?.spliceCrossfade,
    });
}

// R20 (NEW): 1s Live RTT Sliding Window (avg/min/max/health) + Multi-Route Frontend Output Load % + Live TX/RX Traffic
async function testR20_HealthMonitorRttLoadAndTraffic() {
  const routes = [
    { id: 'sg_main', name: '新加坡主线', url: 'https://sg-main.example.com' },
    { id: 'jp_hot', name: '东京热备', url: 'https://jp-hot.example.com' },
  ];
  const sb = createAppSandbox({
    initialKey: 'AIzaKey',
    requiresCode: false,
    parallelBackup: true,
    proxyRoutes: routes,
    routeProbeMap: {
      'https://sg-main.example.com': [
        { status: 200, delayMs: 40 },  // initial checkNetwork
        { status: 200, delayMs: 80 },  // 1s tick #1
        { status: 200, delayMs: 220 }, // 1s tick #2
        { status: 200, delayMs: 460 }, // 1s tick #3 -> pushes avg/jitter to poor/fair!
      ],
      'https://jp-hot.example.com': { status: 200, delayMs: 500 },
    },
  });

  // Initial checkNetwork (sg=40ms, jp=500ms -> finishes at 500ms with best=40ms -> good)
  await sb.advanceTime(550);
  const initialGoodBadge = sb.elements.hmHealthBadge.classList.contains('good') && sb.elements.hmLiveRtt.textContent === '40 ms';

  // Run 3 seconds of 1s live RTT ticks (80ms, 220ms, 460ms)
  await sb.advanceTime(1000);
  await sb.advanceTime(1000);
  await sb.advanceTime(1000);

  const liveStatsValid =
    sb.elements.hmMinRtt.textContent === '40ms' &&
    sb.elements.hmMaxRtt.textContent === '460ms' &&
    sb.elements.hmAvgRtt.textContent.endsWith('ms') &&
    (sb.elements.hmHealthBadge.classList.contains('poor') || sb.elements.hmHealthBadge.classList.contains('fair'));

  // Start session and verify output load % + TX/RX traffic stats!
  const p = sb.elements.startBtn.onclick();
  await sb.advanceTime(40);
  await p;
  const primaryWs = sb.metrics.wsInstances[0];
  const backupWs = sb.metrics.wsInstances[1];
  primaryWs._serverOpen();
  backupWs._serverOpen();
  await sb.advanceTime(10);
  primaryWs._serverMessage({ setupComplete: {} });
  backupWs._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  // Send uplink mic audio -> increases TX traffic
  sb.emitMicFrame({ gateState: 'open', rms: 0.3 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3 });

  // Primary plays 0.30s -> 100% sg_main
  primaryWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.30) } }] } } });
  // Backup buffers 0.30s (overlap) + 0.20s (new)
  backupWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.30) } }] } } });
  backupWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.20) } }] } } });

  // Failover to jp_hot -> jp_hot plays 0.20s replay + 0.50s new = 0.70s total (sg=30%, jp=70%!)
  primaryWs._serverClose(1006, 'drop');
  await sb.advanceTime(10);
  backupWs._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.50) } }] } } });
  await sb.advanceTime(300);

  const loadText = sb.elements.hmRouteLoad.textContent;
  const activeLoadChip = sb.elements.hmRouteLoad.children.find((c) => c.classList.contains('active'));
  const loadSharesExact =
    loadText.includes('东京热备 70%') &&
    loadText.includes('新加坡主线 30%') &&
    activeLoadChip?.textContent === '东京热备 70%' &&
    !loadText.includes('example.com');

  const trafficText = sb.elements.hmTraffic.textContent;
  const trafficNonZero =
    trafficText.startsWith('↑') &&
    trafficText.includes('· ↓') &&
    trafficText !== '↑0 KB · ↓0 KB';

  assert('R20', '1s Live RTT Sliding Window (avg/min/max/health) + Frontend Output Load % (70%/30%) + TX/RX Traffic',
    initialGoodBadge && liveStatsValid && loadSharesExact && trafficNonZero,
    {
      initialGoodBadge,
      rttWindow: `${sb.elements.hmAvgRtt.textContent} / ${sb.elements.hmMinRtt.textContent} / ${sb.elements.hmMaxRtt.textContent}`,
      healthClass: sb.elements.hmHealthBadge.className,
      routeLoad: loadText,
      traffic: trafficText,
    });
}

// R21: Multi-Voice Role Hotkeys + Same-Page Modal Customizer + Conflict Guard + Smooth Non-Truncating Voice Hot-Swap
async function testR21_MultiVoiceHotkeysAndSmoothSwitch() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sb);

  // 1) Default multiVoiceEnable=false -> rack hidden, pressing Q/W does NOT change voice or reconnect
  const wsCountInitial = sb.metrics.wsInstances.length;
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  sb.sandbox.window.dispatchEvent('keydown', { key: 'Q', code: 'KeyQ' });
  await sb.advanceTime(15);
  const disabledBlocksHotkeys =
    sb.elements.multiVoiceEnable.checked === false &&
    sb.elements.multiVoiceRack.hidden === true &&
    sb.elements.voiceSelect.value === 'Kore' &&
    sb.metrics.wsInstances.length === wsCountInitial;

  // 2) Enable multiVoiceEnable=true -> reveals rack with 4 default chips (Q/W/E/R) & highlights active Kore (role_1)
  sb.elements.multiVoiceEnable.checked = true;
  sb.elements.multiVoiceEnable.onchange();
  await sb.advanceTime(10);
  const chips = sb.elements.multiVoiceGrid.children;
  const chipKeys = chips.map((c) => c.children[0]?.textContent);
  const rackRevealedOk =
    sb.elements.multiVoiceRack.hidden === false &&
    chips.length === 4 &&
    chipKeys.join(',') === 'Q,W,E,R' &&
    chips[0].classList.contains('active');

  // 3) Press lowercase 'w' while running -> normalizes to 'W', switches to Charon, sends new setup WITHOUT flushing playback, first chunk has spliceCrossfade:true
  sb.metrics.playWorkletMessages.length = 0;
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(15);
  const ws2 = sb.getLatestWs();
  ws2._serverOpen();
  await sb.advanceTime(10);
  const setup2 = JSON.parse(ws2.sentMessages[0].data).setup;
  const noFlushOnVoiceSwitch = !sb.metrics.playWorkletMessages.some((m) => m.type === 'flush');

  ws2._serverMessage({ setupComplete: {} });
  ws2._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.12) } }] } } });
  ws2._serverMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sb.makeOutPcmB64(0.12) } }] } } });
  await sb.advanceTime(10);
  const roleBPushes = sb.metrics.playWorkletMessages.filter((m) => m.type === 'push');
  const smoothSwitchToCharonOk =
    ws2 !== ws1 &&
    sb.elements.voiceSelect.value === 'Charon' &&
    sb.elements.multiVoiceGrid.children[1]?.classList.contains('active') &&
    setup2.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName === 'Charon' &&
    noFlushOnVoiceSwitch &&
    roleBPushes.length === 2 &&
    roleBPushes[0]?.spliceCrossfade === true &&
    roleBPushes[1]?.spliceCrossfade === false;

  // 4) Repeated 'W' press does NOT trigger redundant reconnect; typing 'q' inside #key input is safely ignored
  const wsCountAfterCharon = sb.metrics.wsInstances.length;
  sb.sandbox.window.dispatchEvent('keydown', { key: 'W', code: 'KeyW' });
  await sb.advanceTime(15);
  const noRedundantReconnect = sb.metrics.wsInstances.length === wsCountAfterCharon;

  sb.elements.key.focus();
  sb.sandbox.window.dispatchEvent('keydown', { key: 'q', code: 'KeyQ' });
  await sb.advanceTime(15);
  const inputFocusIgnored =
    sb.elements.voiceSelect.value === 'Charon' &&
    sb.metrics.wsInstances.length === wsCountAfterCharon;
  sb.elements.key.blur();

  // 5) Open modal -> blocks booth hotkeys -> Space conflict rejected with hint -> rebind '1' + 'Sulafat' -> persists & '1' switches live
  sb.elements.multiVoiceConfigBtn.onclick();
  const modalOpened = sb.elements.multiVoiceModal.open === true && sb.elements.mvSlotList.children.length === 4;

  // While modal open, pressing 'e' must NOT trigger booth voice switch
  sb.sandbox.window.dispatchEvent('keydown', { key: 'e', code: 'KeyE' });
  const modalBlockedHotkey = sb.elements.voiceSelect.value === 'Charon' && sb.metrics.wsInstances.length === wsCountAfterCharon;

  // Click slot 0 key button -> press Space (conflict with passthrough) -> rejected with hint
  const row0 = sb.elements.mvSlotList.children[0];
  const keyBtn0 = row0.children[0];
  keyBtn0.onclick();
  sb.sandbox.window.dispatchEvent('keydown', { key: ' ', code: 'Space' });
  const spaceConflictBlocked =
    sb.elements.mvModalHint.textContent.includes('Space') &&
    sb.elements.mvSlotList.children[0].children[0].classList.contains('listening');

  // Press '1' to bind -> change voice select to 'Sulafat' -> click Done
  sb.sandbox.window.dispatchEvent('keydown', { key: '1', code: 'Digit1' });
  const voiceSel0 = sb.elements.mvSlotList.children[0].children[2];
  voiceSel0.value = 'Sulafat';
  voiceSel0.onchange();
  sb.elements.mvDoneBtn.onclick();

  const savedSlots = JSON.parse(sb.getLocalStorageSnapshot().multi_voice_slots || '[]');
  const persistedCustomSlot =
    sb.elements.multiVoiceModal.open === false &&
    savedSlots[0]?.key === '1' &&
    savedSlots[0]?.voice === 'Sulafat';

  // Press '1' -> switches smoothly to Sulafat
  sb.metrics.playWorkletMessages.length = 0;
  sb.sandbox.window.dispatchEvent('keydown', { key: '1', code: 'Digit1' });
  await sb.advanceTime(15);
  const ws3 = sb.getLatestWs();
  ws3._serverOpen();
  await sb.advanceTime(10);
  const setup3 = JSON.parse(ws3.sentMessages[0].data).setup;
  const customHotkeyTriggered =
    ws3 !== ws2 &&
    sb.elements.voiceSelect.value === 'Sulafat' &&
    setup3.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName === 'Sulafat' &&
    !sb.metrics.playWorkletMessages.some((m) => m.type === 'flush');

  // Reverse conflict guard: recording passthrough hotkey to 'W' (occupied by role B) is rejected
  sb.elements.hotkeyBtn.onclick();
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  const reverseConflictBlocked =
    sb.elements.hotkeyKeycap.textContent === 'Space' &&
    sb.elements.msg.textContent.includes('W');

  assert('R21', 'Multi-Voice Hotkeys (Toggle + Smooth Non-Flush Switch + Crossfade + Modal Customizer + Conflict Guards)',
    disabledBlocksHotkeys && rackRevealedOk && smoothSwitchToCharonOk && noRedundantReconnect && inputFocusIgnored &&
    modalOpened && modalBlockedHotkey && spaceConflictBlocked && persistedCustomSlot && customHotkeyTriggered &&
    reverseConflictBlocked,
    {
      disabledBlocksHotkeys,
      chipKeys,
      smoothSwitchToCharonOk,
      noRedundantReconnect,
      inputFocusIgnored,
      spaceConflictBlocked,
      persistedSlot0: savedSlots[0],
      customHotkeyTriggered,
      reverseConflictBlocked,
    });
}

// R22: Parallel Audio Rails + Train-Track Gain Crossfade + Segmented Subtitles + Auto-Dispose & Timeout Fallback
async function testR22_VoiceSwitchDrainsOldSentenceBeforeNextVoice() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey' });
  const ws1 = await startAndHandshake(sb);
  const makeTaggedPcmB64 = (durSec, tagVal) => {
    const i16 = new Int16Array(Math.round(durSec * 24000));
    i16.fill(tagVal);
    return Buffer.from(i16.buffer).toString('base64');
  };
  const firstVal = (msg) => Math.round((msg?.samples?.[0] || 0) * 32768);
  const getPlayNodes = () => sb.metrics.workletNodes.filter((n) => n.name === 'playback-processor');
  const getRailGain = (railId) => sb.metrics.gainNodes.find((g) => g.railId === railId);

  // Enable multi-voice (Q=Kore, W=Charon, E=Aoede)
  sb.elements.multiVoiceEnable.checked = true;
  sb.elements.multiVoiceEnable.onchange();

  const railANode = getPlayNodes()[0];
  const railAGain = getRailGain(railANode?.railId);

  // Role A speaks Chinese (1 frame sits in cadenceBuffer to verify tail flush!) and ws1 emits first half of English sentence
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 }); // single odd tail frame in cadenceBuffer
  ws1._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1000) } }] },
      outputTranscription: { text: 'Hello everyone,' },
    },
  });
  await sb.advanceTime(20);

  // User finishes Chinese sentence A and presses 'W' to switch to Role B (Charon)
  const ws1SentBeforeSwitch = ws1.sentMessages.length;
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(15);

  const ws2 = sb.getLatestWs();
  const ws1AfterSwitchMsgs = ws1.sentMessages.slice(ws1SentBeforeSwitch).map((m) => JSON.parse(m.data));
  const flushedTailToOldWs = ws1AfterSwitchMsgs.some((m) => Boolean(m.realtimeInput?.audio?.data));
  const sentAudioStreamEnd = ws1AfterSwitchMsgs.some((m) => m.realtimeInput?.audioStreamEnd === true);
  const oldWsKeptOpenToDrain = ws1.readyState === 1 && ws2 !== ws1;

  const playNodesAfterW = getPlayNodes();
  const railBNode = playNodesAfterW[1];
  const railBGain = getRailGain(railBNode?.railId);
  const parallelRailCreatedOk =
    playNodesAfterW.length === 2 &&
    Boolean(railANode && railBNode && railAGain && railBGain) &&
    railANode !== railBNode &&
    railAGain.gain.value === 1.0;

  // Role B connects in parallel and produces its audio BEFORE Role A finishes -> 0ms immediate playback on railB!
  ws2._serverOpen();
  await sb.advanceTime(10);
  ws2._serverMessage({ setupComplete: {} });
  ws2._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 9000) } }] },
      outputTranscription: { text: 'Welcome to the show.' },
    },
  });
  await sb.advanceTime(10);

  const railBPushesImmediate = railBNode.messages.filter((m) => m.type === 'push');
  const roleBImmediate0msOk =
    railBPushesImmediate.length === 1 &&
    firstVal(railBPushesImmediate[0]) === 9000 &&
    railBPushesImmediate[0].spliceCrossfade === true;

  // Verify pure direct parallel playback: zero gain ramps / zero ducking / zero EQ filter, both rails stay at 1.0!
  const crossfadeCurveOk =
    railBGain.gain.value === 1.0 &&
    railAGain.gain.value === 1.0 &&
    railBGain.gain.events.length === 0 &&
    railAGain.gain.events.length === 0 &&
    !sb.metrics.biquadFilters.some((f) => f.railId != null);

  // Now Role A finishes outputting the rest of Sentence A + turnComplete while Role B continues on railB!
  ws1._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 2000) } }] },
      outputTranscription: { text: ' nice to meet you.' },
      turnComplete: true,
    },
  });
  ws2._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 9100) } }] },
    },
  });
  await sb.advanceTime(10);

  const railAPushes = railANode.messages.filter((m) => m.type === 'push');
  const railADrained = railANode.messages.some((m) => m.type === 'drain');
  const railBPushes = railBNode.messages.filter((m) => m.type === 'push');
  const parallelRailsAudioOk =
    railAPushes.length === 2 &&
    firstVal(railAPushes[0]) === 1000 &&
    firstVal(railAPushes[1]) === 2000 &&
    railAPushes[1].spliceCrossfade === false &&
    railADrained &&
    railBPushes.length === 2 &&
    firstVal(railBPushes[0]) === 9000 &&
    firstVal(railBPushes[1]) === 9100;

  const oldWsClosedCleanly = ws1.readyState === 3 && ws1.closedWith?.reason === 'voice_drain_done';
  const dstText = sb.elements.dstText.textContent;
  const segmentedSubtitlesOk = dstText === 'Hello everyone, nice to meet you.\nWelcome to the show.';

  // Simulate railA worklet telemetry reporting 'idle' after draining -> railA auto-disposes cleanly!
  railANode.port.onmessage({ data: { type: 'telemetry', state: 'idle', queuedSec: 0, rate: 1.0, totalDropped: 0 } });
  const railADisposedOnIdleOk = railANode.disconnected === true && railAGain.connected === false;

  // Part B: Timeout safety fallback — switch Role B -> Role C ('E'), Role C plays at 0ms while ws2 never sends turnComplete -> auto-disposes after 4s idle + grace
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
  sb.sandbox.window.dispatchEvent('keydown', { key: 'e', code: 'KeyE' });
  await sb.advanceTime(15);
  const ws3 = sb.getLatestWs();
  const railCNode = getPlayNodes()[2];
  ws3._serverOpen();
  await sb.advanceTime(10);
  ws3._serverMessage({ setupComplete: {} });
  ws3._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 7777) } }] },
    },
  });
  await sb.advanceTime(10);
  const railCPushes = railCNode.messages.filter((m) => m.type === 'push');
  const roleCImmediate0msOk =
    ws2.readyState === 1 &&
    railCPushes.length === 1 &&
    firstVal(railCPushes[0]) === 7777 &&
    railCPushes[0].spliceCrossfade === true;

  await sb.advanceTime(4800); // > RAIL_DRAIN_IDLE_MS (4000ms) + RAIL_DISPOSE_GRACE_MS (600ms)
  const timeoutFallbackOk =
    roleCImmediate0msOk &&
    ws2.readyState === 3 &&
    railBNode.disconnected === true &&
    railBGain.connected === false &&
    railCNode.disconnected === false;

  assert('R22', 'Parallel Audio Rails + 0ms Train-Track Crossfade + Segmented Subtitles + Auto-Dispose & Timeout',
    flushedTailToOldWs && sentAudioStreamEnd && oldWsKeptOpenToDrain && parallelRailCreatedOk &&
    roleBImmediate0msOk && crossfadeCurveOk && parallelRailsAudioOk && oldWsClosedCleanly &&
    segmentedSubtitlesOk && railADisposedOnIdleOk && timeoutFallbackOk,
    {
      flushedTailToOldWs,
      sentAudioStreamEnd,
      oldWsKeptOpenToDrain,
      parallelRailCreatedOk,
      roleBImmediate0msOk,
      crossfadeCurveOk,
      parallelRailsAudioOk,
      oldWsClosedCleanly,
      dstText,
      segmentedSubtitlesOk,
      railADisposedOnIdleOk,
      timeoutFallbackOk,
    });
}

// R23: Zero-Token Idle Voice Pool (voiceWsPool) 0ms Instant Promotion + Parallel Rail Crossfade (40ms Pad) + 4.5s Staggered Keepalive + Stop Cleanup
async function testR23_ZeroTokenIdleVoicePoolInstantSwitch() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const makeTaggedPcmB64 = (durSec, tagVal) => {
    const i16 = new Int16Array(Math.round(durSec * 24000));
    i16.fill(tagVal);
    return Buffer.from(i16.buffer).toString('base64');
  };
  const firstVal = (msg) => Math.round((msg?.samples?.[0] || 0) * 32768);
  const getPlayNodes = () => sb.metrics.workletNodes.filter((n) => n.name === 'playback-processor');
  const getRailGain = (railId) => sb.metrics.gainNodes.find((g) => g.railId === railId);

  // 1) Enable multi-voice (4 slots: Q=Kore, W=Charon, E=Aoede, R=Puck), start & handshake primary Kore
  sb.elements.multiVoiceEnable.checked = true;
  sb.elements.multiVoiceEnable.onchange();
  const wsPrimary = await startAndHandshake(sb);
  const railKoreNode = getPlayNodes()[0];
  const railKoreGain = getRailGain(railKoreNode?.railId);

  // Advance stagger time (> 2 * 180ms = 360ms) so all 3 idle slots pre-connect
  await sb.advanceTime(400);
  const pooledSockets = sb.metrics.wsInstances.slice(1);
  for (const ps of pooledSockets) {
    ps._serverOpen();
  }
  await sb.advanceTime(10);
  for (const ps of pooledSockets) {
    ps._serverMessage({ setupComplete: {} });
  }
  await sb.advanceTime(10);

  // Send live mic audio while Kore is active -> pooled sockets MUST still receive strictly 0 realtimeInput frames (0 audio tokens!)
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  await sb.advanceTime(10);

  const pooledVoices = pooledSockets.map((ps) => {
    const msg0 = ps.sentMessages[0] ? JSON.parse(ps.sentMessages[0].data) : {};
    return msg0.setup?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName;
  });
  const zeroAudioToPool = pooledSockets.every((ps) => {
    const msgs = ps.sentMessages.map((m) => JSON.parse(m.data));
    return msgs.length === 1 && Boolean(msgs[0].setup) && !msgs.some((m) => Boolean(m.realtimeInput));
  });
  const poolPrewarmedOk =
    pooledSockets.length === 3 &&
    pooledVoices.includes('Charon') &&
    pooledVoices.includes('Aoede') &&
    pooledVoices.includes('Puck') &&
    zeroAudioToPool;

  // 2) Kore speaks first half, then press 'W' -> 0ms direct promotion of prewarmed Charon WS + new parallel rail (zero new cold WS created!)
  wsPrimary._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1000) } }] },
    },
  });
  await sb.advanceTime(10);

  const charonPoolWs = pooledSockets[pooledVoices.indexOf('Charon')];
  const wsCountBeforeSwitch = sb.metrics.wsInstances.length;
  const charonSentBeforeSwitch = charonPoolWs.sentMessages.length;

  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(10);

  const railCharonNode = getPlayNodes()[1];
  const railCharonGain = getRailGain(railCharonNode?.railId);

  // Emit new speech right after switch -> 0ms direct uplink to promoted charonPoolWs!
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });

  const charonNewMsgs = charonPoolWs.sentMessages.slice(charonSentBeforeSwitch).map((m) => JSON.parse(m.data));
  const instantPromotionOk =
    sb.metrics.wsInstances.length === wsCountBeforeSwitch &&
    Boolean(railCharonNode && railCharonGain && railCharonNode !== railKoreNode) &&
    sb.elements.status.className.includes('live') &&
    charonNewMsgs.some((m) => Boolean(m.realtimeInput?.audio?.data));

  // 3) Parallel Zero-Block Crossfade + 40ms Soft Leading Pad:
  //    (a) Kore emits active speech + 280ms mid-sentence comma pause while Charon emits 300ms dead leading silence + speech (8888).
  //        Charon MUST start playing at 0ms on railCharonNode with trimmed 40ms pad & train-track crossfade,
  //        AND at +600ms Kore MUST STILL BE OPEN (never prematurely chopped by comma pause or Charon arrival!).
  const makeSilencePlusSpeechB64 = (silSec, speechSec, tagVal) => {
    const sLen = Math.round(silSec * 24000);
    const vLen = Math.round(speechSec * 24000);
    const i16 = new Int16Array(sLen + vLen);
    for (let i = sLen; i < sLen + vLen; i++) i16[i] = tagVal;
    return Buffer.from(i16.buffer).toString('base64');
  };
  const makeSpeechPlusSilenceB64 = (speechSec, silSec, tagVal) => {
    const vLen = Math.round(speechSec * 24000);
    const sLen = Math.round(silSec * 24000);
    const i16 = new Int16Array(vLen + sLen);
    for (let i = 0; i < vLen; i++) i16[i] = tagVal;
    return Buffer.from(i16.buffer).toString('base64');
  };

  wsPrimary._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeSpeechPlusSilenceB64(0.10, 0.28, 3000) } }] },
    },
  });
  charonPoolWs._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeSilencePlusSpeechB64(0.30, 0.10, 8888) } }] },
    },
  });
  await sb.advanceTime(10);

  const charonPushesImmediate = railCharonNode.messages.filter((m) => m.type === 'push');
  const charonPush = charonPushesImmediate[0];
  const charonTrimmedSamples = charonPush?.samples?.length || 0;
  // Original Charon chunk was 0.40s (9600 samples); trimmed 0.26s dead silence leaving ~0.14s (40ms pad + 100ms speech = ~3360 samples)!
  const leadingSilenceTrimmedOk = charonTrimmedSamples >= 3100 && charonTrimmedSamples <= 3600;
  const charonLastSample = Math.round((charonPush?.samples?.[charonTrimmedSamples - 1] || 0) * 32768);
  const charonCrossfadeOk =
    railCharonGain.gain.value === 1.0 &&
    railKoreGain.gain.value === 1.0 &&
    railCharonGain.gain.events.length === 0 &&
    railKoreGain.gain.events.length === 0;

  await sb.advanceTime(600); // Mid-sentence comma pause + Charon playing on parallel rail: MUST NOT prematurely cut off Kore!
  const noPrematureCutMidSentence =
    wsPrimary.readyState === 1 &&
    railKoreNode.messages.filter((m) => m.type === 'push').length === 2;

  //    (b) Kore finishes the rest of its sentence + turnComplete -> railKore receives all 3 Kore chunks + drain & closes wsPrimary cleanly!
  wsPrimary._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.08, 3500) } }] },
      turnComplete: true,
    },
  });
  await sb.advanceTime(10);
  const korePushes = railKoreNode.messages.filter((m) => m.type === 'push');
  const integrityHandoffOk =
    charonPushesImmediate.length === 1 &&
    charonPush?.spliceCrossfade === true &&
    charonLastSample === 8888 &&
    leadingSilenceTrimmedOk &&
    charonCrossfadeOk &&
    noPrematureCutMidSentence &&
    wsPrimary.readyState === 3 &&
    wsPrimary.closedWith?.reason === 'voice_drain_done' &&
    korePushes.length === 3 &&
    firstVal(korePushes[0]) === 1000 &&
    firstVal(korePushes[1]) === 3000 &&
    firstVal(korePushes[2]) === 3500 &&
    railKoreNode.messages.some((m) => m.type === 'drain');

  // 4) Advance 680ms (> 600ms rewarm delay & > 80ms+600ms railKore dispose grace) -> Kore re-warms in background & railKore auto-disposes
  await sb.advanceTime(680);
  const railKoreAutoDisposedOk = railKoreNode.disconnected === true && railKoreGain.connected === false;
  const rewarmedKoreWs = sb.metrics.wsInstances[wsCountBeforeSwitch];
  let rewarmedKoreOk = false;
  if (rewarmedKoreWs) {
    rewarmedKoreWs._serverOpen();
    await sb.advanceTime(10);
    const rewarmMsgs = rewarmedKoreWs.sentMessages.map((m) => JSON.parse(m.data));
    rewarmedKoreWs._serverMessage({ setupComplete: {} });
    await sb.advanceTime(10);
    rewarmedKoreOk =
      rewarmMsgs.length === 1 &&
      rewarmMsgs[0].setup?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName === 'Kore' &&
      !rewarmMsgs.some((m) => Boolean(m.realtimeInput));
  }

  const aoedePoolWs = pooledSockets[pooledVoices.indexOf('Aoede')];
  const puckPoolWs = pooledSockets[pooledVoices.indexOf('Puck')];
  const readyBackupPool = [aoedePoolWs, puckPoolWs, rewarmedKoreWs].filter(Boolean);
  const beforeKaCounts = readyBackupPool.map((s) => s.sentMessages.length);

  // Advance 36000ms -> 4.5s staggered polling ticks cover ALL 3 backup roles (strictly 1 per tick, >=4500ms apart, zero broadcast burst!)
  await sb.advanceTime(36000);
  const kaNewEntries = readyBackupPool.map((s, idx) => s.sentMessages.slice(beforeKaCounts[idx]));
  const kaTickTimes = kaNewEntries.map((arr) => arr[0]?.atMs).filter((t) => t != null).sort((a, b) => a - b);
  const minGapMs = kaTickTimes.length >= 2
    ? Math.min(...kaTickTimes.slice(1).map((t, i) => t - kaTickTimes[i]))
    : 0;
  const pollingKeepaliveOk =
    readyBackupPool.length === 3 &&
    kaNewEntries.every((arr) => {
      if (arr.length !== 1) return false;
      const parsed = JSON.parse(arr[0].data);
      const b64 = parsed?.realtimeInput?.audio?.data;
      if (!b64) return false;
      const raw = Buffer.from(b64, 'base64');
      if (raw.byteLength !== 1024) return false; // 32ms = 512 Int16 samples = 1024 bytes
      const i16 = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
      for (let i = 0; i < i16.length; i++) {
        if (i16[i] !== 0) return false;
      }
      return true;
    }) &&
    kaTickTimes.length === 3 &&
    minGapMs >= 4500;

  // Two-step stop -> every pooled socket cleanly closed (readyState === 3), every rail node & gain disconnected, polling timer stopped
  sb.elements.stopBtn.onclick();
  sb.elements.stopBtn.onclick();
  await sb.advanceTime(20);
  const wsCountAtStop = sb.metrics.wsInstances.length;
  await sb.advanceTime(10000);
  const allRailsDisposedOnStop =
    getPlayNodes().every((n) => n.disconnected === true) &&
    sb.metrics.gainNodes.filter((g) => g.railId != null).every((g) => g.connected === false);
  const allClosedOnStop =
    sb.metrics.wsInstances.length === wsCountAtStop &&
    sb.metrics.wsInstances.every((s) => s.readyState === 3) &&
    allRailsDisposedOnStop;

  assert('R23', 'Zero-Token Idle Voice Pool + 0ms Parallel Crossfade (40ms Pad) + 4.5s Staggered Keepalive + Stop Cleanup',
    poolPrewarmedOk && instantPromotionOk && integrityHandoffOk && railKoreAutoDisposedOk &&
    rewarmedKoreOk && pollingKeepaliveOk && allClosedOnStop,
    {
      pooledVoices,
      zeroAudioToPool,
      instantPromotionOk,
      noPrematureCutMidSentence,
      charonTrimmedSamples,
      charonCrossfadeOk,
      integrityHandoffOk,
      railKoreAutoDisposedOk,
      rewarmedKoreOk,
      pollingKeepaliveOk,
      kaTickTimes,
      minGapMs,
      allRailsDisposedOnStop,
      allClosedOnStop,
    });
}

async function main() {
  console.log('=== Phase 2 Unified Integration Regression & Multi-Route Failover Suite ===\n');
  await testR01_UnifiedTranslateProtocol();
  await testR02_SessionResumption();
  await testR03_GoAwayMakeBeforeBreak();
  await testR04_InterruptedAndTurnComplete();
  await testR05_DspAndWorkletIntegration();
  await testR06_CadenceFlushAndNoSilenceInjection();
  await testR07_UplinkBackpressureValve();
  await testR08_ReconfigAndSessionGenGuard();
  await testR09_ReconnectCleanBuffers();
  await testR10_PauseIsolation();
  await testR11_MobileLifecycleAndOnlineWakeup();
  await testR12_StartLockOpenKeyAndRelayError();
  await testR13_HonestHealthCheckAndPasscodeMode();
  await testR14_BoothUxAndAntiMisop();
  await testR15_SystemTrackEndedFallback();
  await testR16_MethodAUrlHidingAndRoutesOnly();
  await testR17_AutoRttSelectionAndRoundRobinFailover();
  await testR18_ParallelHotStandbyFailover();
  await testR19_LowWatermarkAndContinuityAlignment();
  await testR20_HealthMonitorRttLoadAndTraffic();
  await testR21_MultiVoiceHotkeysAndSmoothSwitch();
  await testR22_VoiceSwitchDrainsOldSentenceBeforeNextVoice();
  await testR23_ZeroTokenIdleVoicePoolInstantSwitch();

  console.log(`\n=== SUMMARY: ${passed}/${passed + failed} PASS (${failed} FAIL) ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
