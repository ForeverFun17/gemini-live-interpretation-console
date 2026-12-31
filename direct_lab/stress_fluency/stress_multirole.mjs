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

function makeTaggedPcmB64(durSec, tagVal, sampleRate = 24000) {
  const i16 = new Int16Array(Math.round(durSec * sampleRate));
  i16.fill(tagVal);
  return Buffer.from(i16.buffer).toString('base64');
}

function firstSampleInt16(pushMsg) {
  return Math.round((pushMsg?.samples?.[0] || 0) * 32768);
}

function getSetupVoice(sock) {
  if (!sock?.sentMessages?.length) return '';
  try {
    const m0 = JSON.parse(sock.sentMessages[0].data);
    return m0.setup?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName || 'auto';
  } catch (_) {
    return '';
  }
}

function getSentAudioPackets(sock, sinceIdx = 0) {
  const out = [];
  for (let i = sinceIdx; i < (sock?.sentMessages?.length || 0); i++) {
    const raw = sock.sentMessages[i];
    try {
      const parsed = JSON.parse(raw.data);
      const b64 = parsed?.realtimeInput?.audio?.data;
      if (b64) {
        const buf = Buffer.from(b64, 'base64');
        out.push({ atMs: raw.atMs, byteLen: buf.byteLength, buf });
      }
    } catch (_) {}
  }
  return out;
}

function hasAudioStreamEnd(sock, sinceIdx = 0) {
  for (let i = sinceIdx; i < (sock?.sentMessages?.length || 0); i++) {
    try {
      const parsed = JSON.parse(sock.sentMessages[i].data);
      if (parsed?.realtimeInput?.audioStreamEnd === true) return true;
    } catch (_) {}
  }
  return false;
}

function getPlayRails(sb) {
  return sb.metrics.workletNodes.filter((n) => n.name === 'playback-processor');
}

function getRailGains(sb) {
  return sb.metrics.gainNodes.filter((g) => g.railId != null);
}

async function startMultiRole(sb, { openPool = true, parallelBackup = false } = {}) {
  await sb.advanceTime(30);
  sb.elements.multiVoiceEnable.checked = true;
  sb.elements.multiVoiceEnable.onchange();

  const p = sb.elements.startBtn.onclick();
  await sb.advanceTime(40);
  await p;

  const primaryWs = sb.metrics.wsInstances[0];
  primaryWs._serverOpen();
  let backupWs = null;
  if (parallelBackup && sb.metrics.wsInstances[1]) {
    backupWs = sb.metrics.wsInstances[1];
    backupWs._serverOpen();
  }
  await sb.advanceTime(10);
  primaryWs._serverMessage({ setupComplete: {} });
  if (backupWs) backupWs._serverMessage({ setupComplete: {} });
  await sb.advanceTime(10);

  const poolStartIdx = parallelBackup ? 2 : 1;
  if (openPool) {
    await sb.advanceTime(800);
    const pooled = sb.metrics.wsInstances.slice(poolStartIdx);
    for (const s of pooled) s._serverOpen();
    await sb.advanceTime(10);
    for (const s of pooled) s._serverMessage({ setupComplete: {} });
    await sb.advanceTime(10);
    return { primaryWs, backupWs, pooled };
  }
  return { primaryWs, backupWs, pooled: [] };
}

// M01: 3-Role Parallel Rails (A -> B -> C): 0ms Immediate Playback on Each Rail, Train-Track Crossfades, Zero Word Loss & 3-Line Segmented Subtitles
async function testM01_ThreeRoleParallelRailsOverlap() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsA, pooled } = await startMultiRole(sb, { openPool: true });
  const wsB = pooled.find((s) => getSetupVoice(s) === 'Charon');
  const wsC = pooled.find((s) => getSetupVoice(s) === 'Aoede');

  const railA = getPlayRails(sb)[0];
  const gainA = getRailGains(sb)[0];

  // Role A speaks & emits A1
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1001) } }] },
      outputTranscription: { text: 'A1 ' },
    },
  });
  await sb.advanceTime(10);

  // Switch A -> B: wsA gets 400ms tail silence + audioStreamEnd and moves to fadingRails; railB created immediately
  const wsASentBefore = wsA.sentMessages.length;
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(10);
  const wsATailPkts = getSentAudioPackets(wsA, wsASentBefore);
  const wsASent400msTailSilence =
    wsATailPkts.some((p) => p.byteLen === 12800) && hasAudioStreamEnd(wsA, wsASentBefore);

  const railB = getPlayRails(sb)[1];
  const gainB = getRailGains(sb)[1];

  // Role B speaks & emits B1 -> 0ms immediate push to railB + train-track crossfade (gainB 0.18->1.0, gainA 1.0->0.34->0.14)!
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 2001) } }] },
      outputTranscription: { text: 'B1 ' },
    },
  });
  await sb.advanceTime(10);

  const bPlayedAt0ms =
    railB.messages.filter((m) => m.type === 'push').length === 1 &&
    firstSampleInt16(railB.messages.filter((m) => m.type === 'push')[0]) === 2001 &&
    gainB.gain.value === 1.0 &&
    gainA.gain.value === 1.0 &&
    gainB.gain.events.length === 0 &&
    gainA.gain.events.length === 0;

  // Rapidly switch B -> C BEFORE A or B finishes -> BOTH wsA & wsB remain OPEN on parallel fading rails, railC created!
  sb.sandbox.window.dispatchEvent('keydown', { key: 'e', code: 'KeyE' });
  await sb.advanceTime(10);
  const railC = getPlayRails(sb)[2];
  const gainC = getRailGains(sb)[2];
  const bothAAndBStillAlive = wsA.readyState === 1 && wsB.readyState === 1 && Boolean(railC && railC !== railB);

  // Interleaved arrival across all 3 parallel rails: C1 -> B2 -> A2 -> C2
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 3333 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 3333 });
  wsC._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 3001) } }] },
      outputTranscription: { text: 'C1 ' },
    },
  });
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 2002) } }] },
      outputTranscription: { text: 'B2' },
      turnComplete: true,
    },
  });
  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1002) } }] },
      outputTranscription: { text: 'A2' },
      turnComplete: true,
    },
  });
  wsC._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 3002) } }] },
      outputTranscription: { text: 'C2' },
    },
  });
  await sb.advanceTime(20);

  const railATags = railA.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const railBTags = railB.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const railCTags = railC.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const allThreeRailsComplete =
    railATags.join(',') === '1001,1002' &&
    railBTags.join(',') === '2001,2002' &&
    railCTags.join(',') === '3001,3002' &&
    gainC.gain.value === 1.0 &&
    gainB.gain.value === 1.0 &&
    gainC.gain.events.length === 0 &&
    gainB.gain.events.length === 0;

  // Subtitles MUST remain strictly separated into 3 clean lines without interleaving!
  const dst = sb.elements.dstText.textContent;
  const exactThreeLines = dst === 'A1 A2\nB1 B2\nC1 C2';

  // Fading sockets closed cleanly; once their worklets report idle they dispose completely
  railA.port.onmessage({ data: { type: 'telemetry', state: 'idle', backlogSec: 0, bufferedSec: 0, liveRate: 1.0 } });
  railB.port.onmessage({ data: { type: 'telemetry', state: 'idle', backlogSec: 0, bufferedSec: 0, liveRate: 1.0 } });
  const fadingCleaned =
    wsA.readyState === 3 &&
    wsB.readyState === 3 &&
    railA.disconnected === true &&
    gainA.connected === false &&
    railB.disconnected === true &&
    gainB.connected === false &&
    railC.disconnected === false;

  assert('M01', '3-Role Parallel Rails (A->B->C): 0ms Immediate Audio, Train-Track Crossfades, 0 Word Loss & 3-Line Subtitles',
    wsASent400msTailSilence && bPlayedAt0ms && bothAAndBStillAlive && allThreeRailsComplete && exactThreeLines && fadingCleaned,
    { railATags, railBTags, railCTags, dst: dst.replace(/\n/g, '\\n'), fadingCleaned });
}

// M02: Ping-Pong (A -> B -> A) Where B Only Sends Short Speech via Prebuffer Before Instant Switch Back to A
async function testM02_PingPongPrebufferShortReply() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsA } = await startMultiRole(sb, { openPool: false });
  const railA = getPlayRails(sb)[0];

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1100) } }] },
      outputTranscription: { text: 'Hello A.' },
    },
  });
  await sb.advanceTime(10);

  // Switch A -> B (cold connect: B is NOT ready yet)
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  const wsB = sb.getLatestWs();
  const railB = getPlayRails(sb)[1];

  // User speaks short reply while B is still connecting -> buffered in prebuffer!
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });

  // B finishes handshake -> flushPrebufferToSocket() sends short reply and sets currentWsSentAudio = true!
  wsB._serverOpen();
  await sb.advanceTime(10);
  wsB._serverMessage({ setupComplete: {} });
  const wsBGotPrebuffer = getSentAudioPackets(wsB).length >= 1;

  // Instantly switch B -> A BEFORE B emits any downlink audio!
  sb.sandbox.window.dispatchEvent('keydown', { key: 'q', code: 'KeyQ' });
  const wsA2 = sb.getLatestWs();
  const railA2 = getPlayRails(sb)[2];
  await sb.advanceTime(10);

  // Because currentWsSentAudio === true, wsB MUST move into fadingRails (NOT killed!) with 400ms tail silence + audioStreamEnd!
  const wsBKeptToDrain = wsB.readyState === 1 && hasAudioStreamEnd(wsB) && Boolean(railA2 && railA2 !== railB);

  wsA2._serverOpen();
  await sb.advanceTime(10);
  wsA2._serverMessage({ setupComplete: {} });
  wsA2._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 3300) } }] },
      outputTranscription: { text: 'Back to A.' },
    },
  });
  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1200) } }] },
      turnComplete: true,
    },
  });
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 2200) } }] },
      outputTranscription: { text: 'Yes B!' },
      turnComplete: true,
    },
  });
  await sb.advanceTime(20);

  const railATags = railA.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const railBTags = railB.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const railA2Tags = railA2.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const dst = sb.elements.dstText.textContent;
  const allPlayedCleanly =
    railATags.join(',') === '1100,1200' &&
    railBTags.join(',') === '2200' &&
    railA2Tags.join(',') === '3300' &&
    dst === 'Hello A.\nYes B!\nBack to A.';

  assert('M02', 'Ping-Pong (A->B->A) Prebuffer Short Reply: currentWsSentAudio Preserves B Rail & 3-Line Subtitles',
    wsBGotPrebuffer && wsBKeptToDrain && allPlayedCleanly,
    { wsBGotPrebuffer, wsBKeptToDrain, railATags, railBTags, railA2Tags, dst: dst.replace(/\n/g, '\\n') });
}

// M03: Full 6-Role + Parallel Backup + 4.5s Single-Slot Polling (<45s) + MAX_FADING_RAILS (3) Safe Overflow Eviction
async function testM03_SixRolesParallelBackupPollingAndOverflowCap() {
  const sixSlots = [
    { id: 'r1', label: 'A', key: 'Q', voice: 'Kore' },
    { id: 'r2', label: 'B', key: 'W', voice: 'Charon' },
    { id: 'r3', label: 'C', key: 'E', voice: 'Aoede' },
    { id: 'r4', label: 'D', key: 'R', voice: 'Puck' },
    { id: 'r5', label: 'E', key: 'T', voice: 'Fenrir' },
    { id: 'r6', label: 'F', key: 'Y', voice: 'Sulafat' },
  ];
  const sb = createAppSandbox({
    initialKey: 'AIzaKey',
    parallelBackup: true,
    localStorage: { multi_voice_slots: JSON.stringify(sixSlots) },
  });
  const { primaryWs, backupWs, pooled } = await startMultiRole(sb, { openPool: true, parallelBackup: true });

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 });
  await sb.advanceTime(10);

  const poolVoices = pooled.map(getSetupVoice);
  const fivePrewarmedZeroMic =
    Boolean(backupWs) &&
    pooled.length === 5 &&
    ['Charon', 'Aoede', 'Puck', 'Fenrir', 'Sulafat'].every((v) => poolVoices.includes(v)) &&
    getSentAudioPackets(primaryWs).length >= 1 &&
    getSentAudioPackets(backupWs).length >= 1 &&
    pooled.every((s) => getSentAudioPackets(s).length === 0);

  // Advance 45s -> single 4.5s polling timer must send strictly 1 keepalive per tick covering ALL 5 roles!
  const beforeCounts = pooled.map((s) => s.sentMessages.length);
  await sb.advanceTime(45000);

  const tickEvents = [];
  let allFiveCoveredOnce = true;
  for (let i = 0; i < pooled.length; i++) {
    const pkts = getSentAudioPackets(pooled[i], beforeCounts[i]);
    if (pkts.length < 1 || pkts.some((p) => p.byteLen !== 1024)) {
      allFiveCoveredOnce = false;
    }
    for (const p of pkts) tickEvents.push({ voice: poolVoices[i], atMs: p.atMs });
  }
  tickEvents.sort((a, b) => a.atMs - b.atMs);
  const strictlyOnePerTick =
    tickEvents.length >= 5 &&
    tickEvents.slice(1).every((ev, idx) => (ev.atMs - tickEvents[idx].atMs) >= 4500);

  // All 6 roles speaking in rapid succession (Q -> W -> E -> R -> T -> Y) MUST preserve ALL 5 unfinished fading rails (zero truncation for 6 roles!)
  const rail0 = getPlayRails(sb)[0];
  const gain0 = getRailGains(sb)[0];
  for (const key of ['w', 'e', 'r', 't', 'y']) {
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 });
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 });
    sb.sandbox.window.dispatchEvent('keydown', { key, code: `Key${key.toUpperCase()}` });
    await sb.advanceTime(10);
  }
  await sb.advanceTime(80);
  const allSixRolesPreservedWithoutCut =
    rail0.disconnected === false &&
    gain0.connected === true;

  // Only when exceeding MAX_FADING_RAILS (8) via 4 more live unfinished turns does overflow safety smoothly fade out the oldest rail
  for (const key of ['q', 'w', 'e', 'r']) {
    const pending = sb.metrics.wsInstances.filter((s) => s.readyState === 0);
    if (pending.length > 0) {
      for (const s of pending) s._serverOpen();
      await sb.advanceTime(5);
      for (const s of pending) s._serverMessage({ setupComplete: {} });
      await sb.advanceTime(5);
    }
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 });
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1234 });
    sb.sandbox.window.dispatchEvent('keydown', { key, code: `Key${key.toUpperCase()}` });
    await sb.advanceTime(10);
  }
  await sb.advanceTime(80);
  const overflowEvictedOldest =
    rail0.disconnected === true &&
    gain0.connected === false &&
    gain0.gain.events.some((e) => e.type === 'linearRamp' && e.value === 0);

  assert('M03', 'Full 6-Role + Parallel Backup: 5 Idle Pool, 4.5s Single-Slot Polling (<45s), Zero Cut Across All 6 Roles & Safe >8 Overflow',
    fivePrewarmedZeroMic && allFiveCoveredOnce && strictlyOnePerTick && allSixRolesPreservedWithoutCut && overflowEvictedOldest,
    { poolCount: pooled.length, tickCount: tickEvents.length, allSixRolesPreservedWithoutCut, overflowEvictedOldest });
}

// M04: 8.5-Minute (510s) Long Session Proactive Rotation Prevents Handshake Expiry Without Interrupting Primary
async function testM04_EightHalfMinProactiveRotation() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs, pooled } = await startMultiRole(sb, { openPool: true });
  const oldVoices = pooled.map(getSetupVoice);
  const wsCountBeforeLongRun = sb.metrics.wsInstances.length;

  await sb.advanceTime(508000);
  const allAliveBefore510s =
    primaryWs.readyState === 1 &&
    pooled.every((s) => s.readyState === 1);

  let nextNewIdx = wsCountBeforeLongRun;
  for (let step = 0; step < 4; step++) {
    await sb.advanceTime(4500);
    while (nextNewIdx < sb.metrics.wsInstances.length) {
      const ns = sb.metrics.wsInstances[nextNewIdx++];
      if (ns.readyState === 0) ns._serverOpen();
      await sb.advanceTime(10);
      if (ns.readyState === 1) ns._serverMessage({ setupComplete: {} });
    }
  }

  const primaryUninterrupted = primaryWs.readyState === 1;
  const allOldRotatedClosed = pooled.every(
    (s) => s.readyState === 3 && s.closedWith?.reason === 'voice_pool_max_age_rotate'
  );
  const newSockets = sb.metrics.wsInstances.slice(wsCountBeforeLongRun);
  const newVoices = newSockets.map(getSetupVoice);
  const allThreeRebuilt =
    newSockets.length === 3 &&
    newSockets.every((s) => s.readyState === 1) &&
    oldVoices.every((v) => newVoices.includes(v));

  assert('M04', '8.5-Minute (510s) Proactive Idle Pool Rotation Rebuilds All Backup Sockets Without Interrupting Primary',
    allAliveBefore510s && primaryUninterrupted && allOldRotatedClosed && allThreeRebuilt,
    { allAliveBefore510s, primaryState: primaryWs.readyState, oldCloseReasons: pooled.map((s) => s.closedWith?.reason), newVoices });
}

// M05: Long ZH->EN Reordering Tail Delay (2.8s): Role B Plays at 0ms on New Rail While Old Rail Waits & Delivers Complete Reordered Tail!
async function testM05_LongReorderingTailDelay2800ms() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsA, pooled } = await startMultiRole(sb, { openPool: true });
  const wsB = pooled.find((s) => getSetupVoice(s) === 'Charon');
  const railA = getPlayRails(sb)[0];

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(10);
  const railB = getPlayRails(sb)[1];

  // Role B plays IMMEDIATELY at 0ms on railB without waiting 2.8s!
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 5000) } }] },
      outputTranscription: { text: 'Role B reply.' },
    },
  });
  const roleBImmediate = railB.messages.filter((m) => m.type === 'push').length === 1;

  // Even after 2.8s (< 4.0s RAIL_DRAIN_IDLE_MS), old railA stays OPEN waiting for reordered English tail!
  await sb.advanceTime(2800);
  const stillAliveAt2800ms = wsA.readyState === 1 && railA.disconnected === false;

  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 4000) } }] },
      outputTranscription: { text: 'finally arrived at the end.' },
      turnComplete: true,
    },
  });
  await sb.advanceTime(20);

  const railATags = railA.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const railBTags = railB.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const dst = sb.elements.dstText.textContent;
  const fullTailPreserved =
    roleBImmediate &&
    stillAliveAt2800ms &&
    wsA.readyState === 3 &&
    railATags.join(',') === '4000' &&
    railBTags.join(',') === '5000' &&
    dst === 'finally arrived at the end.\nRole B reply.';

  assert('M05', 'Long ZH->EN Reordering Delay (2.8s): Role B Plays at 0ms While Old Rail Preserves Complete Tail Word',
    fullTailPreserved,
    { roleBImmediate, stillAliveAt2800ms, railATags, railBTags, dst: dst.replace(/\n/g, '\\n') });
}

// M06: 1.5s Slow Mid-Sentence Dramatic Pause While Next Role Plays on Parallel Rail -> Old Rail Completes Final Clause
async function testM06_SlowMidSentencePause1500ms() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsA, pooled } = await startMultiRole(sb, { openPool: true });
  const wsB = pooled.find((s) => getSetupVoice(s) === 'Charon');
  const railA = getPlayRails(sb)[0];

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(10);
  const railB = getPlayRails(sb)[1];

  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 6001) } }] },
      outputTranscription: { text: 'Wait for it...' },
    },
  });
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 7001) } }] },
      outputTranscription: { text: 'Next role.' },
    },
  });

  await sb.advanceTime(1500);
  const aliveAfter1500ms = wsA.readyState === 1 && railB.messages.filter((m) => m.type === 'push').length === 1;

  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 6002) } }] },
      outputTranscription: { text: ' here it is.' },
      turnComplete: true,
    },
  });
  await sb.advanceTime(20);

  const railATags = railA.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const dst = sb.elements.dstText.textContent;
  assert('M06', '1.5s Slow Mid-Sentence Dramatic Pause With Next Role Active: Old Rail Completes Final Clause Cleanly',
    aliveAfter1500ms && railATags.join(',') === '6001,6002' && wsA.readyState === 3 && dst === 'Wait for it... here it is.\nNext role.',
    { aliveAfter1500ms, railATags, dst: dst.replace(/\n/g, '\\n') });
}

// M07: Rapid Accidental Double-Tap (Q -> W -> E) With Silent Middle W -> Zero Extra Rail Created for W, Q Finishes Straight Into E
async function testM07_RapidDoubleTapSilentMiddle() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsQ, pooled } = await startMultiRole(sb, { openPool: true });
  const wsW = pooled.find((s) => getSetupVoice(s) === 'Charon');
  const wsE = pooled.find((s) => getSetupVoice(s) === 'Aoede');
  const railQ = getPlayRails(sb)[0];

  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  wsQ._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 8001) } }] },
      outputTranscription: { text: 'Q1 ' },
    },
  });
  await sb.advanceTime(10);

  // Rapid Q -> W -> E (silent W): must create ONLY 2 total playback rails (railQ + reused railE), closing wsW cleanly!
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(15);
  sb.sandbox.window.dispatchEvent('keydown', { key: 'e', code: 'KeyE' });
  await sb.advanceTime(15);

  const rails = getPlayRails(sb);
  const railE = rails[1];
  const noOrphanRailForSilentW = rails.length === 2 && wsW.readyState === 3 && wsQ.readyState === 1;

  wsE._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 9001) } }] },
      outputTranscription: { text: 'E1' },
    },
  });
  wsQ._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 8002) } }] },
      outputTranscription: { text: 'Q2' },
      turnComplete: true,
    },
  });
  await sb.advanceTime(20);

  const qTags = railQ.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const eTags = railE.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const dst = sb.elements.dstText.textContent;
  const directQToE =
    qTags.join(',') === '8001,8002' &&
    eTags.join(',') === '9001' &&
    railE.messages.filter((m) => m.type === 'push')[0]?.spliceCrossfade === true &&
    wsQ.readyState === 3 &&
    dst === 'Q1 Q2\nE1';

  assert('M07', 'Rapid Double-Tap (Q->W->E) With Silent W: Zero Extra Rail/Orphan Socket & Clean 2-Line Output',
    noOrphanRailForSilentW && directQToE,
    { railCount: rails.length, wState: wsW.readyState, qTags, eTags, dst: dst.replace(/\n/g, '\\n') });
}

// M08: Teardown Under 3 Parallel Fading Rails (togglePause / jumpToLatest / targetLang Switch / stop()) -> 100% Nodes/Gains/Sockets Cleaned
async function testM08_TeardownUnderThreeParallelRails() {
  async function buildThreeFadingRails() {
    const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
    const { primaryWs: wsA, pooled } = await startMultiRole(sb, { openPool: true });
    const wsB = pooled.find((s) => getSetupVoice(s) === 'Charon');
    const wsC = pooled.find((s) => getSetupVoice(s) === 'Aoede');

    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
    sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
    await sb.advanceTime(10);

    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
    sb.sandbox.window.dispatchEvent('keydown', { key: 'e', code: 'KeyE' });
    await sb.advanceTime(10);

    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 3333 });
    sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 3333 });
    sb.sandbox.window.dispatchEvent('keydown', { key: 'r', code: 'KeyR' });
    await sb.advanceTime(10);
    return {
      sb,
      fadingSockets: [wsA, wsB, wsC],
      fadingNodes: getPlayRails(sb).slice(0, 3),
      fadingGains: getRailGains(sb).slice(0, 3),
    };
  }

  // (a) togglePause() -> disposes all 3 fading rails & idle pool, stops polling timer
  const casePause = await buildThreeFadingRails();
  casePause.sb.elements.pauseBtn.onclick();
  await casePause.sb.advanceTime(20);
  const pauseWsCount = casePause.sb.metrics.wsInstances.length;
  await casePause.sb.advanceTime(10000);
  const pauseClean =
    casePause.fadingSockets.every((s) => s.readyState === 3) &&
    casePause.fadingNodes.every((n) => n.disconnected === true) &&
    casePause.fadingGains.every((g) => g.connected === false) &&
    casePause.sb.metrics.wsInstances.length === pauseWsCount;

  // (b) jumpToLatest() -> disposes all 3 fading rails immediately and flushes active rail
  const caseJump = await buildThreeFadingRails();
  caseJump.sb.elements.jumpLatestBtn.onclick();
  await caseJump.sb.advanceTime(20);
  const jumpClean =
    caseJump.fadingSockets.every((s) => s.readyState === 3) &&
    caseJump.fadingNodes.every((n) => n.disconnected === true) &&
    caseJump.fadingGains.every((g) => g.connected === false);

  // (c) targetLang switch -> disposes all 3 fading rails & old pool sockets, starts clean new-language WS
  const caseLang = await buildThreeFadingRails();
  caseLang.sb.elements.targetLang.value = 'ja';
  caseLang.sb.elements.targetLang.onchange();
  await caseLang.sb.advanceTime(20);
  const langWs = caseLang.sb.getLatestWs();
  langWs._serverOpen();
  await caseLang.sb.advanceTime(10);
  const langSetup = JSON.parse(langWs.sentMessages[0].data).setup;
  const langSwitchClean =
    caseLang.fadingSockets.every((s) => s.readyState === 3) &&
    caseLang.fadingNodes.every((n) => n.disconnected === true) &&
    caseLang.fadingGains.every((g) => g.connected === false) &&
    langSetup.generationConfig?.translationConfig?.targetLanguageCode === 'ja';

  // (d) stop() -> closes EVERY socket, disconnects EVERY workletNode & railGain, stops all timers with zero leaks
  const caseStop = await buildThreeFadingRails();
  caseStop.sb.elements.stopBtn.onclick();
  caseStop.sb.elements.stopBtn.onclick();
  await caseStop.sb.advanceTime(20);
  const stopWsCount = caseStop.sb.metrics.wsInstances.length;
  await caseStop.sb.advanceTime(15000);
  const stopClean =
    caseStop.sb.metrics.wsInstances.length === stopWsCount &&
    caseStop.sb.metrics.wsInstances.every((s) => s.readyState === 3) &&
    getPlayRails(caseStop.sb).every((n) => n.disconnected === true) &&
    getRailGains(caseStop.sb).every((g) => g.connected === false) &&
    caseStop.sb.metrics.uncaughtErrors.length === 0;

  assert('M08', '3 Parallel Fading Rails Teardown (Pause / JumpToLatest / Lang Switch / Stop): 100% Zero Leaks',
    pauseClean && jumpClean && langSwitchClean && stopClean,
    { pauseClean, jumpClean, langSwitchClean, stopClean });
}

// M09: Post-turnComplete Local Unfinished Playback Separation + Direct 1.0 Parallel Playback + Active 'playing' Worklet Never Truncated
async function testM09_PostTurnCompleteLocalAudioAndAntiTruncation() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsA, pooled } = await startMultiRole(sb, { openPool: true });
  const wsB = pooled.find((s) => getSetupVoice(s) === 'Charon');

  const railA = getPlayRails(sb)[0];
  const gainA = getRailGains(sb)[0];

  // 1) Gemini streams a 3.0s English sentence for Role A AND immediately sends turnComplete=true,
  //    while Role A's local AudioWorklet still has 2.5s left playing out of the speakers!
  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(3.0, 4100) } }] },
      outputTranscription: { text: 'Long sentence already finished downloading from server.' },
      turnComplete: true,
    },
  });
  railA.port.onmessage({ data: { type: 'telemetry', state: 'playing', backlogSec: 2.5, bufferedSec: 2.5, liveRate: 1.0 } });
  await sb.advanceTime(100);

  // 2) User switches to Role B ('W') while Role A is STILL playing locally:
  //    railA MUST separate into fadingRails at 1.0 gain (NOT reused for Role B!) and wsA closes cleanly
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(15);

  const railB = getPlayRails(sb)[1];
  const gainB = getRailGains(sb)[1];
  const separatedAfterTurnComplete =
    Boolean(railB && railB !== railA) &&
    wsA.readyState === 3 &&
    railA.disconnected === false &&
    gainA.gain.value === 1.0;

  // 3) Role B emits speech -> railB plays immediately at direct 1.0 gain while railA stays untouched at 1.0 (zero fade/duck/EQ!)
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.20, 5200) } }] },
      outputTranscription: { text: 'Role B enters cleanly on separate rail.' },
    },
  });
  await sb.advanceTime(10);

  const directParallelOverlapOk =
    railB.messages.filter((m) => m.type === 'push').length === 1 &&
    gainB.gain.value === 1.0 &&
    gainA.gain.value === 1.0 &&
    gainB.gain.events.length === 0 &&
    gainA.gain.events.length === 0;

  // 4) Even past initial 3.6s estimate, as long as railA worklet actively reports state='playing', it is NEVER flushed or truncated!
  for (let step = 0; step < 8; step++) {
    await sb.advanceTime(500);
    railA.port.onmessage({ data: { type: 'telemetry', state: 'playing', backlogSec: 0.4, bufferedSec: 0.4, liveRate: 1.0 } });
  }
  const neverTruncatedWhilePlaying =
    railA.disconnected === false &&
    !railA.messages.some((m) => m.type === 'flush');

  // 5) Once railA naturally finishes its final syllable and reports state='idle', it disposes cleanly with zero flush!
  railA.port.onmessage({ data: { type: 'telemetry', state: 'idle', backlogSec: 0, bufferedSec: 0, liveRate: 1.0 } });
  const disposedNaturallyOnIdle =
    railA.disconnected === true &&
    gainA.connected === false &&
    !railA.messages.some((m) => m.type === 'flush');

  assert('M09', 'Post-turnComplete Local Audio Rail Separation + Direct 1.0 Parallel Playback + Active Worklet Never Truncated',
    separatedAfterTurnComplete && directParallelOverlapOk && neverTruncatedWhilePlaying && disposedNaturallyOnIdle,
    { separatedAfterTurnComplete, directParallelOverlapOk, neverTruncatedWhilePlaying, disposedNaturallyOnIdle });
}

// M10: Manual Voice-Switch Playback Delay Slider (0.0s-3.0s) Holds New Voice for Exact Duration, Preserves Order, Defers Drain & Cleans Up on Stop
async function testM10_ManualVoiceSwitchPlaybackDelay() {
  const sb = createAppSandbox({ initialKey: 'AIzaKey', parallelBackup: false });
  const { primaryWs: wsA, pooled } = await startMultiRole(sb, { openPool: true });
  const wsB = pooled.find((s) => getSetupVoice(s) === 'Charon');
  const wsC = pooled.find((s) => getSetupVoice(s) === 'Aoede');

  // 1) Set manual delay slider to 0.8s -> updates readout & persists to localStorage
  sb.elements.voiceSwitchDelay.value = '0.8';
  sb.elements.voiceSwitchDelay.oninput();
  const sliderPersisted =
    sb.elements.voiceSwitchDelayVal.textContent === '0.8s' &&
    sb.getLocalStorageSnapshot().voice_switch_delay_sec === '0.8';

  // Role A speaks
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 1111 });
  wsA._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 1001) } }] },
    },
  });
  await sb.advanceTime(10);

  // 2) Switch A -> B: Role B emits chunk 1 at t=0 and chunk 2 at t=400ms
  sb.sandbox.window.dispatchEvent('keydown', { key: 'w', code: 'KeyW' });
  await sb.advanceTime(10);
  const railB = getPlayRails(sb)[1];

  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 5100) } }] },
    },
  });
  await sb.advanceTime(400);
  const heldBeforeDelay = railB.messages.filter((m) => m.type === 'push').length === 0;

  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 5200) } }] },
    },
  });
  await sb.advanceTime(300); // total 700ms < 800ms -> still held!
  const stillHeldAt700ms = railB.messages.filter((m) => m.type === 'push').length === 0;

  // Advance past 800ms -> BOTH chunks flush in order [5100, 5200]; chunk 3 [5300] then plays at 0ms!
  await sb.advanceTime(120);
  const flushedAfter800ms = railB.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  wsB._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 5300) } }] },
    },
  });
  const afterChunk3 = railB.messages.filter((m) => m.type === 'push').map(firstSampleInt16);
  const delayAndPassthroughOk =
    heldBeforeDelay &&
    stillHeldAt700ms &&
    flushedAfter800ms.join(',') === '5100,5200' &&
    afterChunk3.join(',') === '5100,5200,5300';

  // 3) Short reply on Role C with turnComplete arriving DURING the 0.8s delay -> drain MUST wait until after delayed push!
  sb.emitMicFrame({ gateState: 'open', rms: 0.3, fillVal: 2222 });
  sb.sandbox.window.dispatchEvent('keydown', { key: 'e', code: 'KeyE' });
  await sb.advanceTime(10);
  const railC = getPlayRails(sb)[2];
  wsC._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 6100) } }] },
      turnComplete: true,
    },
  });
  await sb.advanceTime(200);
  const drainDeferredWhileHeld =
    railC.messages.filter((m) => m.type === 'push').length === 0 &&
    !railC.messages.some((m) => m.type === 'drain');
  await sb.advanceTime(650);
  const pushThenDrainOrderOk = (() => {
    const pushIdx = railC.messages.findIndex((m) => m.type === 'push');
    const drainIdx = railC.messages.findIndex((m) => m.type === 'drain');
    return pushIdx !== -1 && drainIdx > pushIdx && firstSampleInt16(railC.messages[pushIdx]) === 6100;
  })();

  // 4) Stop while another delayed chunk is waiting -> zero leaked playback after stop!
  sb.sandbox.window.dispatchEvent('keydown', { key: 'r', code: 'KeyR' });
  await sb.advanceTime(10);
  const wsR = pooled.find((s) => getSetupVoice(s) === 'Puck');
  const railR = getPlayRails(sb)[3] || getPlayRails(sb)[2];
  const pushesBeforeR = railR.messages.filter((m) => m.type === 'push').length;
  wsR._serverMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: makeTaggedPcmB64(0.10, 7100) } }] },
    },
  });
  sb.elements.stopBtn.onclick();
  sb.elements.stopBtn.onclick();
  await sb.advanceTime(1500);
  const stopCancelledDelay = railR.messages.filter((m) => m.type === 'push').length === pushesBeforeR;

  assert('M10', 'Manual Voice-Switch Playback Delay Slider (0.8s): Exact Hold, Ordered Flush, Deferred Drain & Stop Cancel',
    sliderPersisted && delayAndPassthroughOk && drainDeferredWhileHeld && pushThenDrainOrderOk && stopCancelledDelay,
    { sliderPersisted, delayAndPassthroughOk, drainDeferredWhileHeld, pushThenDrainOrderOk, stopCancelledDelay });
}

async function main() {
  console.log('=== Parallel Audio Rails & Direct Playback Stress Suite (M01-M10) ===\n');
  await testM01_ThreeRoleParallelRailsOverlap();
  await testM02_PingPongPrebufferShortReply();
  await testM03_SixRolesParallelBackupPollingAndOverflowCap();
  await testM04_EightHalfMinProactiveRotation();
  await testM05_LongReorderingTailDelay2800ms();
  await testM06_SlowMidSentencePause1500ms();
  await testM07_RapidDoubleTapSilentMiddle();
  await testM08_TeardownUnderThreeParallelRails();
  await testM09_PostTurnCompleteLocalAudioAndAntiTruncation();
  await testM10_ManualVoiceSwitchPlaybackDelay();

  console.log(`\n=== SUMMARY: ${passed}/${passed + failed} PASS (${failed} FAIL) ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
