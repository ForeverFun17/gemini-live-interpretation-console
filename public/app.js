(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // ---------- 协议与音频常量 ----------
  const DEFAULT_TRANSLATE_MODEL = 'models/gemini-4-live-translate';
  const OUT_RATE = 24000;
  const DIRECT_URL =
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  const GEMINI_BIDI_PATH =
    '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

  // 固定均衡最优节奏参数
  const SMOOTH_BATCH_SIZE = 2;          // 2 帧 (128ms) 平滑合包
  const CADENCE_ALLOWANCE_SEC = 1.0;

  // W3C WebAudio BiquadFilterNode highpass/lowpass Q 单位为 dB
  const BW4_Q1_DB = 20 * Math.log10(0.5411961); // -5.3330 dB
  const BW4_Q2_DB = 20 * Math.log10(1.3065630); // +2.3228 dB
  const BW2_Q_DB = -3.0103;                     // 2 阶 Butterworth

  // WebSocket 上行背压、双线并行热备与连贯对齐阈值
  const WS_BACKPRESSURE_SOFT_BYTES = 64 * 1024;   // >64KB (~1.5s): 跳过静音帧
  const WS_BACKPRESSURE_HARD_BYTES = 192 * 1024;  // >192KB (~4.5s): 丢弃最旧未发音频防雪崩
  const WS_CONGESTION_RECONNECT_MS = 5000;        // 持续严重拥塞 5s 主动重建或切备线
  const PREBUFFER_MAX_FRAMES = 12;                // ~768ms
  const PREBUFFER_TTL_MS = 1500;                  // 丢弃超过 1.5s 的陈旧预录帧
  const CADENCE_FLUSH_TIMEOUT_MS = 180;           // 尾帧超时自动冲刷
  const STANDBY_BUFFER_TTL_MS = 8000;             // 备线滚动缓存保留 8s
  const STANDBY_BUFFER_MAX_ITEMS = 240;           // 备线最多保留 240 包
  const TURN_SILENCE_RESET_MS = 1800;             // 双方静音 >1.8s 复位新语音回合纪元
  const PROMOTED_SKIP_MAX_SEC = 1.5;              // 备线落后于主路时最多静默裁剪 1.5s
  const RECENT_DST_MAX_CHARS = 360;               // 主路最近译文滚动尾长度
  const WATCHDOG_INTERVAL_MS = 500;               // 主路假死看门狗检测间隔
  const WATCHDOG_BACKUP_ACTIVE_MS = 1500;         // 备路近 1.5s 有活动音频
  const WATCHDOG_PRIMARY_STALL_MS = 4500;         // 主路超过 4.5s 无任何下行消息
  const RTT_HISTORY_MAX = 60;                     // 最近 60 秒实时延迟滑动窗口
  const RTT_PROBE_INTERVAL_MS = 1000;             // 每秒实时 RTT 采样
  const RTT_PROBE_TIMEOUT_MS = 900;               // 900ms 超时保护防堆积

  const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  // 清理旧版可能残留在 localStorage 的反代地址与已废弃偏好，确保链接绝不落盘
  try {
    localStorage.removeItem('hf_relay_url');
    localStorage.removeItem('preferred_cadence');
    localStorage.removeItem('preferred_engine_mode');
  } catch (_) {}

  const VOICE_OPTIONS_I18N = {
    auto: { zh: 'Auto / 跟随原声韵律', en: 'Auto (Follow Speaker Prosody)' },
    Kore: { zh: 'Kore (坚定清晰 · 标准女声)', en: 'Kore (Firm · Clear Female)' },
    Aoede: { zh: 'Aoede (柔和自然 · 轻快女声)', en: 'Aoede (Breezy · Warm Female)' },
    Zephyr: { zh: 'Zephyr (明亮流畅 · 轻快女声)', en: 'Zephyr (Bright · Fluent Female)' },
    Leda: { zh: 'Leda (青春清亮 · 活力女声)', en: 'Leda (Youthful · Fresh Female)' },
    Charon: { zh: 'Charon (庄重浑厚 · 演说男声)', en: 'Charon (Informative · Deep Male)' },
    Puck: { zh: 'Puck (自然亲切 · 轻快男声)', en: 'Puck (Upbeat · Natural Male)' },
    Fenrir: { zh: 'Fenrir (低沉铿锵 · 有力男声)', en: 'Fenrir (Excitable · Baritone Male)' },
    Orus: { zh: 'Orus (沉稳干练 · 坚定男声)', en: 'Orus (Firm · Steady Male)' },
    Callirrhoe: { zh: 'Callirrhoe (从容随和 · 舒缓女声)', en: 'Callirrhoe (Easy-going · Relaxed)' },
    Autonoe: { zh: 'Autonoe (明朗清脆 · 亮丽女声)', en: 'Autonoe (Bright · Crisp)' },
    Enceladus: { zh: 'Enceladus (气声柔和 · 温润嗓音)', en: 'Enceladus (Breathy · Soft)' },
    Iapetus: { zh: 'Iapetus (吐字清晰 · 播音男声)', en: 'Iapetus (Clear · Articulate)' },
    Umbriel: { zh: 'Umbriel (随和平稳 · 自然中音)', en: 'Umbriel (Easy-going · Smooth)' },
    Algieba: { zh: 'Algieba (丝滑圆润 · 磁性男声)', en: 'Algieba (Smooth · Polished)' },
    Despina: { zh: 'Despina (顺滑温婉 · 柔和女声)', en: 'Despina (Smooth · Gentle)' },
    Erinome: { zh: 'Erinome (清澈利落 · 清晰女声)', en: 'Erinome (Clear · Precise)' },
    Algenib: { zh: 'Algenib (微沙质感 · 沉厚男声)', en: 'Algenib (Gravelly · Textured)' },
    Rasalgethi: { zh: 'Rasalgethi (娓娓道来 · 资讯播报)', en: 'Rasalgethi (Informative · Narrative)' },
    Laomedeia: { zh: 'Laomedeia (明快上扬 · 活泼女声)', en: 'Laomedeia (Upbeat · Lively)' },
    Achernar: { zh: 'Achernar (轻柔温润 · 细腻女声)', en: 'Achernar (Soft · Delicate)' },
    Alnilam: { zh: 'Alnilam (笃定有力 · 权威男声)', en: 'Alnilam (Firm · Authoritative)' },
    Schedar: { zh: 'Schedar (平稳均衡 · 沉静播音)', en: 'Schedar (Even · Balanced)' },
    Gacrux: { zh: 'Gacrux (成熟稳重 · 大气嗓音)', en: 'Gacrux (Mature · Composed)' },
    Pulcherrima: { zh: 'Pulcherrima (大方直率 · 洪亮嗓音)', en: 'Pulcherrima (Forward · Expressive)' },
    Achird: { zh: 'Achird (友善亲和 · 温暖嗓音)', en: 'Achird (Friendly · Approachable)' },
    Zubenelgenubi: { zh: 'Zubenelgenubi (松弛日常 · 自然口语)', en: 'Zubenelgenubi (Casual · Conversational)' },
    Vindemiatrix: { zh: 'Vindemiatrix (温和优雅 · 柔和女声)', en: 'Vindemiatrix (Gentle · Warm)' },
    Sadachbia: { zh: 'Sadachbia (生动灵动 · 富有感染力)', en: 'Sadachbia (Lively · Energetic)' },
    Sadaltager: { zh: 'Sadaltager (博学沉稳 · 讲解男声)', en: 'Sadaltager (Knowledgeable · Steady)' },
    Sulafat: { zh: 'Sulafat (温暖醇厚 · 亲切女声)', en: 'Sulafat (Warm · Inviting)' },
  };

  // 与 index.html 保持一致：纯时长显示（含新增 1.00s 档位）
  const JITTER_OPTIONS_I18N = {
    '0.08': { zh: '0.08s', en: '0.08s' },
    '0.45': { zh: '0.45s', en: '0.45s' },
    '0.85': { zh: '0.85s', en: '0.85s' },
    '1.0': { zh: '1.00s', en: '1.00s' },
    '1.5': { zh: '1.50s', en: '1.50s' },
    '2.4': { zh: '2.40s', en: '2.40s' },
  };

  const SUB_FONT_STEPS = [
    { size: '13px', line: '20px' },
    { size: '14px', line: '22px' },
    { size: '16px', line: '25px' },
    { size: '18px', line: '28px' },
    { size: '20px', line: '31px' },
  ];

  const FORBIDDEN_HOTKEYS = new Set([
    'Control', 'Meta', 'Alt', 'Shift', 'Enter', 'Tab', 'Escape', 'CapsLock', 'Dead', 'Unidentified',
  ]);

  const DEFAULT_MULTI_VOICE_SLOTS = [
    { id: 'role_1', label: '角色A', key: 'Q', voice: 'Kore' },
    { id: 'role_2', label: '角色B', key: 'W', voice: 'Charon' },
    { id: 'role_3', label: '角色C', key: 'E', voice: 'Aoede' },
    { id: 'role_4', label: '角色D', key: 'R', voice: 'Puck' },
  ];
  const MULTI_VOICE_KEY_POOL = ['Q', 'W', 'E', 'R', 'T', 'Y', '1', '2', '3', '4', '5', '6'];
  const MULTI_VOICE_MIN_SLOTS = 2;
  const MULTI_VOICE_MAX_SLOTS = 6;

  let currentLang = localStorage.getItem('app_lang') || 'zh';

  // ---------- Headless CMS 安全封装 ----------
  const t = (key, fallback = '') => {
    if (window.UI_CMS?.t) {
      const val = window.UI_CMS.t(key, currentLang, '');
      if (val) return val;
    }
    const item = window.UI_CMS?.getConfig?.()?.[key];
    if (item?.text) {
      return item.text[currentLang] ?? item.text['zh'] ?? fallback;
    }
    return fallback;
  };
  const escapeHtml = (s) => (
    window.UI_CMS?.escapeHtml
      ? window.UI_CMS.escapeHtml(s)
      : String(s ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;')
  );
  const renderIcon = (iconName, cls = '') => window.UI_CMS?.renderIcon?.(iconName, cls) || '';

  function setDynamic(el, keyOrRaw, isRaw = false) {
    if (!el) return;
    if (window.UI_CMS?.setDynamic) {
      window.UI_CMS.setDynamic(el, keyOrRaw, isRaw);
      return;
    }
    if (isRaw) {
      el.setAttribute('data-ui-raw', '1');
      el.textContent = String(keyOrRaw ?? '');
    } else {
      el.removeAttribute('data-ui-raw');
      el.setAttribute('data-ui-dynamic', keyOrRaw);
      el.textContent = t(keyOrRaw, keyOrRaw);
    }
  }

  // ---------- DOM 引用 ----------
  const ui = {
    langToggle: $('langToggleBtn'),
    status: $('status'),
    msg: $('msg'),
    sessionTimer: $('sessionTimer'),

    // 底部健康度与实时遥测监控条
    healthMonitorBar: $('healthMonitorBar'),
    hmHealthBadge: $('hmHealthBadge'),
    hmLiveRtt: $('hmLiveRtt'),
    hmAvgRtt: $('hmAvgRtt'),
    hmMinRtt: $('hmMinRtt'),
    hmMaxRtt: $('hmMaxRtt'),
    hmRouteLoad: $('hmRouteLoad'),
    hmTraffic: $('hmTraffic'),

    targetLang: $('targetLang'),
    voiceSelect: $('voiceSelect'),

    // 多角色音色快捷键与自定义弹窗
    multiVoiceEnable: $('multiVoiceEnable'),
    multiVoiceRack: $('multiVoiceRack'),
    multiVoiceGrid: $('multiVoiceGrid'),
    voiceSwitchDelay: $('voiceSwitchDelay'),
    voiceSwitchDelayVal: $('voiceSwitchDelayVal'),
    multiVoiceConfigBtn: $('multiVoiceConfigBtn'),
    multiVoiceModal: $('multiVoiceModal'),
    mvModalTitle: $('mvModalTitle'),
    mvModalCloseBtn: $('mvModalCloseBtn'),
    mvSlotList: $('mvSlotList'),
    mvModalHint: $('mvModalHint'),
    mvAddSlotBtn: $('mvAddSlotBtn'),
    mvResetSlotsBtn: $('mvResetSlotsBtn'),
    mvDoneBtn: $('mvDoneBtn'),

    audioSourceGroup: $('audioSourceGroup'),
    vol: $('volume'),
    volNum: $('volNum'),
    micProc: $('micProc'),
    transcripts: $('transcripts'),
    echoTargetLang: $('echoTargetLang'),

    advancedDrawer: $('advancedDrawer'),
    advancedSummaryText: $('advancedSummaryText'),
    jitterStateBadge: $('jitterStateBadge'),
    connModeGroup: $('connModeGroup'),
    hfRouteRow: $('hfRouteRow'),
    proxyRouteSelect: $('proxyRouteSelect'),
    parallelBackupEnable: $('parallelBackupEnable'),
    jitterBufferSelect: $('jitterBufferSelect'),
    inDevRow: $('inDevRow'),
    outDevRow: $('outDevRow'),
    inDev: $('inputDevice'),
    outDev: $('outputDevice'),
    code: $('code'),
    codeRow: $('codeRow'),
    key: $('key'),
    keyRow: $('keyRow'),

    start: $('startBtn'),
    pause: $('pauseBtn'),
    stop: $('stopBtn'),

    passthroughBtn: $('passthroughBtn'),
    ptFill: $('ptFill'),
    ptLabel: $('ptLabel'),
    hotkeyBtn: $('hotkeyBtn'),
    hotkeyPrefix: $('hotkeyPrefix'),
    hotkeyKeycap: $('hotkeyKeycap'),

    gateEnable: $('gateEnable'),
    proximityEqEnable: $('proximityEqEnable'),
    clipLed: $('clipLed'),
    gateState: $('gateState'),
    gateThreshold: $('gateThreshold'),
    gateVal: $('gateVal'),
    meter: $('meterBar'),
    peakHoldTick: $('peakHoldTick'),
    gateMarker: $('gateMarker'),
    meterParent: $('meterBar')?.parentElement || null,

    backlog: $('backlog'),
    catchupRate: $('catchupRate'),
    liveRateChip: $('liveRateChip'),
    jumpLatest: $('jumpLatestBtn'),
    reconnects: $('reconnects'),

    subs: $('subs'),
    src: $('srcText'),
    dst: $('dstText'),
    clearSubsBtn: $('clearSubsBtn'),
    subScrollLockBtn: $('subScrollLockBtn'),
    subFontDecBtn: $('subFontDecBtn'),
    subFontIncBtn: $('subFontIncBtn'),
  };

  // ---------- 核心状态变量 ----------
  let cfg = {
    model: DEFAULT_TRANSLATE_MODEL,
    translateModel: DEFAULT_TRANSLATE_MODEL,
    targetLanguage: 'en',
    requiresCode: false,
    configured: false,
    proxyRoutes: [],
    openKeyBlocked: false,
  };

  // 方式 A 严格内存闭包：仅运行时内存持有 route.id -> route.url，绝不写入存储/DOM/日志
  let proxyRoutesMeta = [];          // Array<{ id: string, name: string }>
  const routeUrlsById = new Map();   // route.id -> route.url
  const routeRttById = new Map();    // route.id -> { ok: boolean, rtt: number }
  const routeOutputSecById = new Map(); // route.id -> 实际推入前端播放器的输出时长 (s)
  let selectedRouteId = localStorage.getItem('preferred_proxy_route') || 'auto';
  let parallelBackupEnabled = localStorage.getItem('parallel_backup_enable') === '1';
  let activeRoute = null;            // { id, name } | null
  let backupRoute = null;            // { id, name } | null

  // 实时 RTT 滑动窗口与流量遥测
  let rttHistory = [];               // Array<{ ok: boolean, rtt: number, ts: number }>
  let rttMonitorTimer = null;
  let rttProbeInFlight = false;
  let rttTickCounter = 0;
  let secondaryProbeIdx = 0;
  let txBytes = 0;
  let rxBytes = 0;
  let lastTrafficRenderMs = 0;
  let trafficRenderTimer = null;

  let running = false;
  let starting = false;
  let isPaused = false;
  let ready = false;
  let everReady = false;

  // 主通道与 goAway 预热通道
  let ws = null;
  let sessionGen = 0;
  let standbyWs = null;
  let standbyGen = 0;
  let standbyTimer = null;

  // 双线并行热备通道 + 语音连贯性对齐状态（"1234567 -> 8" 精确接力）
  let backupWs = null;
  let backupGen = 0;
  let backupReady = false;
  let backupHandshakeTimer = null;
  let backupRefillTimer = null;
  let watchdogTimer = null;
  let standbyPcmBuffer = [];         // Array<{ b64: string, durSec: number, cumSec: number, ts: number }>
  let standbySubBuffer = [];         // Array<{ src: string, dst: string, ts: number }>
  let standbyTextSpans = [];         // Array<{ text: string, startChar: number, endChar: number, cumAudioSec: number, ts: number }>
  let primaryTurnAudioSec = 0;
  let backupTurnAudioSec = 0;
  let primaryTurnDone = false;
  let backupTurnDone = false;
  let primaryRecentDst = '';
  let backupRecentDst = '';
  let promotedSkipAudioSec = 0;
  let promotedSkipTextTail = '';
  let pendingSpliceCrossfade = false;
  let lastPrimaryAudioAt = 0;
  let lastPrimarySubAt = 0;
  let primaryLastMsgAt = 0;
  let backupLastAudioAt = 0;
  let lastUplinkSpeechAt = 0;
  let currentWsSentAudio = false;

  // 平行直出音频导轨（另一路有音频立即直接播放，旧音色未播完也不停止，取消全部渐变与压低）
  const MAX_FADING_RAILS = 8;                    // 高于最多 6 角色槽位上限，日常多角色轮换绝不停止未播完旧轨
  const RAIL_DRAIN_IDLE_MS = 4000;               // 旧导轨 WS 空闲 4s 兜底收口
  const RAIL_DRAIN_MAX_MS = 12000;               // 旧导轨 WS 硬上限 12s 防挂起
  const RAIL_DISPOSE_GRACE_MS = 600;             // 旧导轨发完 drain 后等待剩余缓冲播完的回收宽限
  const RAIL_MAX_PLAY_WAIT_MS = 32000;           // 匹配 Worklet 32s 环形缓冲满载上限，严禁提前掐断长句
  const VOICE_LEADING_TRIM_MAX_SEC = 1.2;        // 新角色首包最多裁除 1.2s 头部空白静音
  let railIdSeq = 0;
  let activeRail = null;                         // 当前主导轨
  let fadingRails = [];                          // 后台续播旧导轨池 Array<Rail>（保持原音量播完自动回收）
  let pendingVoiceLeadingTrim = false;
  let voiceLeadingTrimmedSec = 0;
  let voiceDrainTailSilencePayload = '';         // 400ms (6400 采样) 纯零 16kHz PCM 尾静音

  // 平行分轨字幕段落表（纯 textContent 渲染、零子 DOM，避免双轨同时播报时字幕互相穿插串词）
  let srcSegments = [];                          // Array<{ text: string }>
  let dstSegments = [];                          // Array<{ text: string }>

  // 零 Token 空闲音色热池 + 单一定时器轮询式错峰保活（每 4.5s 仅保活最旧 1 路，8.5 分钟主动防握手过期轮换）
  const VOICE_POOL_STAGGER_MS = 180;
  const VOICE_POOL_REWARM_DELAY_MS = 600;
  const VOICE_POOL_HANDSHAKE_TIMEOUT_MS = 12000;
  const VOICE_POOL_MAX_RETRIES = 2;
  const VOICE_POOL_POLL_TICK_MS = 4500;          // 4.5s 单一定时器轮询
  const VOICE_POOL_KEEPALIVE_INTERVAL_MS = 22000;// 单路保活周期 22s（远低于 CF/反代/Gemini 60-100s 超时）
  const VOICE_POOL_MAX_AGE_MS = 510000;          // 8.5 分钟主动轮换防 Gemini ~10 分钟会话上限断连
  const voiceWsPool = new Map();                 // voiceName -> { ws, ready, url, timer, gen, openedAt, lastKeepaliveAt }
  let voicePoolGen = 0;
  let voicePoolWarmTimers = [];
  const voicePoolRetryCounts = new Map();        // voiceName -> number
  let voicePoolKeepaliveTimer = null;
  let voicePoolKeepalivePayload = '';

  let retry = 0;
  let retryTimer = null;
  let handshakeTimer = null;
  let reconnectCount = 0;
  let reconnectTargetSec = 0;
  let currentStatusMode = 'idle'; // 'idle'|'connecting'|'reconnecting'|'live'|'paused'|'error'

  let activeApiKey = '';
  let connUrl = '';

  // Session Resumption 续接句柄
  let sessionResumeHandle = null;
  let sessionResumeSig = '';
  let activeConnectUsedHandle = false;

  // 连接 / 音频源偏好
  let connMode = localStorage.getItem('conn_mode') || 'hf';
  if (connMode === 'relay') connMode = 'hf';
  if (connMode !== 'hf' && connMode !== 'direct') connMode = 'hf';

  let audioSourceMode = 'mic'; // 'mic' | 'system'

  let currentCatchupRate = Math.min(1.35, Math.max(1.0, Number(localStorage.getItem('preferred_catchup_rate')) || 1.35));
  let targetJitterSec = Number(localStorage.getItem('preferred_jitter_sec')) || 0.45;
  let proximityEqEnabled = localStorage.getItem('proximity_eq') !== '0';

  // 上行缓冲与背压监控
  let cadenceBuffer = []; // Array<{ pcm: ArrayBuffer, silent: boolean }>
  let cadenceFlushTimer = null;
  let prebuffer = [];     // Array<{ pcm: ArrayBuffer, ts: number, silent: boolean }>
  let congestionStartMs = 0;

  // WebAudio 采集 & 播放引擎
  let micStream = null;
  let standbyMicReleaseTimer = null;
  let capCtx = null;
  let capNode = null;
  let capSrcNode = null;
  let capDsp = null; // { entryNode, setProximityEq }

  let playCtx = null;
  let playNode = null;
  let gain = null;
  let masterLimiter = null;
  let playSrcNode = null;
  let ptHpFilter = null;
  let passthroughGain = null;

  // 下行播放器遥测与短句兜底放行
  let playWorkletState = 'idle'; // 'idle' | 'buffering' | 'playing'
  let playBufferPct = 0;
  let shortTurnDrainTimer = null;
  let jumpedChipTimer = null;

  // 电平表峰值保持与削波锁定
  let peakHoldRatio = 0;
  let peakHoldUntilMs = 0;
  let clipClearTimer = null;

  // 网络与屏幕常亮 / 计时器
  let netReady = false;
  let checkingNet = false;
  let checkNetworkPromise = null;
  let pendingNetRecheck = false;
  let wakeLock = null;
  let sessionStartMs = 0;
  let sessionClockTimer = null;

  // 直通透传状态 (Pointer Events + GPU scaleX)
  let isPassthrough = false;
  let passthroughLocked = false;
  let activePointerId = null;
  let lastPassthroughDownTime = -Infinity;
  let ptChargeRaf = null;
  let ptChargeStartTime = 0;
  let customHotkey = normalizeHotkeyValue(localStorage.getItem('passthrough_hotkey') || 'Space') || 'Space';
  let isListeningHotkey = false;

  // 多角色音色快切与同页编辑弹窗状态
  const VOICE_SWITCH_DELAY_KEY = 'voice_switch_delay_sec';
  const clampVoiceSwitchDelay = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(3, Math.round(n * 10) / 10);
  };
  let voiceSwitchDelaySec = clampVoiceSwitchDelay(localStorage.getItem(VOICE_SWITCH_DELAY_KEY) ?? 0);
  let multiVoiceEnabled = localStorage.getItem('multi_voice_enabled') === '1';
  let multiVoiceSlots = [];
  let activeMultiVoiceId = localStorage.getItem('multi_voice_active_id') || '';
  let listeningVoiceSlotId = null;
  let activeSessionVoice = '';

  // 二段确认防误触 (停止 & 清屏)
  let stopConfirmArmed = false;
  let stopConfirmTimer = null;
  let clearSubsArmed = false;
  let clearSubsTimer = null;

  // 字幕台滚底与字号
  let subAutoScroll = true;
  let subFontIdx = Math.min(
    SUB_FONT_STEPS.length - 1,
    Math.max(0, Number(localStorage.getItem('sub_font_idx') ?? 1))
  );

  // ---------- 辅助工具 ----------
  function normalizeHotkeyValue(rawKey, rawCode = '') {
    if (rawCode === 'Space' || rawKey === ' ' || rawKey === 'Space' || rawKey === 'Spacebar') {
      return 'Space';
    }
    const k = String(rawKey || '').trim();
    if (!k) return '';
    if (k.length === 1 && /^[a-zA-Z]$/.test(k)) {
      return k.toUpperCase();
    }
    return k;
  }

  function setMsg(text) {
    if (ui.msg) ui.msg.textContent = text || '';
  }

  function setStatus(keyOrRaw, cls, isRaw = false) {
    if (!ui.status) return;
    ui.status.className = 'status ' + cls;
    setDynamic(ui.status, keyOrRaw, isRaw);
  }

  function rmsToMeterRatio(rms) {
    const db = 20 * Math.log10(Math.max(rms || 0, 1e-4));
    return Math.max(0, Math.min(1, (db + 60) / 60));
  }

  function rmsToDbLabel(rms) {
    const db = Math.round(20 * Math.log10(Math.max(rms || 0, 1e-4)));
    return `${db} dB`;
  }

  function setPillGroupActive(groupEl, attrName, value) {
    if (!groupEl) return;
    groupEl.querySelectorAll('.pill-btn').forEach((btn) => {
      const active = btn.getAttribute(attrName) === value;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function isLegacyTranslateModel(model) {
    return /gemini-3\.5-live-translate/i.test(String(model || ''));
  }

  function getActiveTranslateModel() {
    const configured = cfg?.translateModel || cfg?.model;
    if (typeof configured === 'string' && configured.trim()) {
      return configured.trim();
    }
    return DEFAULT_TRANSLATE_MODEL;
  }

  function normalizeTargetLangCode(code) {
    const raw = String(code || '').trim();
    if (!raw) return 'en';
    // 兼容旧版保存的 zh-HK（香港繁体字默认按普通话朗读），统一映射为标准粤语 BCP-47 代码 yue
    if (raw.toLowerCase() === 'zh-hk') return 'yue';
    return raw;
  }

  function getCurrentSessionSig() {
    const lang = normalizeTargetLangCode(ui.targetLang?.value || cfg.targetLanguage || 'en');
    const model = getActiveTranslateModel();
    const voice = isLegacyTranslateModel(model) ? 'legacy' : (ui.voiceSelect?.value || 'auto');
    const echoFlag = ui.echoTargetLang?.checked ? '1' : '0';
    return `${model}|${lang}|${voice}|${echoFlag}`;
  }

  function clearSessionResume() {
    sessionResumeHandle = null;
    sessionResumeSig = '';
    activeConnectUsedHandle = false;
  }

  function formatDurationHMS(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  }

  function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b === 0) return '0 KB';
    if (b < 1024) return `${Math.round(b)} B`;
    if (b < 1024 * 1024) {
      const kb = b / 1024;
      return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
    }
    if (b < 1024 * 1024 * 1024) {
      return `${(b / (1024 * 1024)).toFixed(2)} MB`;
    }
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function getPayloadByteSize(data) {
    if (!data) return 0;
    if (typeof data === 'string') {
      return utf8Encoder ? utf8Encoder.encode(data).byteLength : data.length;
    }
    if (data instanceof ArrayBuffer) return data.byteLength;
    if (ArrayBuffer.isView(data)) return data.byteLength;
    if (typeof data.size === 'number') return data.size;
    return 0;
  }

  function renderTrafficStats(force = false) {
    if (!ui.hmTraffic) return;
    const now = performance.now();
    const elapsed = now - lastTrafficRenderMs;
    if (!force && elapsed < 250) {
      if (!trafficRenderTimer) {
        trafficRenderTimer = setTimeout(() => {
          trafficRenderTimer = null;
          renderTrafficStats(true);
        }, Math.max(16, 250 - elapsed));
      }
      return;
    }
    if (trafficRenderTimer) {
      clearTimeout(trafficRenderTimer);
      trafficRenderTimer = null;
    }
    lastTrafficRenderMs = now;
    ui.hmTraffic.textContent = `↑${formatBytes(txBytes)} · ↓${formatBytes(rxBytes)}`;
  }

  function trackTx(data) {
    txBytes += getPayloadByteSize(data);
    renderTrafficStats(false);
  }

  function trackRx(data) {
    rxBytes += getPayloadByteSize(data);
    renderTrafficStats(false);
  }

  function sendWsTracked(sock, data) {
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    try {
      sock.send(data);
      trackTx(data);
      return true;
    } catch (_) {
      return false;
    }
  }

  function getRouteDisplayNameById(id) {
    if (id === 'direct') return currentLang === 'zh' ? 'Google 直连' : 'Google Direct';
    const meta = proxyRoutesMeta.find((r) => r.id === id);
    if (meta) return meta.name;
    if (activeRoute?.id === id) return activeRoute.name;
    return currentLang === 'zh' ? '反代线路' : 'Proxy';
  }

  function renderRouteOutputLoad() {
    if (!ui.hmRouteLoad) return;
    const entries = [...routeOutputSecById.entries()].filter(([, sec]) => sec > 0);
    if (entries.length === 0) {
      ui.hmRouteLoad.textContent = '--';
      return;
    }
    let total = 0;
    for (const [, sec] of entries) total += sec;
    if (total <= 0) {
      ui.hmRouteLoad.textContent = '--';
      return;
    }

    entries.sort((a, b) => b[1] - a[1]);
    const pcts = entries.map(([, sec]) => Math.round((sec / total) * 100));
    const pctSum = pcts.reduce((a, b) => a + b, 0);
    if (pcts.length > 0 && pctSum !== 100) {
      pcts[0] = Math.max(0, pcts[0] + (100 - pctSum));
    }

    const activeId = connMode === 'hf' ? (activeRoute?.id || 'proxy') : 'direct';
    const labelParts = [];

    if (typeof document.createElement === 'function' && typeof ui.hmRouteLoad.appendChild === 'function') {
      ui.hmRouteLoad.textContent = '';
      entries.forEach(([id], idx) => {
        const chipText = `${getRouteDisplayNameById(id)} ${pcts[idx]}%`;
        labelParts.push(chipText);
        const span = document.createElement('span');
        span.className = id === activeId ? 'hm-load-chip active' : 'hm-load-chip';
        span.textContent = chipText;
        ui.hmRouteLoad.appendChild(span);
      });
    } else {
      entries.forEach(([id], idx) => {
        labelParts.push(`${getRouteDisplayNameById(id)} ${pcts[idx]}%`);
      });
      ui.hmRouteLoad.textContent = labelParts.join(' · ');
    }
  }

  function renderHealthMonitorRtt(latestSample = null) {
    if (latestSample) {
      if (latestSample.ok && Number.isFinite(latestSample.rtt)) {
        const ms = Math.max(1, Math.round(latestSample.rtt));
        const tier = ms < 150 ? 'good' : (ms < 400 ? 'fair' : 'poor');
        if (ui.hmLiveRtt) {
          ui.hmLiveRtt.textContent = `${ms} ms`;
          ui.hmLiveRtt.className = `hm-val ${tier}`;
        }
      } else {
        if (ui.hmLiveRtt) {
          ui.hmLiveRtt.textContent = currentLang === 'zh' ? '超时' : 'Timeout';
          ui.hmLiveRtt.className = 'hm-val poor';
        }
      }
    }

    if (rttHistory.length === 0) {
      if (ui.hmAvgRtt) ui.hmAvgRtt.textContent = '--';
      if (ui.hmMinRtt) ui.hmMinRtt.textContent = '--';
      if (ui.hmMaxRtt) ui.hmMaxRtt.textContent = '--';
      if (ui.hmHealthBadge) {
        ui.hmHealthBadge.className = 'hm-badge good';
        setDynamic(ui.hmHealthBadge, 'hm_good', false);
      }
      return;
    }

    const okRtts = [];
    for (const item of rttHistory) {
      if (item.ok && Number.isFinite(item.rtt)) okRtts.push(item.rtt);
    }
    const successRate = okRtts.length / rttHistory.length;

    let avg = Infinity;
    let min = Infinity;
    let max = 0;
    let jitter = 0;

    if (okRtts.length > 0) {
      let sum = 0;
      for (const v of okRtts) {
        sum += v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      avg = sum / okRtts.length;
      jitter = max - min;
      if (ui.hmAvgRtt) ui.hmAvgRtt.textContent = `${Math.max(1, Math.round(avg))}ms`;
      if (ui.hmMinRtt) ui.hmMinRtt.textContent = `${Math.max(1, Math.round(min))}ms`;
      if (ui.hmMaxRtt) ui.hmMaxRtt.textContent = `${Math.max(1, Math.round(max))}ms`;
    } else {
      if (ui.hmAvgRtt) ui.hmAvgRtt.textContent = '--';
      if (ui.hmMinRtt) ui.hmMinRtt.textContent = '--';
      if (ui.hmMaxRtt) ui.hmMaxRtt.textContent = '--';
    }

    let healthTier = 'good';
    if (okRtts.length === 0 || successRate < 0.85 || avg >= 400 || jitter >= 350) {
      healthTier = 'poor';
    } else if (successRate < 0.96 || avg >= 150 || jitter >= 150) {
      healthTier = 'fair';
    }

    if (ui.hmHealthBadge) {
      ui.hmHealthBadge.className = `hm-badge ${healthTier}`;
      setDynamic(ui.hmHealthBadge, `hm_${healthTier}`, false);
    }
  }

  function recordRttSample(ok, rtt) {
    const sample = {
      ok: Boolean(ok),
      rtt: ok && Number.isFinite(rtt) ? Math.max(1, rtt) : Infinity,
      ts: Date.now(),
    };
    rttHistory.push(sample);
    if (rttHistory.length > RTT_HISTORY_MAX) rttHistory.shift();
    renderHealthMonitorRtt(sample);
  }

  function resetRttHistory() {
    rttHistory = [];
    if (ui.hmLiveRtt) {
      ui.hmLiveRtt.textContent = '-- ms';
      ui.hmLiveRtt.className = 'hm-val';
    }
    renderHealthMonitorRtt(null);
  }

  function startSessionClock() {
    stopSessionClock();
    sessionStartMs = Date.now();
    if (ui.sessionTimer) {
      ui.sessionTimer.hidden = false;
      ui.sessionTimer.textContent = '00:00:00';
    }
    sessionClockTimer = setInterval(() => {
      if (!running || !ui.sessionTimer) return;
      ui.sessionTimer.textContent = formatDurationHMS(Date.now() - sessionStartMs);
    }, 1000);
  }

  function stopSessionClock() {
    clearInterval(sessionClockTimer);
    sessionClockTimer = null;
    if (ui.sessionTimer) {
      ui.sessionTimer.hidden = true;
      ui.sessionTimer.textContent = '00:00:00';
    }
  }

  // ---------- 语音连贯性对齐工具 ("1234567 -> 8") ----------
  function getPcmBase64ByteLen(b64) {
    if (!b64) return 0;
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
  }

  function getPcmBase64DurationSec(b64) {
    return (getPcmBase64ByteLen(b64) >> 1) / OUT_RATE;
  }

  function normalizeTextWithMap(str) {
    const chars = [];
    const origEndIdx = [];
    const stripRe = /[\s,.;:!?，。；：！？、"'“”‘’()（）[\]【】\-—…·]/;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (stripRe.test(ch)) continue;
      chars.push(ch.toLowerCase());
      origEndIdx.push(i + 1);
    }
    return { norm: chars.join(''), origEndIdx };
  }

  function findTextOverlapAnchor(primaryText, backupText) {
    const p = normalizeTextWithMap(primaryText || '');
    const b = normalizeTextWithMap(backupText || '');
    if (p.norm.length < 3 || b.norm.length < 3) return null;

    // 情况 A：备路文本已推进到主路末尾或更靠前（如主路 "1234567"，备路 "123456789"）
    const maxSuffixLen = Math.min(p.norm.length, 48);
    for (let len = maxSuffixLen; len >= 3; len--) {
      const suffix = p.norm.slice(p.norm.length - len);
      const pos = b.norm.lastIndexOf(suffix);
      if (pos !== -1) {
        const endNormIdx = pos + len;
        const matchEndIdx = b.origEndIdx[endNormIdx - 1] ?? backupText.length;
        return {
          kind: 'aligned',
          matchEndIdx,
          matchedLen: len,
          lagChars: 0,
          remainingTail: '',
        };
      }
    }

    // 情况 B：备路略落后于主路（如主路已说出 "1234567"，备路只说到 "12345"）
    const maxBackupSuffix = Math.min(b.norm.length, 48);
    for (let len = maxBackupSuffix; len >= 3; len--) {
      const bSuffix = b.norm.slice(b.norm.length - len);
      const pos = p.norm.lastIndexOf(bSuffix);
      if (pos !== -1 && (pos + len) < p.norm.length) {
        const remainingTail = p.norm.slice(pos + len);
        return {
          kind: 'behind',
          matchEndIdx: backupText.length,
          matchedLen: len,
          lagChars: remainingTail.length,
          remainingTail,
        };
      }
    }

    return null;
  }

  function mapBackupCharIdxToAudioSec(matchEndIdx) {
    if (standbyTextSpans.length === 0) return backupTurnAudioSec;
    if (matchEndIdx <= 0) return 0;

    let prevCumSec = 0;
    for (const span of standbyTextSpans) {
      if (matchEndIdx <= span.endChar) {
        const spanLen = Math.max(1, span.endChar - span.startChar);
        const offset = Math.max(0, Math.min(spanLen, matchEndIdx - span.startChar));
        const frac = offset / spanLen;
        return prevCumSec + (span.cumAudioSec - prevCumSec) * frac;
      }
      prevCumSec = span.cumAudioSec;
    }
    return standbyTextSpans[standbyTextSpans.length - 1].cumAudioSec;
  }

  function stripPromotedDuplicateText(incomingTxt) {
    if (!promotedSkipTextTail || !incomingTxt) return incomingTxt;
    const normIn = normalizeTextWithMap(incomingTxt);
    if (normIn.norm.length === 0) return incomingTxt;

    // 尝试匹配 incomingTxt 的前缀与 promotedSkipTextTail 的前缀重叠（如 tail="67", incoming="678" -> "8"）
    let matched = 0;
    const maxLen = Math.min(normIn.norm.length, promotedSkipTextTail.length);
    for (let i = 0; i < maxLen; i++) {
      if (normIn.norm[i] === promotedSkipTextTail[i]) {
        matched++;
      } else {
        break;
      }
    }

    if (matched > 0) {
      promotedSkipTextTail = promotedSkipTextTail.slice(matched);
      const cutCharIdx = normIn.origEndIdx[matched - 1] ?? incomingTxt.length;
      return incomingTxt.slice(cutCharIdx);
    }

    // 未命中重叠说明备线已自然越过重复区，清空尾部待跳文本
    promotedSkipTextTail = '';
    return incomingTxt;
  }

  function trimLeadingPcmB64(b64, skipSec) {
    if (!b64 || skipSec <= 0) return b64;
    const i16 = b64ToInt16(b64);
    const skipSamples = Math.max(0, Math.round(skipSec * OUT_RATE));
    if (skipSamples >= i16.length) return '';
    if (skipSamples === 0) return b64;
    const sliced = i16.subarray(skipSamples);
    const copy = new Int16Array(sliced.length);
    copy.set(sliced);
    return bytesToB64(copy.buffer);
  }

  // 分析 24kHz Int16 PCM 语音能量与首尾数字静音时长（保守 -46 dBFS 阈值，保护轻辅音）
  function analyzePcmSpeechStats(b64) {
    if (!b64) return { totalSec: 0, hasSpeech: false, leadingSilenceSec: 0, trailingSilenceSec: 0 };
    const i16 = b64ToInt16(b64);
    const n = i16.length;
    if (n === 0) return { totalSec: 0, hasSpeech: false, leadingSilenceSec: 0, trailingSilenceSec: 0 };
    const win = Math.round(0.010 * OUT_RATE); // 10ms = 240 samples
    const totalSec = n / OUT_RATE;
    let firstSpeechIdx = -1;
    let lastSpeechEnd = -1;

    for (let off = 0; off < n; off += win) {
      const end = Math.min(n, off + win);
      let sumSq = 0;
      let peak = 0;
      for (let i = off; i < end; i++) {
        const s = i16[i] / 32768;
        const a = s < 0 ? -s : s;
        if (a > peak) peak = a;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / (end - off));
      if (rms >= 0.005 || peak >= 0.015) {
        if (firstSpeechIdx === -1) firstSpeechIdx = off;
        lastSpeechEnd = end;
      }
    }

    if (firstSpeechIdx === -1) {
      return { totalSec, hasSpeech: false, leadingSilenceSec: totalSec, trailingSilenceSec: totalSec };
    }
    return {
      totalSec,
      hasSpeech: true,
      leadingSilenceSec: firstSpeechIdx / OUT_RATE,
      trailingSilenceSec: Math.max(0, n - lastSpeechEnd) / OUT_RATE,
    };
  }

  // 裁除新角色首包头部纯数字静音（保留 40ms 软辅音前置保护），消除模型开句前空白停顿且绝不擦伤首字轻辅音
  function trimLeadingSilencePcmB64(b64, keepPadSec = 0.040) {
    if (!b64) return { b64: '', trimmedSec: 0, foundSpeech: false };
    const st = analyzePcmSpeechStats(b64);
    if (!st.hasSpeech) {
      return { b64: '', trimmedSec: st.totalSec, foundSpeech: false };
    }
    const skipSec = Math.max(0, st.leadingSilenceSec - keepPadSec);
    if (skipSec < 0.015) {
      return { b64, trimmedSec: 0, foundSpeech: true };
    }
    return {
      b64: trimLeadingPcmB64(b64, skipSec),
      trimmedSec: skipSec,
      foundSpeech: true,
    };
  }

  function resetTurnEpoch() {
    primaryTurnAudioSec = 0;
    backupTurnAudioSec = 0;
    primaryTurnDone = false;
    backupTurnDone = false;
    primaryRecentDst = '';
    backupRecentDst = '';
    standbyPcmBuffer = [];
    standbySubBuffer = [];
    standbyTextSpans = [];
  }

  function maybeResetTurnEpoch(now) {
    const lastActive = Math.max(lastPrimaryAudioAt, backupLastAudioAt);
    const bothSilentLong = lastActive > 0 && (now - lastActive) > TURN_SILENCE_RESET_MS;
    const bothTurnsEnded = primaryTurnDone && backupTurnDone;
    if (bothSilentLong || bothTurnsEnded) {
      resetTurnEpoch();
    }
  }

  // ---------- 多线路反代路由管理（严格方式 A：仅显示自定义名称，绝不暴露 URL） ----------
  function ingestProxyRoutesMeta(list) {
    if (!Array.isArray(list)) return;
    proxyRoutesMeta = list
      .filter((r) => r && typeof r.id === 'string' && r.id && typeof r.name === 'string' && r.name)
      .map((r) => ({ id: r.id, name: r.name }));
    renderProxyRouteSelect();
    updateAdvancedSummary();
  }

  function ingestDecryptedRoutes(list) {
    if (!Array.isArray(list)) return;
    routeUrlsById.clear();
    const metas = [];
    for (const r of list) {
      if (!r || typeof r.id !== 'string' || !r.id || typeof r.url !== 'string' || !r.url.trim()) continue;
      const name = (typeof r.name === 'string' && r.name.trim()) ? r.name.trim() : r.id;
      routeUrlsById.set(r.id, r.url.trim().replace(/\/+$/, ''));
      metas.push({ id: r.id, name });
    }
    proxyRoutesMeta = metas;
    for (const id of [...routeRttById.keys()]) {
      if (!routeUrlsById.has(id)) routeRttById.delete(id);
    }
    renderProxyRouteSelect();
    updateAdvancedSummary();
  }

  function renderProxyRouteSelect() {
    if (!ui.proxyRouteSelect) return;
    ui.proxyRouteSelect.innerHTML = '';

    if (proxyRoutesMeta.length === 0) {
      const emptyOpt = new Option(
        t('proxy_route_empty', currentLang === 'zh' ? '暂无可用线路 (请后台配置)' : 'No routes configured'),
        ''
      );
      ui.proxyRouteSelect.add(emptyOpt);
      ui.proxyRouteSelect.value = '';
      ui.proxyRouteSelect.disabled = true;
      return;
    }

    ui.proxyRouteSelect.disabled = false;
    const autoLabel = t('proxy_route_auto', currentLang === 'zh' ? '自动 (最低延迟)' : 'Auto (Lowest Latency)');
    ui.proxyRouteSelect.add(new Option(autoLabel, 'auto'));

    for (const r of proxyRoutesMeta) {
      let label = r.name;
      const stat = routeRttById.get(r.id);
      if (stat) {
        if (stat.ok && Number.isFinite(stat.rtt)) {
          label = `${r.name} (${Math.max(1, Math.round(stat.rtt))} ms)`;
        } else {
          label = `${r.name} (${currentLang === 'zh' ? '不可达' : 'Offline'})`;
        }
      }
      ui.proxyRouteSelect.add(new Option(label, r.id));
    }

    const valid = selectedRouteId === 'auto' || proxyRoutesMeta.some((r) => r.id === selectedRouteId);
    if (!valid) {
      selectedRouteId = 'auto';
      localStorage.setItem('preferred_proxy_route', 'auto');
    }
    ui.proxyRouteSelect.value = selectedRouteId;
  }

  function getOrderedCandidateRoutes(excludeIds = new Set()) {
    const candidates = proxyRoutesMeta.filter((r) => routeUrlsById.has(r.id) && !excludeIds.has(r.id));
    const idxMap = new Map(candidates.map((r, idx) => [r.id, idx]));
    return candidates.slice().sort((a, b) => {
      const sa = routeRttById.get(a.id);
      const sb = routeRttById.get(b.id);
      const rankA = sa ? (sa.ok ? 0 : 2) : 1;
      const rankB = sb ? (sb.ok ? 0 : 2) : 1;
      if (rankA !== rankB) return rankA - rankB;
      const rttA = sa && sa.ok && Number.isFinite(sa.rtt) ? sa.rtt : 5000;
      const rttB = sb && sb.ok && Number.isFinite(sb.rtt) ? sb.rtt : 5000;
      if (rttA !== rttB) return rttA - rttB;
      return (idxMap.get(a.id) || 0) - (idxMap.get(b.id) || 0);
    });
  }

  function choosePrimaryAndBackupRoutes() {
    const ordered = getOrderedCandidateRoutes();
    if (ordered.length === 0) return { primary: null, backup: null };

    if (selectedRouteId === 'auto') {
      const primary = ordered[0];
      const backup = (parallelBackupEnabled && ordered.length >= 2) ? ordered[1] : null;
      return { primary, backup };
    }

    const primary = ordered.find((r) => r.id === selectedRouteId) || ordered[0];
    const others = ordered.filter((r) => r.id !== primary.id);
    const backup = (parallelBackupEnabled && others.length >= 1) ? others[0] : null;
    return { primary, backup };
  }

  function buildHfHttpBaseUrl(rawBase) {
    if (!rawBase) return '';
    let u = rawBase
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/ws(\/.*)?$/i, '')
      .replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(u)) {
      u = 'https://' + u;
    }
    return u;
  }

  function buildHfWsEndpoint(rawBase, apiKey) {
    let u = rawBase
      .replace(/^https:\/\//i, 'wss://')
      .replace(/^http:\/\//i, 'ws://')
      .replace(/\/+$/, '');
    if (!/^wss?:\/\//i.test(u)) {
      u = 'wss://' + u;
    }
    if (!u.includes('BidiGenerateContent') && !/\/ws$/i.test(u)) {
      u = u + GEMINI_BIDI_PATH;
    }
    if (!apiKey) return u;
    const sep = u.includes('?') ? '&' : '?';
    return `${u}${sep}key=${encodeURIComponent(apiKey)}`;
  }

  function buildRouteWsEndpoint(routeId, apiKey) {
    const rawBase = routeUrlsById.get(routeId);
    if (!rawBase) return '';
    return buildHfWsEndpoint(rawBase, apiKey);
  }

  function buildActiveConnUrl(keyOverride = '') {
    const key = (keyOverride || ui.key?.value?.trim() || activeApiKey || '').trim();
    if (connMode === 'hf') {
      const target = activeRoute && routeUrlsById.has(activeRoute.id)
        ? activeRoute
        : choosePrimaryAndBackupRoutes().primary;
      if (!target) return '';
      activeRoute = target;
      return buildRouteWsEndpoint(target.id, key);
    }
    if (!key) return '';
    return `${DIRECT_URL}?key=${encodeURIComponent(key)}`;
  }

  // ---------- 同步选项与摘要双语 ----------
  function syncSelectOptionsLanguage() {
    if (ui.voiceSelect) {
      for (const opt of ui.voiceSelect.options) {
        const entry = VOICE_OPTIONS_I18N[opt.value];
        if (entry) opt.textContent = entry[currentLang] || entry.zh;
      }
    }
    if (ui.jitterBufferSelect) {
      for (const opt of ui.jitterBufferSelect.options) {
        const entry = JITTER_OPTIONS_I18N[opt.value];
        if (entry) opt.textContent = entry[currentLang] || entry.zh;
      }
    }
    renderProxyRouteSelect();
  }

  function updateAdvancedSummary() {
    if (!ui.advancedSummaryText) return;
    const jitStr = Number(targetJitterSec).toFixed(2) + 's';
    if (connMode === 'direct') {
      const directLabel = currentLang === 'zh' ? '直连' : 'Direct';
      ui.advancedSummaryText.textContent = `${directLabel} · ${jitStr}`;
      return;
    }

    const displayRoute = activeRoute || choosePrimaryAndBackupRoutes().primary || proxyRoutesMeta[0] || null;
    let routePart;
    if (!displayRoute) {
      routePart = currentLang === 'zh' ? '未配线路' : 'No Route';
    } else if (selectedRouteId === 'auto') {
      routePart = currentLang === 'zh'
        ? `自动(${displayRoute.name})`
        : `Auto(${displayRoute.name})`;
    } else {
      routePart = displayRoute.name;
    }

    const parts = [routePart];
    if (parallelBackupEnabled && proxyRoutesMeta.length >= 2) {
      parts.push(currentLang === 'zh' ? '热备' : 'Failover');
    }
    parts.push(jitStr);
    ui.advancedSummaryText.textContent = parts.join(' · ');
  }

  function renderJitterBadge(state, pct = 0) {
    if (!ui.jitterStateBadge) return;
    playWorkletState = state;
    playBufferPct = pct;
    if (state === 'playing') {
      ui.jitterStateBadge.className = 'jitter-badge streaming';
      setDynamic(ui.jitterStateBadge, 'jitter_streaming', false);
    } else if (state === 'buffering') {
      ui.jitterStateBadge.className = 'jitter-badge buffering';
      const label = t('jitter_buffering', currentLang === 'zh' ? '缓冲蓄水' : 'Buffering');
      setDynamic(ui.jitterStateBadge, `${label} ${pct}%`, true);
    } else {
      ui.jitterStateBadge.className = 'jitter-badge ready';
      setDynamic(ui.jitterStateBadge, 'jitter_ready', false);
    }
  }

  function refreshRawDynamicLabels() {
    if (playWorkletState === 'buffering') {
      renderJitterBadge('buffering', playBufferPct);
    }
    if (currentStatusMode === 'reconnecting' && reconnectTargetSec > 0) {
      const txt = currentLang === 'zh'
        ? `断线,${reconnectTargetSec}s 后重连`
        : `Reconnect in ${reconnectTargetSec}s`;
      setStatus(txt, 'connecting', true);
    }
    if (clearSubsArmed && ui.clearSubsBtn) {
      ui.clearSubsBtn.textContent = currentLang === 'zh' ? '确认清屏?' : 'Confirm?';
    }
    renderRouteOutputLoad();
  }

  // ---------- i18n 多语言切换 ----------
  function setLanguage(lang) {
    currentLang = lang;
    localStorage.setItem('app_lang', lang);
    if (window.UI_CMS?.apply) {
      window.UI_CMS.apply(window.UI_CMS.getConfig(), lang);
    }
    syncSelectOptionsLanguage();
    updateAdvancedSummary();
    updateHotkeyBtnText();
    syncMultiVoiceModalTexts();
    if (isMultiVoiceModalOpen()) {
      renderMultiVoiceModalList();
    }
    renderPassthroughState(passthroughLocked ? 'locked' : (isPassthrough ? 'charging' : 'idle'));
    refreshRawDynamicLabels();
  }

  if (ui.langToggle) {
    ui.langToggle.onclick = () => {
      setLanguage(currentLang === 'zh' ? 'en' : 'zh');
    };
  }

  // ---------- 网络连通性检测、每秒实时 RTT 采样与多线路测速 ----------
  async function probeProxyNode(hfBase, timeoutMs = 4000) {
    const httpBase = buildHfHttpBaseUrl(hfBase);
    const t0 = performance.now();

    try {
      const res = await fetch(`${httpBase}/health`, {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rtt = performance.now() - t0;
      if (res.ok) {
        return { ok: true, rtt };
      }
      if (res.status >= 500) {
        return { ok: false, rtt };
      }
      if (res.status === 404 || res.status === 403 || res.status === 405) {
        return { ok: true, rtt };
      }
      return { ok: false, rtt };
    } catch (corsErr) {
      if (corsErr?.name === 'TimeoutError' || corsErr?.name === 'AbortError') {
        return { ok: false, rtt: NaN };
      }
      const t1 = performance.now();
      try {
        await fetch(`${httpBase}/`, {
          mode: 'no-cors',
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { ok: true, rtt: performance.now() - t1 };
      } catch (_) {
        return { ok: false, rtt: NaN };
      }
    }
  }

  async function fetchRoutesOnly(accessCode = '') {
    try {
      const r = await fetch('/api/key', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: accessCode, routesOnly: true }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        return { ok: false, status: r.status, error: j.error || '' };
      }
      if (Array.isArray(j.proxyRoutes)) {
        ingestDecryptedRoutes(j.proxyRoutes);
      }
      return { ok: true, routes: j.proxyRoutes || [] };
    } catch (_) {
      return { ok: false, status: 0, error: '' };
    }
  }

  async function probeAllRoutes(timeoutMs = 4000) {
    const targets = proxyRoutesMeta.filter((r) => routeUrlsById.has(r.id));
    if (targets.length === 0) return { okCount: 0, bestRoute: null, bestRtt: NaN };

    await Promise.all(
      targets.map(async (r) => {
        const url = routeUrlsById.get(r.id);
        const res = await probeProxyNode(url, timeoutMs);
        routeRttById.set(r.id, {
          ok: Boolean(res.ok),
          rtt: res.ok && Number.isFinite(res.rtt) ? res.rtt : Infinity,
        });
      })
    );

    renderProxyRouteSelect();
    const { primary } = choosePrimaryAndBackupRoutes();
    if (!running && primary) {
      activeRoute = primary;
    }
    updateAdvancedSummary();

    let okCount = 0;
    for (const r of targets) {
      if (routeRttById.get(r.id)?.ok) okCount++;
    }
    const chosen = (running && activeRoute) ? activeRoute : primary;
    const chosenStat = chosen ? routeRttById.get(chosen.id) : null;
    return {
      okCount,
      bestRoute: chosen,
      bestRtt: chosenStat?.ok ? chosenStat.rtt : NaN,
    };
  }

  async function tickLiveRttProbe() {
    if (rttProbeInFlight || checkingNet || document.visibilityState !== 'visible') return;
    rttProbeInFlight = true;
    rttTickCounter++;
    renderTrafficStats(true);

    try {
      if (connMode === 'hf') {
        if (routeUrlsById.size > 0) {
          const primary = (activeRoute && routeUrlsById.has(activeRoute.id))
            ? activeRoute
            : choosePrimaryAndBackupRoutes().primary;
          if (!primary) return;

          const pUrl = routeUrlsById.get(primary.id);
          const pRes = await probeProxyNode(pUrl, RTT_PROBE_TIMEOUT_MS);
          routeRttById.set(primary.id, {
            ok: Boolean(pRes.ok),
            rtt: pRes.ok && Number.isFinite(pRes.rtt) ? pRes.rtt : Infinity,
          });
          recordRttSample(pRes.ok, pRes.rtt);

          // 每 2 秒轮询探测备线或其他启用线路，实时刷新各线路延迟读数
          if (rttTickCounter % 2 === 0 && proxyRoutesMeta.length >= 2) {
            const others = proxyRoutesMeta.filter((r) => r.id !== primary.id && routeUrlsById.has(r.id));
            if (others.length > 0) {
              const targetOther = (backupRoute && others.some((o) => o.id === backupRoute.id) && (rttTickCounter % 4 === 2))
                ? backupRoute
                : others[secondaryProbeIdx++ % others.length];
              const oUrl = routeUrlsById.get(targetOther.id);
              const oRes = await probeProxyNode(oUrl, RTT_PROBE_TIMEOUT_MS);
              routeRttById.set(targetOther.id, {
                ok: Boolean(oRes.ok),
                rtt: oRes.ok && Number.isFinite(oRes.rtt) ? oRes.rtt : Infinity,
              });
            }
          }
          renderProxyRouteSelect();
        } else if (cfg.requiresCode && proxyRoutesMeta.length > 0) {
          const t0 = performance.now();
          const hr = await fetch('/api/health', {
            cache: 'no-store',
            signal: AbortSignal.timeout(RTT_PROBE_TIMEOUT_MS),
          });
          recordRttSample(hr.ok, performance.now() - t0);
        }
      } else {
        const t0 = performance.now();
        await fetch('https://www.google.com/generate_204', {
          mode: 'no-cors',
          cache: 'no-store',
          signal: AbortSignal.timeout(RTT_PROBE_TIMEOUT_MS),
        });
        recordRttSample(true, performance.now() - t0);
      }
    } catch (_) {
      recordRttSample(false, NaN);
    } finally {
      rttProbeInFlight = false;
    }
  }

  function startRttMonitor() {
    clearInterval(rttMonitorTimer);
    rttMonitorTimer = setInterval(() => {
      tickLiveRttProbe();
    }, RTT_PROBE_INTERVAL_MS);
  }

  async function checkNetwork() {
    if (checkingNet && checkNetworkPromise) {
      pendingNetRecheck = true;
      return checkNetworkPromise;
    }
    checkingNet = true;
    pendingNetRecheck = false;

    const runCheck = async () => {
      try {
        if (connMode === 'hf') {
          const savedCode = ui.code?.value?.trim() || sessionStorage.getItem('accessCode') || '';

          if (routeUrlsById.size === 0 && (!cfg.requiresCode || savedCode)) {
            await fetchRoutesOnly(savedCode);
          }

          if (proxyRoutesMeta.length === 0 && routeUrlsById.size === 0) {
            netReady = false;
            if (ui.hmLiveRtt) {
              ui.hmLiveRtt.textContent = '-- ms';
              ui.hmLiveRtt.className = 'hm-val';
            }
            if (ui.hmHealthBadge) {
              ui.hmHealthBadge.className = 'hm-badge poor';
              setDynamic(ui.hmHealthBadge, 'hm_poor', false);
            }
            return false;
          }

          if (routeUrlsById.size === 0 && cfg.requiresCode) {
            const t0 = performance.now();
            const hr = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
            const rtt = performance.now() - t0;
            if (!hr.ok) throw new Error('backend_unhealthy');
            netReady = true;
            recordRttSample(true, rtt);
            return true;
          }

          const probeRes = await probeAllRoutes();
          const chosen = probeRes.bestRoute;
          const chosenStat = chosen ? routeRttById.get(chosen.id) : null;
          const isOk = selectedRouteId === 'auto'
            ? probeRes.okCount > 0
            : Boolean(chosenStat?.ok);

          if (!isOk) throw new Error('proxy_unreachable');
          netReady = true;
          recordRttSample(true, probeRes.bestRtt);
        } else {
          const t0 = performance.now();
          const p1 = fetch('https://generativelanguage.googleapis.com/', {
            mode: 'no-cors',
            cache: 'no-store',
            signal: AbortSignal.timeout(3500),
          });
          const p2 = fetch('https://www.google.com/generate_204', {
            mode: 'no-cors',
            cache: 'no-store',
            signal: AbortSignal.timeout(3500),
          });
          await Promise.any([p1, p2]);
          const rtt = performance.now() - t0;
          netReady = true;
          recordRttSample(true, rtt);
        }
      } catch (_) {
        netReady = false;
        recordRttSample(false, NaN);
      } finally {
        checkingNet = false;
        checkNetworkPromise = null;
        if (pendingNetRecheck) {
          pendingNetRecheck = false;
          checkNetwork();
        }
      }
      return netReady;
    };

    checkNetworkPromise = runCheck();
    return checkNetworkPromise;
  }

  // ---------- 读取服务端配置 ----------
  function maybeAutoOpenDrawer() {
    if (!ui.advancedDrawer) return;
    const needsPasscode = cfg.requiresCode && !ui.code?.value?.trim();
    const needsRoutes = connMode === 'hf' && proxyRoutesMeta.length === 0;
    const needsKey = (!cfg.configured || cfg.openKeyBlocked) && !ui.key?.value?.trim();
    if (needsPasscode || needsRoutes || needsKey) {
      ui.advancedDrawer.open = true;
    }
  }

  async function loadConfig() {
    try {
      const r = await fetch('/api/config');
      if (r.ok) {
        cfg = await r.json();
      }
      if (ui.codeRow) ui.codeRow.hidden = !cfg.requiresCode;
      if (cfg.targetLanguage && !localStorage.getItem('preferred_target_lang') && ui.targetLang) {
        ui.targetLang.value = normalizeTargetLangCode(cfg.targetLanguage);
      }
      syncVoiceLockForModel();
      if (sessionResumeSig && sessionResumeSig !== getCurrentSessionSig()) {
        clearSessionResume();
      }
      const savedCode = sessionStorage.getItem('accessCode');
      if (savedCode && ui.code) ui.code.value = savedCode;

      ingestProxyRoutesMeta(Array.isArray(cfg.proxyRoutes) ? cfg.proxyRoutes : []);
      maybeAutoOpenDrawer();
      checkNetwork();
    } catch (_) {
      renderProxyRouteSelect();
      checkNetwork();
    }
  }

  // ---------- 音色、语言与多角色快捷键配置（统一单引擎 Live Translate） ----------
  function cloneDefaultMultiVoiceSlots() {
    return DEFAULT_MULTI_VOICE_SLOTS.map((s) => ({ ...s }));
  }

  function pickNextFreeMultiVoiceKey(usedKeys) {
    const ptKey = normalizeHotkeyValue(customHotkey) || 'Space';
    for (const candidate of MULTI_VOICE_KEY_POOL) {
      if (candidate !== ptKey && !usedKeys.has(candidate)) {
        return candidate;
      }
    }
    for (let code = 65; code <= 90; code++) {
      const ch = String.fromCharCode(code);
      if (ch !== ptKey && !usedKeys.has(ch)) return ch;
    }
    return 'F8';
  }

  function sanitizeMultiVoiceSlots(rawList) {
    if (!Array.isArray(rawList) || rawList.length < MULTI_VOICE_MIN_SLOTS) {
      return cloneDefaultMultiVoiceSlots();
    }
    const ptKey = normalizeHotkeyValue(customHotkey) || 'Space';
    const usedIds = new Set();
    const usedKeys = new Set();
    const cleaned = [];

    for (let i = 0; i < rawList.length && cleaned.length < MULTI_VOICE_MAX_SLOTS; i++) {
      const item = rawList[i];
      if (!item || typeof item !== 'object') continue;

      let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 24) : `role_${i + 1}`;
      while (usedIds.has(id)) id = `${id}_${cleaned.length + 1}`;
      usedIds.add(id);

      const rawLabel = typeof item.label === 'string' ? item.label.trim().slice(0, 12) : '';
      const label = rawLabel || (currentLang === 'zh' ? `角色${cleaned.length + 1}` : `Role ${cleaned.length + 1}`);

      const rawVoice = typeof item.voice === 'string' ? item.voice.trim() : '';
      const voice = Object.prototype.hasOwnProperty.call(VOICE_OPTIONS_I18N, rawVoice) ? rawVoice : 'Kore';

      let key = normalizeHotkeyValue(item.key);
      if (!key || FORBIDDEN_HOTKEYS.has(key) || key === ptKey || usedKeys.has(key)) {
        key = pickNextFreeMultiVoiceKey(usedKeys);
      }
      usedKeys.add(key);

      cleaned.push({ id, label, key, voice });
    }

    return cleaned.length >= MULTI_VOICE_MIN_SLOTS ? cleaned : cloneDefaultMultiVoiceSlots();
  }

  function loadMultiVoiceSlots() {
    try {
      const raw = localStorage.getItem('multi_voice_slots');
      if (raw) {
        return sanitizeMultiVoiceSlots(JSON.parse(raw));
      }
    } catch (_) {}
    return sanitizeMultiVoiceSlots(cloneDefaultMultiVoiceSlots());
  }

  function saveMultiVoiceSlots() {
    try {
      localStorage.setItem('multi_voice_slots', JSON.stringify(multiVoiceSlots));
    } catch (_) {}
  }

  function ensureNoSlotCollidesWithPassthrough() {
    const ptKey = normalizeHotkeyValue(customHotkey) || 'Space';
    const usedKeys = new Set(multiVoiceSlots.map((s) => s.key));
    let changed = false;
    for (const slot of multiVoiceSlots) {
      if (slot.key === ptKey) {
        usedKeys.delete(slot.key);
        slot.key = pickNextFreeMultiVoiceKey(usedKeys);
        usedKeys.add(slot.key);
        changed = true;
      }
    }
    if (changed) saveMultiVoiceSlots();
  }

  function isMultiVoiceModalOpen() {
    return Boolean(ui.multiVoiceModal?.open);
  }

  function setMvModalHint(text = '') {
    if (ui.mvModalHint) ui.mvModalHint.textContent = text || '';
  }

  function syncMultiVoiceModalTexts() {
    if (ui.mvModalTitle) {
      ui.mvModalTitle.textContent = currentLang === 'zh'
        ? '自定义多角色音色与快捷键'
        : 'Customize Role Voices & Hotkeys';
    }
    if (ui.mvAddSlotBtn) {
      ui.mvAddSlotBtn.textContent = currentLang === 'zh' ? '+ 添加角色' : '+ Add Role';
    }
    if (ui.mvResetSlotsBtn) {
      ui.mvResetSlotsBtn.textContent = currentLang === 'zh' ? '恢复默认' : 'Reset Default';
    }
    if (ui.mvDoneBtn) {
      ui.mvDoneBtn.textContent = currentLang === 'zh' ? '完成' : 'Done';
    }
  }

  function syncVoiceSwitchDelayUi() {
    if (ui.voiceSwitchDelay) {
      ui.voiceSwitchDelay.value = String(voiceSwitchDelaySec);
    }
    if (ui.voiceSwitchDelayVal) {
      ui.voiceSwitchDelayVal.textContent = `${voiceSwitchDelaySec.toFixed(1)}s`;
    }
  }
  syncVoiceSwitchDelayUi();
  if (ui.voiceSwitchDelay) {
    const onDelayChange = () => {
      voiceSwitchDelaySec = clampVoiceSwitchDelay(ui.voiceSwitchDelay.value);
      localStorage.setItem(VOICE_SWITCH_DELAY_KEY, String(voiceSwitchDelaySec));
      syncVoiceSwitchDelayUi();
    };
    ui.voiceSwitchDelay.oninput = onDelayChange;
    ui.voiceSwitchDelay.onchange = onDelayChange;
  }

  function renderMultiVoiceRack() {
    const lockVoice = isLegacyTranslateModel(getActiveTranslateModel());
    if (ui.multiVoiceEnable) {
      ui.multiVoiceEnable.checked = multiVoiceEnabled;
      ui.multiVoiceEnable.disabled = lockVoice;
    }
    if (ui.multiVoiceRack) {
      ui.multiVoiceRack.hidden = !multiVoiceEnabled || lockVoice;
    }
    if (!ui.multiVoiceGrid) return;

    ui.multiVoiceGrid.textContent = '';
    for (const slot of multiVoiceSlots) {
      const isActive = slot.id === activeMultiVoiceId;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = isActive ? 'mv-chip active' : 'mv-chip';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
      btn.setAttribute('data-slot-id', slot.id);
      btn.title = `${slot.label} · ${slot.voice} [${slot.key}]`;

      const kbd = document.createElement('kbd');
      kbd.className = 'mv-key';
      kbd.textContent = slot.key;

      const lbl = document.createElement('span');
      lbl.className = 'mv-label';
      lbl.textContent = `${slot.label} · ${slot.voice}`;

      btn.appendChild(kbd);
      btn.appendChild(lbl);
      btn.onclick = () => activateMultiVoiceSlot(slot.id);
      ui.multiVoiceGrid.appendChild(btn);
    }
  }

  function renderMultiVoiceModalList() {
    if (!ui.mvSlotList) return;
    ui.mvSlotList.textContent = '';

    for (const slot of multiVoiceSlots) {
      const row = document.createElement('div');
      row.className = 'mv-slot-row';
      row.setAttribute('data-slot-id', slot.id);

      const isRec = listeningVoiceSlotId === slot.id;
      const keyBtn = document.createElement('button');
      keyBtn.type = 'button';
      keyBtn.className = isRec ? 'small-btn mv-key-btn listening' : 'small-btn mv-key-btn';
      keyBtn.setAttribute('data-slot-id', slot.id);
      keyBtn.textContent = isRec ? (currentLang === 'zh' ? '按键…' : 'Key…') : slot.key;
      keyBtn.title = currentLang === 'zh' ? '点击后按下新快捷键 (Esc 取消)' : 'Click then press a key (Esc to cancel)';
      keyBtn.onclick = () => {
        if (listeningVoiceSlotId === slot.id) {
          listeningVoiceSlotId = null;
          setMvModalHint('');
        } else {
          if (isListeningHotkey) exitHotkeyListening();
          listeningVoiceSlotId = slot.id;
          setMvModalHint(
            currentLang === 'zh'
              ? `请为「${slot.label}」按下新快捷键（Esc 取消）`
              : `Press a new hotkey for "${slot.label}" (Esc to cancel)`
          );
        }
        renderMultiVoiceModalList();
      };

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'mv-label-input';
      nameInput.maxLength = 12;
      nameInput.value = slot.label;
      nameInput.placeholder = currentLang === 'zh' ? '角色名' : 'Role';
      nameInput.oninput = () => {
        const clean = String(nameInput.value || '').trim().slice(0, 12);
        slot.label = clean || (currentLang === 'zh' ? '角色' : 'Role');
        saveMultiVoiceSlots();
        renderMultiVoiceRack();
      };

      const voiceSel = document.createElement('select');
      voiceSel.className = 'mv-voice-select';
      for (const [voiceKey, labels] of Object.entries(VOICE_OPTIONS_I18N)) {
        voiceSel.add(new Option(labels[currentLang] || labels.zh || voiceKey, voiceKey));
      }
      voiceSel.value = slot.voice;
      voiceSel.onchange = () => {
        const nextVoice = voiceSel.value;
        if (!Object.prototype.hasOwnProperty.call(VOICE_OPTIONS_I18N, nextVoice)) return;
        slot.voice = nextVoice;
        saveMultiVoiceSlots();
        renderMultiVoiceRack();
        if (slot.id === activeMultiVoiceId) {
          if (ui.voiceSelect) ui.voiceSelect.value = nextVoice;
          localStorage.setItem('preferred_voice', nextVoice);
          if (running && nextVoice !== activeSessionVoice) {
            clearSessionResume();
            reconfigureSessionIfRunning({ preservePlayback: true });
          }
        }
      };

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small-btn mv-del-btn';
      delBtn.textContent = '✕';
      delBtn.disabled = multiVoiceSlots.length <= MULTI_VOICE_MIN_SLOTS;
      delBtn.title = currentLang === 'zh' ? '删除角色' : 'Remove role';
      delBtn.onclick = () => {
        if (multiVoiceSlots.length <= MULTI_VOICE_MIN_SLOTS) return;
        if (listeningVoiceSlotId === slot.id) listeningVoiceSlotId = null;
        multiVoiceSlots = multiVoiceSlots.filter((s) => s.id !== slot.id);
        if (activeMultiVoiceId === slot.id) {
          activeMultiVoiceId = '';
          localStorage.setItem('multi_voice_active_id', '');
        }
        saveMultiVoiceSlots();
        setMvModalHint('');
        renderMultiVoiceModalList();
        renderMultiVoiceRack();
      };

      row.appendChild(keyBtn);
      row.appendChild(nameInput);
      row.appendChild(voiceSel);
      row.appendChild(delBtn);
      ui.mvSlotList.appendChild(row);
    }

    if (ui.mvAddSlotBtn) {
      ui.mvAddSlotBtn.disabled = multiVoiceSlots.length >= MULTI_VOICE_MAX_SLOTS;
    }
  }

  function openMultiVoiceModal() {
    if (!ui.multiVoiceModal) return;
    if (isListeningHotkey) exitHotkeyListening();
    listeningVoiceSlotId = null;
    setMvModalHint('');
    syncMultiVoiceModalTexts();
    renderMultiVoiceModalList();
    if (typeof ui.multiVoiceModal.showModal === 'function') {
      try {
        if (!ui.multiVoiceModal.open) ui.multiVoiceModal.showModal();
      } catch (_) {
        ui.multiVoiceModal.open = true;
      }
    } else {
      ui.multiVoiceModal.open = true;
    }
  }

  function closeMultiVoiceModal() {
    listeningVoiceSlotId = null;
    setMvModalHint('');
    if (!ui.multiVoiceModal) return;
    if (typeof ui.multiVoiceModal.close === 'function') {
      try {
        if (ui.multiVoiceModal.open) ui.multiVoiceModal.close();
      } catch (_) {
        ui.multiVoiceModal.open = false;
      }
    } else {
      ui.multiVoiceModal.open = false;
    }
    renderMultiVoiceRack();
    if (running && ready && !isPaused) {
      syncVoicePool();
    }
  }

  function syncActiveMultiVoiceFromSelect() {
    const curVoice = ui.voiceSelect?.value || 'auto';
    const curActive = multiVoiceSlots.find((s) => s.id === activeMultiVoiceId);
    if (curActive && curActive.voice === curVoice) {
      renderMultiVoiceRack();
      return;
    }
    const matched = multiVoiceSlots.find((s) => s.voice === curVoice);
    activeMultiVoiceId = matched ? matched.id : '';
    localStorage.setItem('multi_voice_active_id', activeMultiVoiceId);
    renderMultiVoiceRack();
  }

  function activateMultiVoiceSlot(slotId) {
    if (isLegacyTranslateModel(getActiveTranslateModel())) return;
    const slot = multiVoiceSlots.find((s) => s.id === slotId);
    if (!slot) return;

    const prevVoice = activeSessionVoice || ui.voiceSelect?.value || 'auto';
    activeMultiVoiceId = slot.id;
    localStorage.setItem('multi_voice_active_id', activeMultiVoiceId);

    if (ui.voiceSelect) {
      ui.voiceSelect.value = slot.voice;
    }
    localStorage.setItem('preferred_voice', slot.voice);
    renderMultiVoiceRack();

    if (running && slot.voice !== prevVoice) {
      clearSessionResume();
      reconfigureSessionIfRunning({ preservePlayback: true });
    }
  }

  function syncVoiceLockForModel() {
    const lockVoice = isLegacyTranslateModel(getActiveTranslateModel());
    if (ui.voiceSelect) ui.voiceSelect.disabled = lockVoice;
    if (lockVoice) {
      if (isMultiVoiceModalOpen()) {
        closeMultiVoiceModal();
      }
      closeVoicePool();
    }
    renderMultiVoiceRack();
  }

  const savedTargetLang = localStorage.getItem('preferred_target_lang');
  if (savedTargetLang && ui.targetLang) {
    const normSavedLang = normalizeTargetLangCode(savedTargetLang);
    ui.targetLang.value = normSavedLang;
    if (normSavedLang !== savedTargetLang) {
      localStorage.setItem('preferred_target_lang', normSavedLang);
    }
  }
  const savedVoice = localStorage.getItem('preferred_voice');
  if (savedVoice && ui.voiceSelect) ui.voiceSelect.value = savedVoice;

  multiVoiceSlots = loadMultiVoiceSlots();
  syncActiveMultiVoiceFromSelect();
  syncVoiceLockForModel();

  if (ui.multiVoiceEnable) {
    ui.multiVoiceEnable.onchange = () => {
      multiVoiceEnabled = Boolean(ui.multiVoiceEnable.checked);
      localStorage.setItem('multi_voice_enabled', multiVoiceEnabled ? '1' : '0');
      if (multiVoiceEnabled) {
        ensureNoSlotCollidesWithPassthrough();
        syncActiveMultiVoiceFromSelect();
        if (running && ready && !isPaused) {
          syncVoicePool();
        }
      } else {
        if (isMultiVoiceModalOpen()) {
          closeMultiVoiceModal();
        }
        closeVoicePool();
      }
      renderMultiVoiceRack();
    };
  }

  if (ui.multiVoiceConfigBtn) {
    ui.multiVoiceConfigBtn.onclick = openMultiVoiceModal;
  }
  if (ui.mvModalCloseBtn) {
    ui.mvModalCloseBtn.onclick = closeMultiVoiceModal;
  }
  if (ui.mvDoneBtn) {
    ui.mvDoneBtn.onclick = closeMultiVoiceModal;
  }
  if (ui.multiVoiceModal) {
    ui.multiVoiceModal.addEventListener('close', () => {
      listeningVoiceSlotId = null;
      setMvModalHint('');
      renderMultiVoiceRack();
    });
  }
  if (ui.mvAddSlotBtn) {
    ui.mvAddSlotBtn.onclick = () => {
      if (multiVoiceSlots.length >= MULTI_VOICE_MAX_SLOTS) return;
      const usedKeys = new Set(multiVoiceSlots.map((s) => s.key));
      const usedVoices = new Set(multiVoiceSlots.map((s) => s.voice));
      const usedIds = new Set(multiVoiceSlots.map((s) => s.id));
      let nextNum = multiVoiceSlots.length + 1;
      while (usedIds.has(`role_${nextNum}`)) nextNum++;

      const voiceCandidates = Object.keys(VOICE_OPTIONS_I18N).filter((v) => v !== 'auto');
      const nextVoice = voiceCandidates.find((v) => !usedVoices.has(v)) || 'Kore';
      const nextKey = pickNextFreeMultiVoiceKey(usedKeys);
      const letter = String.fromCharCode(65 + Math.min(25, multiVoiceSlots.length));
      const label = currentLang === 'zh' ? `角色${letter}` : `Role ${letter}`;

      multiVoiceSlots.push({
        id: `role_${nextNum}`,
        label,
        key: nextKey,
        voice: nextVoice,
      });
      saveMultiVoiceSlots();
      setMvModalHint('');
      renderMultiVoiceModalList();
      renderMultiVoiceRack();
    };
  }
  if (ui.mvResetSlotsBtn) {
    ui.mvResetSlotsBtn.onclick = () => {
      multiVoiceSlots = sanitizeMultiVoiceSlots(cloneDefaultMultiVoiceSlots());
      listeningVoiceSlotId = null;
      saveMultiVoiceSlots();
      syncActiveMultiVoiceFromSelect();
      setMvModalHint('');
      renderMultiVoiceModalList();
      renderMultiVoiceRack();
    };
  }

  function closeStandbySocket() {
    clearTimeout(standbyTimer);
    standbyTimer = null;
    if (standbyWs) {
      const old = standbyWs;
      standbyWs = null;
      standbyGen++;
      try { old.close(1000, 'cancel_standby'); } catch (_) {}
    }
  }

  function clearBackupBuffers() {
    standbyPcmBuffer = [];
    standbySubBuffer = [];
    standbyTextSpans = [];
    backupTurnAudioSec = 0;
    backupTurnDone = false;
    backupRecentDst = '';
    backupLastAudioAt = 0;
  }

  function closeBackupSocket(clearRoute = true) {
    clearTimeout(backupHandshakeTimer);
    backupHandshakeTimer = null;
    clearTimeout(backupRefillTimer);
    backupRefillTimer = null;
    backupReady = false;
    backupGen++;
    if (backupWs) {
      const old = backupWs;
      backupWs = null;
      try { old.close(1000, 'backup_close'); } catch (_) {}
    }
    clearBackupBuffers();
    if (clearRoute) backupRoute = null;
  }

  function startPrimaryWatchdog() {
    stopPrimaryWatchdog();
    watchdogTimer = setInterval(() => {
      if (!running || isPaused || connMode !== 'hf' || !parallelBackupEnabled) return;
      if (!ready || !backupReady || !backupWs || backupWs.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      if (
        backupLastAudioAt > 0 &&
        (now - backupLastAudioAt) <= WATCHDOG_BACKUP_ACTIVE_MS &&
        primaryLastMsgAt > 0 &&
        (now - primaryLastMsgAt) >= WATCHDOG_PRIMARY_STALL_MS
      ) {
        promoteBackupToPrimary('primary_stalled_watchdog');
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  function stopPrimaryWatchdog() {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  function clearUplinkBuffers() {
    clearTimeout(cadenceFlushTimer);
    cadenceFlushTimer = null;
    cadenceBuffer = [];
    prebuffer = [];
    congestionStartMs = 0;
  }

  // ---------- 零 Token 空闲音色热池 (voiceWsPool) + 单一定时器轮询保活与 8.5 分钟防过期轮换 ----------
  function getVoicePoolKeepalivePayload() {
    if (!voicePoolKeepalivePayload) {
      // 32ms = 512 采样 16kHz 纯零静音保活包（~1 token/次，5 路轮询合计 ~13 tokens/min ≈ 0.065% 配额）
      voicePoolKeepalivePayload = JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: 'audio/pcm;rate=16000',
            data: bytesToB64(new Int16Array(512).buffer),
          },
        },
      });
    }
    return voicePoolKeepalivePayload;
  }

  function getVoiceDrainTailSilencePayload() {
    if (!voiceDrainTailSilencePayload) {
      // 400ms = 6400 采样 16kHz 纯零 Int16 PCM，在 audioStreamEnd 前给出清晰声学句尾边界防止 VAD 吞尾音节
      voiceDrainTailSilencePayload = JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: 'audio/pcm;rate=16000',
            data: bytesToB64(new Int16Array(6400).buffer),
          },
        },
      });
    }
    return voiceDrainTailSilencePayload;
  }

  function runVoicePoolKeepaliveTick() {
    if (!running || isPaused || !multiVoiceEnabled || isLegacyTranslateModel(getActiveTranslateModel()) || !connUrl) {
      stopVoicePoolKeepalive();
      return;
    }

    const now = Date.now();

    // 1. 自愈补缺：若非活跃槽位缺失/已关闭，每次 tick 最多补热 1 条防并发风暴
    const checked = new Set();
    for (const slot of multiVoiceSlots) {
      const vName = slot.voice;
      if (!vName || vName === activeSessionVoice || checked.has(vName)) continue;
      checked.add(vName);
      const entry = voiceWsPool.get(vName);
      const alive = Boolean(
        entry &&
        entry.url === connUrl &&
        entry.ws &&
        (entry.ws.readyState === WebSocket.CONNECTING || entry.ws.readyState === WebSocket.OPEN)
      );
      if (!alive) {
        voicePoolRetryCounts.set(vName, 0);
        warmVoicePoolSlot(vName, 0);
        break;
      }
    }

    // 2. 防握手过期主动轮换：空闲存活超过 8.5 分钟 (510s) 的连接，每次 tick 最多平滑重建 1 条
    let rotatedVoice = null;
    for (const [vName, entry] of [...voiceWsPool.entries()]) {
      if (
        entry.ready &&
        entry.ws &&
        entry.ws.readyState === WebSocket.OPEN &&
        entry.url === connUrl &&
        entry.openedAt > 0 &&
        (now - entry.openedAt) >= VOICE_POOL_MAX_AGE_MS
      ) {
        rotatedVoice = vName;
        evictVoicePoolEntry(vName, 'voice_pool_max_age_rotate');
        voicePoolRetryCounts.set(vName, 0);
        warmVoicePoolSlot(vName, 0);
        break;
      }
    }

    // 3. 严格单路轮询保活：从 ready && OPEN 且距离上次保活 >= 22s 的条目中，仅挑最旧的那 1 条发 1 帧 32ms 静音包
    let oldestEntry = null;
    for (const [vName, entry] of voiceWsPool.entries()) {
      if (vName === rotatedVoice) continue;
      if (
        !entry.ready ||
        !entry.ws ||
        entry.ws.readyState !== WebSocket.OPEN ||
        entry.url !== connUrl
      ) {
        continue;
      }
      const lastTs = entry.lastKeepaliveAt || entry.openedAt || 0;
      if ((now - lastTs) < VOICE_POOL_KEEPALIVE_INTERVAL_MS) continue;
      if (!oldestEntry || lastTs < (oldestEntry.lastKeepaliveAt || oldestEntry.openedAt || 0)) {
        oldestEntry = entry;
      }
    }

    if (oldestEntry) {
      if (sendWsTracked(oldestEntry.ws, getVoicePoolKeepalivePayload())) {
        oldestEntry.lastKeepaliveAt = now;
      }
    }
  }

  function startVoicePoolKeepalive() {
    if (voicePoolKeepaliveTimer) return;
    if (!running || isPaused || !multiVoiceEnabled || isLegacyTranslateModel(getActiveTranslateModel()) || !connUrl) {
      return;
    }
    voicePoolKeepaliveTimer = setInterval(runVoicePoolKeepaliveTick, VOICE_POOL_POLL_TICK_MS);
  }

  function stopVoicePoolKeepalive() {
    clearInterval(voicePoolKeepaliveTimer);
    voicePoolKeepaliveTimer = null;
  }

  function clearVoicePoolWarmTimers() {
    for (const id of voicePoolWarmTimers) {
      clearTimeout(id);
    }
    voicePoolWarmTimers = [];
  }

  function evictVoicePoolEntry(voiceName, reason = 'voice_pool_evict') {
    const entry = voiceWsPool.get(voiceName);
    if (!entry) return;
    voiceWsPool.delete(voiceName);
    clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.ws) {
      entry.ws.onopen = null;
      entry.ws.onmessage = null;
      entry.ws.onerror = null;
      entry.ws.onclose = null;
      try { entry.ws.close(1000, reason); } catch (_) {}
    }
  }

  function closeVoicePool() {
    voicePoolGen++;
    stopVoicePoolKeepalive();
    clearVoicePoolWarmTimers();
    voicePoolRetryCounts.clear();
    for (const voiceName of [...voiceWsPool.keys()]) {
      evictVoicePoolEntry(voiceName, 'voice_pool_clear');
    }
  }

  function warmVoicePoolSlot(voiceName, delayMs = 0) {
    if (
      !running ||
      isPaused ||
      !multiVoiceEnabled ||
      isLegacyTranslateModel(getActiveTranslateModel()) ||
      !voiceName ||
      voiceName === activeSessionVoice ||
      !connUrl
    ) {
      return;
    }

    const pGen = voicePoolGen;
    const openNow = () => {
      if (
        pGen !== voicePoolGen ||
        !running ||
        isPaused ||
        !multiVoiceEnabled ||
        isLegacyTranslateModel(getActiveTranslateModel()) ||
        !voiceName ||
        voiceName === activeSessionVoice ||
        !connUrl
      ) {
        return;
      }
      if (!multiVoiceSlots.some((s) => s.voice === voiceName)) {
        return;
      }

      const existing = voiceWsPool.get(voiceName);
      if (
        existing &&
        existing.url === connUrl &&
        existing.ws &&
        (existing.ws.readyState === WebSocket.CONNECTING || existing.ws.readyState === WebSocket.OPEN)
      ) {
        return;
      }
      if (existing) {
        evictVoicePoolEntry(voiceName, 'voice_pool_replace');
      }

      const targetUrl = connUrl;
      let pSock;
      try {
        pSock = new WebSocket(targetUrl);
      } catch (_) {
        return;
      }
      pSock.binaryType = 'arraybuffer';

      const entry = {
        ws: pSock,
        ready: false,
        url: targetUrl,
        timer: null,
        gen: pGen,
        openedAt: 0,
        lastKeepaliveAt: 0,
      };
      voiceWsPool.set(voiceName, entry);

      const setupPayload = buildTranslateSetup({
        model: getActiveTranslateModel(),
        targetLangCode: ui.targetLang?.value || cfg.targetLanguage || 'en',
        voiceName,
        echoTargetLanguage: Boolean(ui.echoTargetLang?.checked),
        transcripts: Boolean(ui.transcripts?.checked),
        resumeHandle: null,
      });

      const scheduleGentleRewarm = (reason, allowRetry = true) => {
        if (voiceWsPool.get(voiceName) === entry) {
          voiceWsPool.delete(voiceName);
        }
        clearTimeout(entry.timer);
        entry.timer = null;
        pSock.onopen = null;
        pSock.onmessage = null;
        pSock.onerror = null;
        pSock.onclose = null;
        try { pSock.close(1000, reason); } catch (_) {}

        if (
          !allowRetry ||
          pGen !== voicePoolGen ||
          !running ||
          isPaused ||
          !multiVoiceEnabled ||
          voiceName === activeSessionVoice
        ) {
          return;
        }
        const retries = voicePoolRetryCounts.get(voiceName) || 0;
        if (retries < VOICE_POOL_MAX_RETRIES) {
          voicePoolRetryCounts.set(voiceName, retries + 1);
          warmVoicePoolSlot(voiceName, 2500);
        }
      };

      entry.timer = setTimeout(() => {
        if (voiceWsPool.get(voiceName) === entry && !entry.ready) {
          scheduleGentleRewarm('voice_pool_timeout', true);
        }
      }, VOICE_POOL_HANDSHAKE_TIMEOUT_MS);

      pSock.onopen = () => {
        if (pGen !== voicePoolGen || voiceWsPool.get(voiceName) !== entry || !running) return;
        // 仅发送 setup 握手，绝不向空闲池发送任何音频帧（0 audio tokens/min）
        sendWsTracked(pSock, JSON.stringify(setupPayload));
      };

      const handlePoolData = (textData) => {
        if (pGen !== voicePoolGen || voiceWsPool.get(voiceName) !== entry || !running || !textData) return;
        try {
          const m = JSON.parse(textData);
          if (m.setupComplete) {
            clearTimeout(entry.timer);
            entry.timer = null;
            const readyNow = Date.now();
            entry.ready = true;
            entry.openedAt = readyNow;
            entry.lastKeepaliveAt = readyNow;
            voicePoolRetryCounts.set(voiceName, 0);
            return;
          }
          if (m.goAway) {
            scheduleGentleRewarm('voice_pool_goaway', true);
            return;
          }
          if (m.error) {
            const errText = typeof m.error === 'string' ? m.error : JSON.stringify(m.error);
            scheduleGentleRewarm('voice_pool_error', !isFatalAuthError(errText));
          }
        } catch (_) {}
      };

      pSock.onmessage = (ev) => {
        if (pGen !== voicePoolGen || voiceWsPool.get(voiceName) !== entry || !running) return;
        trackRx(ev.data);
        if (typeof ev.data === 'string') {
          handlePoolData(ev.data);
          return;
        }
        decodeWsMessageText(ev.data).then(handlePoolData).catch(() => {});
      };

      pSock.onerror = () => {
        if (voiceWsPool.get(voiceName) !== entry) return;
      };

      pSock.onclose = () => {
        if (voiceWsPool.get(voiceName) === entry) {
          scheduleGentleRewarm('voice_pool_closed', true);
        }
      };
    };

    if (delayMs > 0) {
      const tid = setTimeout(() => {
        voicePoolWarmTimers = voicePoolWarmTimers.filter((id) => id !== tid);
        openNow();
      }, delayMs);
      voicePoolWarmTimers.push(tid);
    } else {
      openNow();
    }
  }

  function syncVoicePool() {
    clearVoicePoolWarmTimers();
    if (!running || isPaused || !multiVoiceEnabled || isLegacyTranslateModel(getActiveTranslateModel()) || !connUrl) {
      closeVoicePool();
      return;
    }

    const desiredVoices = [];
    const seen = new Set();
    for (const slot of multiVoiceSlots) {
      const v = slot.voice;
      if (!v || v === activeSessionVoice || seen.has(v)) continue;
      seen.add(v);
      desiredVoices.push(v);
    }

    for (const [vName, entry] of [...voiceWsPool.entries()]) {
      if (!seen.has(vName) || entry.url !== connUrl) {
        evictVoicePoolEntry(vName, 'voice_pool_sync');
      }
    }

    let staggerIdx = 0;
    for (const vName of desiredVoices) {
      const existing = voiceWsPool.get(vName);
      if (
        existing &&
        existing.url === connUrl &&
        existing.ws &&
        (existing.ws.readyState === WebSocket.CONNECTING || existing.ws.readyState === WebSocket.OPEN)
      ) {
        continue;
      }
      warmVoicePoolSlot(vName, staggerIdx * VOICE_POOL_STAGGER_MS);
      staggerIdx++;
    }
    startVoicePoolKeepalive();
  }

  function takeReadyPooledVoiceSocket(voiceName) {
    const entry = voiceWsPool.get(voiceName);
    if (!entry) return null;
    if (
      entry.ready &&
      entry.ws &&
      entry.ws.readyState === WebSocket.OPEN &&
      entry.url === connUrl
    ) {
      voiceWsPool.delete(voiceName);
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.ws.onopen = null;
      entry.ws.onmessage = null;
      entry.ws.onerror = null;
      entry.ws.onclose = null;
      return entry.ws;
    }
    return null;
  }

  // ---------- 平行音频导轨 (activeRail + fadingRails) 与火车变轨式交叉渐变 ----------
  function closeFadingRailSocket(rail, reason = 'voice_drain_done') {
    if (!rail) return;
    clearTimeout(rail.idleTimer);
    rail.idleTimer = null;
    clearTimeout(rail.maxTimer);
    rail.maxTimer = null;
    rail.wsClosed = true;
    const sock = rail.ws;
    rail.ws = null;
    if (sock) {
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try { sock.close(1000, reason); } catch (_) {}
    }
  }

  function clearRailDelayQueue(rail) {
    if (!rail) return;
    clearTimeout(rail.delayTimer);
    rail.delayTimer = null;
    rail.delayActive = false;
    rail.needsEntryDelay = false;
    rail.drainPendingAfterDelay = false;
    rail.pendingDelayChunks = [];
  }

  function flushRailDelayQueue(rail) {
    if (!rail || rail.disposed) return;
    clearTimeout(rail.delayTimer);
    rail.delayTimer = null;
    rail.delayActive = false;
    rail.needsEntryDelay = false;
    const queued = rail.pendingDelayChunks;
    rail.pendingDelayChunks = [];
    const needDrain = rail.drainPendingAfterDelay;
    rail.drainPendingAfterDelay = false;

    if (!running || isPaused) return;
    for (const item of queued) {
      playPcmToRail(rail, item.b64, item.spliceCrossfade, item.routeId);
    }
    if (needDrain && rail.node) {
      try { rail.node.port.postMessage({ type: 'drain' }); } catch (_) {}
    }
    if (rail.wsClosed && rail !== activeRail) {
      scheduleFadingRailDispose(rail);
    }
  }

  function scheduleFadingRailDispose(rail) {
    if (!rail || rail.disposed) return;
    if (rail.delayActive) return;
    const now = Date.now();
    if (rail.workletState === 'idle' && rail.estimatedPlayEndMs <= now) {
      disposePlaybackRail(rail, false);
      return;
    }
    clearTimeout(rail.disposeTimer);
    const remainingMs = Math.max(0, rail.estimatedPlayEndMs - now);
    const waitMs = Math.min(RAIL_MAX_PLAY_WAIT_MS, remainingMs + RAIL_DISPOSE_GRACE_MS);
    rail.disposeTimer = setTimeout(() => {
      rail.disposeTimer = null;
      if (!rail || rail.disposed) return;
      if (rail.delayActive) return;
      const curNow = Date.now();
      const activelyReportingPlaying =
        rail.workletState === 'playing' &&
        rail.lastTelemetryAt > 0 &&
        (curNow - rail.lastTelemetryAt) < 1000 &&
        (curNow - (rail.drainStartedAt || curNow)) < RAIL_MAX_PLAY_WAIT_MS;
      if (activelyReportingPlaying) {
        // Worklet 实时遥测表明仍在播报真实音频缓冲：顺延等待自然播空回 idle，绝不强行掐断！
        rail.estimatedPlayEndMs = Math.max(rail.estimatedPlayEndMs, curNow + 250);
        scheduleFadingRailDispose(rail);
        return;
      }
      disposePlaybackRail(rail, false);
    }, waitMs);
  }

  function disposePlaybackRail(rail, forceFlush = false) {
    if (!rail || rail.disposed) return;
    rail.disposed = true;
    clearRailDelayQueue(rail);
    closeFadingRailSocket(rail, 'voice_drain_done');
    clearTimeout(rail.disposeTimer);
    rail.disposeTimer = null;

    const idx = fadingRails.indexOf(rail);
    if (idx !== -1) fadingRails.splice(idx, 1);

    if (rail.node) {
      if (forceFlush) {
        try { rail.node.port.postMessage({ type: 'flush' }); } catch (_) {}
      }
      rail.node.port.onmessage = null;
      try { rail.node.disconnect(); } catch (_) {}
    }
    if (rail.railGain) {
      try { rail.railGain.disconnect(); } catch (_) {}
    }
    if (activeRail === rail) {
      activeRail = null;
      playNode = null;
    }
  }

  function disposeAllFadingRails() {
    const list = fadingRails.slice();
    fadingRails = [];
    for (const r of list) {
      disposePlaybackRail(r, true);
    }
  }

  function finishFadingRailWs(rail, reason = 'voice_drain_done') {
    if (!rail || rail.disposed) return;
    closeFadingRailSocket(rail, reason);
    if (!rail.drainStartedAt) rail.drainStartedAt = Date.now();
    if (rail.delayActive) {
      rail.drainPendingAfterDelay = true;
      return;
    }
    if (rail.node) {
      try { rail.node.port.postMessage({ type: 'drain' }); } catch (_) {}
    }
    scheduleFadingRailDispose(rail);
  }

  function handleRailTelemetry(rail, msg) {
    if (!rail || rail.disposed || !msg || msg.type !== 'telemetry') return;
    const now = Date.now();
    rail.lastTelemetryAt = now;
    rail.workletState = msg.state || 'idle';
    const remSec = Number(msg.backlogSec ?? msg.bufferedSec ?? msg.queuedSec);
    if (Number.isFinite(remSec) && remSec > 0) {
      rail.estimatedPlayEndMs = Math.max(rail.estimatedPlayEndMs, now + remSec * 1000);
    }
    if (rail === activeRail) {
      handlePlaybackTelemetry(msg);
      return;
    }
    if (rail.wsClosed && !rail.delayActive && rail.workletState === 'idle') {
      disposePlaybackRail(rail, false);
    }
  }

  function createPlaybackRail(routeId = null, voice = '') {
    if (!playCtx || !gain) return null;
    const id = ++railIdSeq;
    const railGain = playCtx.createGain();
    railGain.railId = id;
    railGain.gain.value = 1.0;
    railGain.connect(gain);

    const node = new AudioWorkletNode(playCtx, 'playback-processor', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.railId = id;
    node.connect(railGain);

    const rail = {
      id,
      node,
      railGain,
      routeId: routeId || null,
      voice: voice || '',
      subSegSrc: createSubtitleSegment(srcSegments),
      subSegDst: createSubtitleSegment(dstSegments),
      workletState: 'idle',
      estimatedPlayEndMs: 0,
      lastTelemetryAt: 0,
      drainStartedAt: 0,
      needsEntryDelay: false,
      delayActive: false,
      delayTimer: null,
      pendingDelayChunks: [],
      drainPendingAfterDelay: false,
      ws: null,
      wsClosed: false,
      idleTimer: null,
      maxTimer: null,
      disposeTimer: null,
      disposed: false,
    };

    node.port.onmessage = (e) => handleRailTelemetry(rail, e.data);
    pushPlayConfigToNode(node);
    return rail;
  }

  function handleFadingRailMessage(m, rail, sock) {
    if (!rail || rail.disposed || rail.wsClosed || sock !== rail.ws || !running) return;
    if (m.error) {
      finishFadingRailWs(rail, 'voice_drain_error');
      return;
    }
    const sc = m.serverContent;
    if (!sc || isPaused) return;

    let gotChunk = false;
    for (const p of sc.modelTurn?.parts || []) {
      if (p.inlineData?.data) {
        gotChunk = true;
        // 若该旧轨仍在延迟队列计数中则按序追加，否则 0ms 直接推入旧平行导轨播放
        playPcmWithRailDelay(rail, p.inlineData.data, false, rail.routeId);
      }
    }
    if (sc.inputTranscription?.text) {
      appendText(ui.src, sc.inputTranscription.text, true, rail.subSegSrc);
    }
    if (sc.outputTranscription?.text) {
      appendText(ui.dst, sc.outputTranscription.text, true, rail.subSegDst);
    }
    if (gotChunk) {
      clearTimeout(rail.idleTimer);
      rail.idleTimer = setTimeout(() => {
        if (!rail.disposed && !rail.wsClosed) {
          finishFadingRailWs(rail, 'voice_drain_done');
        }
      }, RAIL_DRAIN_IDLE_MS);
    }
    if (sc.turnComplete) {
      finishFadingRailWs(rail, 'voice_drain_done');
    }
  }

  function moveActiveRailToFading(oldSock, prevRouteId, prevVoice, keepSocketToDrain = true) {
    if (!activeRail || activeRail.disposed) {
      return false;
    }
    const shouldDrainSocket = Boolean(keepSocketToDrain && oldSock && oldSock.readyState === WebSocket.OPEN);

    // 先清理已自然播完的空闲旧导轨
    for (const r of fadingRails.slice()) {
      if (r.wsClosed && r.workletState === 'idle' && r.estimatedPlayEndMs <= Date.now()) {
        disposePlaybackRail(r, false);
      }
    }
    // 最多保留 MAX_FADING_RAILS (8，高于 6 角色上限) 条平行渐隐旧导轨，仅在极端高频连按超限时平滑淡出最旧一条防资源泄漏
    while (fadingRails.length >= MAX_FADING_RAILS) {
      const oldest = fadingRails.shift();
      if (oldest && !oldest.disposed) {
        closeFadingRailSocket(oldest, 'voice_rail_overflow');
        if (oldest.railGain && playCtx) {
          const t0 = playCtx.currentTime;
          const cur = Number.isFinite(oldest.railGain.gain.value) ? oldest.railGain.gain.value : 1.0;
          oldest.railGain.gain.cancelScheduledValues(t0);
          oldest.railGain.gain.setValueAtTime(cur, t0);
          oldest.railGain.gain.linearRampToValueAtTime(0.0, t0 + 0.06);
        }
        clearTimeout(oldest.disposeTimer);
        oldest.disposeTimer = setTimeout(() => disposePlaybackRail(oldest, true), 65);
      }
    }

    const oldRail = activeRail;
    oldRail.routeId = prevRouteId || oldRail.routeId;
    oldRail.voice = prevVoice || oldRail.voice;
    // 未与新角色重叠前保持 1.0 原音量完整播报旧角色未播完部分
    fadingRails.push(oldRail);

    if (shouldDrainSocket) {
      // 先发送 400ms 纯数字尾静音给出清晰声学句尾边界，再发 audioStreamEnd 促使服务端吐完尾词与 turnComplete
      sendWsTracked(oldSock, getVoiceDrainTailSilencePayload());
      sendWsTracked(oldSock, JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));

      oldRail.ws = oldSock;
      oldRail.wsClosed = false;

      oldSock.onmessage = (ev) => {
        if (oldRail.disposed || oldRail.wsClosed || oldSock !== oldRail.ws || !running) return;
        trackRx(ev.data);
        if (typeof ev.data === 'string') {
          try {
            handleFadingRailMessage(JSON.parse(ev.data), oldRail, oldSock);
          } catch (_) {}
          return;
        }
        decodeWsMessageText(ev.data).then((textData) => {
          if (oldRail.disposed || oldRail.wsClosed || oldSock !== oldRail.ws || !running || !textData) return;
          try {
            handleFadingRailMessage(JSON.parse(textData), oldRail, oldSock);
          } catch (_) {}
        }).catch(() => {});
      };
      oldSock.onerror = () => {
        if (!oldRail.disposed && !oldRail.wsClosed && oldSock === oldRail.ws) {
          finishFadingRailWs(oldRail, 'voice_drain_error');
        }
      };
      oldSock.onclose = () => {
        if (!oldRail.disposed && !oldRail.wsClosed && oldSock === oldRail.ws) {
          finishFadingRailWs(oldRail, 'voice_drain_done');
        }
      };

      oldRail.idleTimer = setTimeout(() => {
        if (!oldRail.disposed && !oldRail.wsClosed) {
          finishFadingRailWs(oldRail, 'voice_drain_done');
        }
      }, RAIL_DRAIN_IDLE_MS);
      oldRail.maxTimer = setTimeout(() => {
        if (!oldRail.disposed && !oldRail.wsClosed) {
          finishFadingRailWs(oldRail, 'voice_drain_done');
        }
      }, RAIL_DRAIN_MAX_MS);
    } else {
      // 服务端已发完 turnComplete，但本地 AudioWorklet 仍有未播完的缓冲音频（或延迟队列）：直接关闭旧 WS，保留旧导轨在后台自然播完！
      try { oldSock?.close(1000, 'voice_switch'); } catch (_) {}
      oldRail.ws = null;
      oldRail.wsClosed = true;
      oldRail.drainStartedAt = Date.now();
      if (oldRail.delayActive) {
        oldRail.drainPendingAfterDelay = true;
      } else {
        if (oldRail.node) {
          try { oldRail.node.port.postMessage({ type: 'drain' }); } catch (_) {}
        }
        scheduleFadingRailDispose(oldRail);
      }
    }

    // 立即新建平行主导轨，新角色 0ms 无需排队即可发声！
    const nextRouteId = connMode === 'hf' ? (activeRoute?.id || null) : 'direct';
    const nextVoice = ui.voiceSelect?.value || 'auto';
    activeRail = createPlaybackRail(nextRouteId, nextVoice);
    playNode = activeRail?.node || null;
    playWorkletState = 'idle';
    clearTimeout(shortTurnDrainTimer);
    shortTurnDrainTimer = null;
    return true;
  }

  function reconfigureSessionIfRunning(opts = {}) {
    if (!running) return;
    const preservePlayback = Boolean(opts && opts.preservePlayback);
    const prevVoice = activeSessionVoice;
    const targetVoice = ui.voiceSelect?.value || 'auto';
    const prevRouteId = connMode === 'hf' ? (activeRoute?.id || null) : 'direct';
    const now = Date.now();
    const hasPendingCadenceSpeech = cadenceBuffer.some((it) => !it.silent);
    const hadActiveUtterance = Boolean(
      preservePlayback &&
      ws &&
      ws.readyState === WebSocket.OPEN &&
      ready &&
      (
        currentWsSentAudio ||
        hasPendingCadenceSpeech ||
        (primaryTurnAudioSec > 0 && !primaryTurnDone) ||
        (lastPrimaryAudioAt > 0 && !primaryTurnDone && (now - lastPrimaryAudioAt) < 4000)
      )
    );
    const hadLocalUnfinishedAudio = Boolean(
      preservePlayback &&
      activeRail &&
      !activeRail.disposed &&
      (
        activeRail.workletState === 'playing' ||
        activeRail.estimatedPlayEndMs > now ||
        activeRail.delayActive ||
        (activeRail.pendingDelayChunks && activeRail.pendingDelayChunks.length > 0)
      )
    );

    clearTimeout(retryTimer);
    retryTimer = null;
    retry = 0;
    closeStandbySocket();
    closeBackupSocket(true);
    clearSessionResume();
    if (preservePlayback) {
      // 平滑变轨切音色：先把上一角色留在 cadenceBuffer 的尾帧刷进旧通道，避免吞掉最后半个字
      if (hadActiveUtterance && cadenceBuffer.length > 0) {
        flushCadenceBuffer();
      } else {
        clearTimeout(cadenceFlushTimer);
        cadenceFlushTimer = null;
        cadenceBuffer = [];
      }
      congestionStartMs = 0;
    } else {
      closeVoicePool();
      disposeAllFadingRails();
      clearUplinkBuffers();
    }
    resetTurnEpoch();
    promotedSkipAudioSec = 0;
    promotedSkipTextTail = '';
    pendingSpliceCrossfade = preservePlayback;
    pendingVoiceLeadingTrim = preservePlayback;
    voiceLeadingTrimmedSec = 0;
    if (!preservePlayback) {
      stopPlayback();
    }

    let nextBackup = null;
    if (connMode === 'hf') {
      const choice = choosePrimaryAndBackupRoutes();
      if (!choice.primary) {
        fail(currentLang === 'zh' ? '后台暂无可用反代线路，请检查配置' : 'No proxy routes available');
        return;
      }
      activeRoute = choice.primary;
      nextBackup = choice.backup;
      connUrl = buildRouteWsEndpoint(activeRoute.id, activeApiKey || ui.key?.value?.trim() || '');
    } else {
      activeRoute = null;
      const nextUrl = buildActiveConnUrl();
      if (!nextUrl) {
        fail(currentLang === 'zh' ? '直连模式需要提供 API Key' : 'API Key is required for Direct mode');
        return;
      }
      connUrl = nextUrl;
    }

    updateAdvancedSummary();
    lastUplinkSpeechAt = 0;
    lastPrimaryAudioAt = 0;
    currentWsSentAudio = false;
    const old = ws;
    ws = null;
    sessionGen++;

    if ((hadActiveUtterance || hadLocalUnfinishedAudio) && moveActiveRailToFading(old, prevRouteId, prevVoice, hadActiveUtterance)) {
      // 旧导轨（含服务端在途尾词或本地尚未播完的缓冲音频）已转入后台继续原音量播完，新导轨就绪
    } else {
      try { old?.close(1000, preservePlayback ? 'voice_switch' : 'reconfig'); } catch (_) {}
      if (preservePlayback && activeRail) {
        activeRail.routeId = connMode === 'hf' ? (activeRoute?.id || null) : 'direct';
        activeRail.voice = targetVoice;
      }
    }
    if (preservePlayback && activeRail) {
      activeRail.needsEntryDelay = true;
    }

    const pooledWs = preservePlayback ? takeReadyPooledVoiceSocket(targetVoice) : null;
    if (pooledWs) {
      // 0ms 瞬切晋升：直接启用空闲热池中已握手完毕的目标音色通道
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
      const newGen = ++sessionGen;
      ws = pooledWs;
      ready = true;
      everReady = true;
      retry = 0;
      activeConnectUsedHandle = false;
      activeSessionVoice = targetVoice;
      primaryLastMsgAt = Date.now();
      setMsg('');
      bindPrimarySocketHandlers(pooledWs, newGen);

      if (isPaused) {
        currentStatusMode = 'paused';
        setStatus('status_paused', 'paused', false);
      } else {
        currentStatusMode = 'live';
        setStatus('status_live', 'live', false);
        flushPrebufferToSocket();
      }
      if (prevVoice && prevVoice !== targetVoice) {
        voicePoolRetryCounts.delete(prevVoice);
        warmVoicePoolSlot(prevVoice, VOICE_POOL_REWARM_DELAY_MS);
      }
      if (!isPaused) {
        startVoicePoolKeepalive();
      }
    } else {
      if (preservePlayback) {
        evictVoicePoolEntry(targetVoice, 'voice_pool_promote_miss');
      }
      connect();
    }

    if (connMode === 'hf' && parallelBackupEnabled && nextBackup) {
      connectBackup(nextBackup);
    }
  }

  if (ui.targetLang) {
    ui.targetLang.onchange = () => {
      localStorage.setItem('preferred_target_lang', ui.targetLang.value);
      clearSessionResume();
      reconfigureSessionIfRunning();
    };
  }

  if (ui.voiceSelect) {
    ui.voiceSelect.onchange = () => {
      localStorage.setItem('preferred_voice', ui.voiceSelect.value);
      syncActiveMultiVoiceFromSelect();
      clearSessionResume();
      reconfigureSessionIfRunning({ preservePlayback: true });
    };
  }

  // ---------- 音频来源模式与运行中热切换 ----------
  async function acquireMediaStream(mode) {
    if (mode === 'system') {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error(
          currentLang === 'zh' ? '当前浏览器不支持系统屏幕/声音内录' : 'Browser does not support system audio capture'
        );
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          suppressLocalAudioPlayback: true,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
          sampleRate: 16000,
        },
        systemAudio: 'include',
      });
      const vTrack = stream.getVideoTracks()[0];
      if (vTrack) vTrack.stop();
      const aTrack = stream.getAudioTracks()[0];
      if (!aTrack) {
        stream.getTracks().forEach((tr) => tr.stop());
        throw new Error(
          currentLang === 'zh'
            ? '未检测到系统音频，请在分享弹窗中勾选“分享系统音频”'
            : 'No system audio detected. Check "Share system audio".'
        );
      }
      return stream;
    }
    const audioConstraints = {
      channelCount: 1,
      sampleRate: 16000,
      echoCancellation: Boolean(ui.micProc?.checked),
      noiseSuppression: Boolean(ui.micProc?.checked),
      autoGainControl: false,
    };
    if (ui.inDev?.value) audioConstraints.deviceId = { exact: ui.inDev.value };
    return await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
  }

  function attachTrackEndGuard(stream) {
    const aTrack = stream?.getAudioTracks?.()[0];
    if (!aTrack) return;
    aTrack.onended = () => {
      if (!running || micStream !== stream) return;
      if (audioSourceMode === 'system') {
        setMsg(currentLang === 'zh' ? '系统音频共享已停止，正在切回麦克风…' : 'System audio share stopped, falling back to mic…');
        hotSwapInputSource('mic');
      } else {
        fail(currentLang === 'zh' ? '麦克风输入已断开，请检查设备连接后重新开始' : 'Microphone disconnected. Check device and restart.');
      }
    };
  }

  function bindStreamToAudioGraph(stream) {
    try { capSrcNode?.disconnect(); } catch (_) {}
    try { playSrcNode?.disconnect(); } catch (_) {}
    capSrcNode = null;
    playSrcNode = null;

    if (capCtx && capDsp?.entryNode) {
      capSrcNode = capCtx.createMediaStreamSource(stream);
      capSrcNode.connect(capDsp.entryNode);
    }
    if (playCtx && ptHpFilter) {
      playSrcNode = playCtx.createMediaStreamSource(stream);
      playSrcNode.connect(ptHpFilter);
    } else if (playCtx && passthroughGain) {
      playSrcNode = playCtx.createMediaStreamSource(stream);
      playSrcNode.connect(passthroughGain);
    }
    attachTrackEndGuard(stream);
  }

  function syncAudioSourceUI(mode) {
    setPillGroupActive(ui.audioSourceGroup, 'data-src', mode);
    const isSystem = mode === 'system';
    if (ui.inDevRow) ui.inDevRow.style.display = isSystem ? 'none' : 'flex';
    if (ui.outDevRow) ui.outDevRow.classList.toggle('span-full', isSystem);
  }

  async function hotSwapInputSource(targetMode) {
    const prevMode = audioSourceMode;
    audioSourceMode = targetMode;
    syncAudioSourceUI(targetMode);

    if (!running || !capCtx || !playCtx) return;

    try {
      setMsg(currentLang === 'zh' ? '正在切换音频输入源…' : 'Switching audio input source…');
      const newStream = await acquireMediaStream(targetMode);
      const oldStream = micStream;
      micStream = newStream;
      bindStreamToAudioGraph(newStream);
      oldStream?.getTracks().forEach((tr) => tr.stop());
      setMsg('');
      listDevices();
    } catch (err) {
      audioSourceMode = prevMode;
      syncAudioSourceUI(prevMode);
      setMsg(err?.message || (currentLang === 'zh' ? '切换输入源已取消' : 'Input source switch cancelled'));
    }
  }

  if (ui.audioSourceGroup) {
    ui.audioSourceGroup.querySelectorAll('.pill-btn').forEach((btn) => {
      btn.onclick = () => {
        hotSwapInputSource(btn.getAttribute('data-src'));
      };
    });
  }
  syncAudioSourceUI(audioSourceMode);

  if (ui.inDev) {
    ui.inDev.onchange = () => {
      if (running && audioSourceMode === 'mic') hotSwapInputSource('mic');
    };
  }
  if (ui.outDev) {
    ui.outDev.onchange = () => {
      if (playCtx && 'setSinkId' in playCtx) {
        playCtx.setSinkId(ui.outDev.value).catch(() => {});
      }
    };
  }

  // ---------- 连接路线、多线路选择与双线并行热备开关 ----------
  function syncConnModeUI() {
    if (ui.hfRouteRow) {
      ui.hfRouteRow.style.display = connMode === 'hf' ? '' : 'none';
    }
    setPillGroupActive(ui.connModeGroup, 'data-mode', connMode);
    updateAdvancedSummary();
  }

  if (ui.connModeGroup) {
    ui.connModeGroup.querySelectorAll('.pill-btn').forEach((btn) => {
      btn.onclick = async () => {
        const next = btn.getAttribute('data-mode');
        if (!next || next === connMode) return;
        connMode = next;
        localStorage.setItem('conn_mode', connMode);
        resetRttHistory();
        syncConnModeUI();
        if (running && connMode === 'hf' && routeUrlsById.size === 0) {
          const code = ui.code?.value?.trim() || sessionStorage.getItem('accessCode') || '';
          await fetchRoutesOnly(code);
          if (routeUrlsById.size > 0) await probeAllRoutes();
        } else {
          checkNetwork();
        }
        reconfigureSessionIfRunning();
      };
    });
  }

  if (ui.proxyRouteSelect) {
    ui.proxyRouteSelect.onchange = () => {
      selectedRouteId = ui.proxyRouteSelect.value || 'auto';
      localStorage.setItem('preferred_proxy_route', selectedRouteId);
      resetRttHistory();
      if (!running) {
        const { primary } = choosePrimaryAndBackupRoutes();
        activeRoute = primary;
        const stat = primary ? routeRttById.get(primary.id) : null;
        if (stat?.ok) recordRttSample(true, stat.rtt);
      }
      updateAdvancedSummary();
      if (running && connMode === 'hf') {
        reconfigureSessionIfRunning();
      }
    };
  }

  if (ui.parallelBackupEnable) {
    ui.parallelBackupEnable.checked = parallelBackupEnabled;
    ui.parallelBackupEnable.onchange = () => {
      parallelBackupEnabled = Boolean(ui.parallelBackupEnable.checked);
      localStorage.setItem('parallel_backup_enable', parallelBackupEnabled ? '1' : '0');
      updateAdvancedSummary();
      if (running && connMode === 'hf') {
        if (parallelBackupEnabled) {
          const exclude = new Set(activeRoute ? [activeRoute.id] : []);
          const nextBackup = getOrderedCandidateRoutes(exclude)[0] || null;
          if (nextBackup) connectBackup(nextBackup);
        } else {
          closeBackupSocket(true);
        }
      }
    };
  }
  syncConnModeUI();

  // ---------- 防卡顿缓冲池 (Jitter Buffer) 与保调追赶倍速 ----------
  if (ui.jitterBufferSelect) {
    const savedJit = localStorage.getItem('preferred_jitter_sec');
    if (savedJit && [...ui.jitterBufferSelect.options].some((o) => o.value === savedJit)) {
      ui.jitterBufferSelect.value = savedJit;
      targetJitterSec = Number(savedJit);
    } else {
      targetJitterSec = Number(ui.jitterBufferSelect.value) || 0.45;
    }
    ui.jitterBufferSelect.onchange = () => {
      targetJitterSec = Number(ui.jitterBufferSelect.value) || 0.45;
      localStorage.setItem('preferred_jitter_sec', String(targetJitterSec));
      updateAdvancedSummary();
      pushPlayConfig();
    };
  }

  if (ui.catchupRate) {
    const savedRate = localStorage.getItem('preferred_catchup_rate');
    if (savedRate && [...ui.catchupRate.options].some((o) => o.value === savedRate)) {
      ui.catchupRate.value = savedRate;
      currentCatchupRate = Math.min(1.35, Math.max(1.0, Number(savedRate)));
    } else {
      currentCatchupRate = Math.min(1.35, Math.max(1.0, Number(ui.catchupRate.value) || 1.35));
    }
    ui.catchupRate.onchange = () => {
      currentCatchupRate = Math.min(1.35, Math.max(1.0, Number(ui.catchupRate.value) || 1.35));
      localStorage.setItem('preferred_catchup_rate', String(currentCatchupRate));
      pushPlayConfig();
    };
  }

  // ---------- 噪声门 & 近讲低频削减 ----------
  function sendGateParams() {
    if (capNode) {
      capNode.port.postMessage({
        gateEnabled: Boolean(ui.gateEnable?.checked),
        gateThreshold: Number(ui.gateThreshold?.value || 0.03),
        hysteresisRatio: 0.55,
      });
    }
  }

  function updateGateUI() {
    const val = Number(ui.gateThreshold?.value || 0.03);
    if (ui.gateVal) ui.gateVal.textContent = rmsToDbLabel(val);
    const ratio = rmsToMeterRatio(val);
    if (ui.gateMarker) {
      ui.gateMarker.style.left = (ratio * 100).toFixed(2) + '%';
      ui.gateMarker.style.display = ui.gateEnable?.checked ? 'block' : 'none';
    }
    localStorage.setItem('gateThresh', String(val));
    localStorage.setItem('gateEnabled', ui.gateEnable?.checked ? '1' : '0');
    sendGateParams();
  }

  if (ui.proximityEqEnable) {
    ui.proximityEqEnable.checked = proximityEqEnabled;
    ui.proximityEqEnable.onchange = () => {
      proximityEqEnabled = Boolean(ui.proximityEqEnable.checked);
      localStorage.setItem('proximity_eq', proximityEqEnabled ? '1' : '0');
      if (capDsp?.setProximityEq) {
        capDsp.setProximityEq(proximityEqEnabled);
      }
    };
  }

  if (ui.clipLed) {
    ui.clipLed.onclick = () => {
      clearTimeout(clipClearTimer);
      clipClearTimer = null;
      ui.clipLed.classList.remove('clipped');
      ui.meterParent?.classList.remove('clipped');
    };
  }

  function triggerClipLatch() {
    if (ui.clipLed) ui.clipLed.classList.add('clipped');
    clearTimeout(clipClearTimer);
    clipClearTimer = setTimeout(() => {
      ui.clipLed?.classList.remove('clipped');
      ui.meterParent?.classList.remove('clipped');
    }, 3000);
  }

  // ---------- 设备枚举 ----------
  async function listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const canSetSink = Boolean(window.AudioContext && 'setSinkId' in AudioContext.prototype);
      const fill = (sel, kind, label) => {
        if (!sel) return;
        const cur = sel.value;
        sel.innerHTML = '';
        const defText = (kind === 'audiooutput' && !canSetSink)
          ? (currentLang === 'zh' ? '系统默认 (跟随手机系统/蓝牙耳机)' : 'Default (Follows OS / Bluetooth)')
          : (currentLang === 'zh' ? '系统默认' : 'Default');
        sel.add(new Option(defText, ''));
        devs
          .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default')
          .forEach((d, i) => sel.add(new Option(d.label || `${label} ${i + 1}`, d.deviceId)));
        sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
      };
      fill(ui.inDev, 'audioinput', currentLang === 'zh' ? '麦克风' : 'Microphone');
      fill(ui.outDev, 'audiooutput', currentLang === 'zh' ? '扬声器' : 'Speaker');
      if (ui.outDev) ui.outDev.disabled = !canSetSink;
    } catch (_) {}
  }

  // ---------- 提示音 (纯 Web Audio 合成) ----------
  function playChime(freqs) {
    if (!playCtx) return;
    try {
      const t0 = playCtx.currentTime;
      const osc1 = playCtx.createOscillator();
      const osc2 = playCtx.createOscillator();
      const g = playCtx.createGain();
      osc1.type = 'sine';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(freqs[0], t0);
      osc2.frequency.setValueAtTime(freqs[1], t0 + 0.038);
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(0.16, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.23);
      osc1.connect(g);
      osc2.connect(g);
      g.connect(masterLimiter || playCtx.destination);
      osc1.start(t0);
      osc1.stop(t0 + 0.24);
      osc2.start(t0 + 0.038);
      osc2.stop(t0 + 0.24);
    } catch (_) {}
  }

  // ---------- 直通透传 (Pointer Events + GPU scaleX + 防误锁麦) ----------
  function setPtFillProgress(progress) {
    const fill = ui.ptFill || $('ptFill');
    if (fill) {
      const p = Math.max(0, Math.min(1, progress));
      fill.style.transform = `scaleX(${p.toFixed(4)})`;
    }
  }

  function renderPassthroughState(state) {
    const ptLabel = ui.ptLabel || $('ptLabel');
    if (!ui.passthroughBtn || !ptLabel) return;

    let key = 'pt_idle';
    let icon = 'mic';
    let fallback = '按住原声直出 (双击锁定)';
    if (state === 'locked') {
      ui.passthroughBtn.className = 'passthrough-btn locked';
      key = 'pt_locked';
      icon = 'lock';
      fallback = '原声直出已锁定 (单击或快捷键退出)';
    } else if (state === 'charging') {
      ui.passthroughBtn.className = 'passthrough-btn charging';
      key = 'pt_active';
      icon = 'radio';
      fallback = '原声直出中 (松开恢复同传)';
    } else {
      ui.passthroughBtn.className = 'passthrough-btn idle';
    }
    const text = t(key, fallback);
    ptLabel.innerHTML = `${renderIcon(icon)} <span>${escapeHtml(text)}</span>`;
  }

  function startChargeAnimation() {
    cancelAnimationFrame(ptChargeRaf);
    ptChargeStartTime = performance.now();
    setPtFillProgress(0);

    function tick(now) {
      if (!isPassthrough || passthroughLocked) return;
      const elapsed = now - ptChargeStartTime;
      const progress = Math.min(1, elapsed / 5000);
      setPtFillProgress(progress);
      if (progress < 1) {
        ptChargeRaf = requestAnimationFrame(tick);
      } else {
        lockPassthrough();
      }
    }
    ptChargeRaf = requestAnimationFrame(tick);
  }

  function stopChargeAnimation() {
    cancelAnimationFrame(ptChargeRaf);
    ptChargeRaf = null;
    if (!passthroughLocked) {
      setPtFillProgress(0);
    }
  }

  function scheduleStandbyMicRelease() {
    clearTimeout(standbyMicReleaseTimer);
    if (running || isPassthrough || passthroughLocked) return;
    standbyMicReleaseTimer = setTimeout(() => {
      if (!running && !isPassthrough && !passthroughLocked) {
        try { playSrcNode?.disconnect(); } catch (_) {}
        playSrcNode = null;
        micStream?.getTracks().forEach((tr) => tr.stop());
        micStream = null;
      }
    }, 6000);
  }

  function createPlayAudioContext() {
    try {
      return new AudioContext({ sampleRate: OUT_RATE });
    } catch (_) {
      return new AudioContext();
    }
  }

  function ensureStandbyPlayGraph() {
    if (playCtx) return;
    try {
      playCtx = createPlayAudioContext();
      if (ui.outDev?.value && 'setSinkId' in playCtx) {
        playCtx.setSinkId(ui.outDev.value).catch(() => {});
      }
      masterLimiter = playCtx.createDynamicsCompressor();
      masterLimiter.threshold.value = -2;
      masterLimiter.knee.value = 3;
      masterLimiter.ratio.value = 20;
      masterLimiter.attack.value = 0.001;
      masterLimiter.release.value = 0.05;
      masterLimiter.connect(playCtx.destination);

      ptHpFilter = playCtx.createBiquadFilter();
      ptHpFilter.type = 'highpass';
      ptHpFilter.frequency.value = 110;
      ptHpFilter.Q.value = BW2_Q_DB;

      passthroughGain = playCtx.createGain();
      passthroughGain.gain.value = 0.0;
      ptHpFilter.connect(passthroughGain);
      passthroughGain.connect(masterLimiter);
    } catch (_) {}
  }

  async function activatePassthrough() {
    if (isPassthrough) return;
    isPassthrough = true;
    clearTimeout(standbyMicReleaseTimer);
    standbyMicReleaseTimer = null;

    clearUplinkBuffers();
    ensureStandbyPlayGraph();

    if (!micStream && navigator.mediaDevices?.getUserMedia) {
      acquireMediaStream('mic').then((stream) => {
        if (!running && !isPassthrough && !passthroughLocked) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        if (!micStream) {
          micStream = stream;
          bindStreamToAudioGraph(stream);
        } else {
          stream.getTracks().forEach((tr) => tr.stop());
        }
      }).catch(() => {});
    }

    if (playCtx && playCtx.state === 'suspended') {
      playCtx.resume().catch(() => {});
    }

    playChime([1046.5, 1567.98]);

    if (passthroughGain && playCtx) {
      const now = playCtx.currentTime;
      const targetVol = Math.max(0.2, Number(ui.vol?.value) || 1.0);
      passthroughGain.gain.cancelScheduledValues(now);
      passthroughGain.gain.setValueAtTime(passthroughGain.gain.value, now);
      passthroughGain.gain.linearRampToValueAtTime(targetVol, now + 0.04);
      if (gain) {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0.05, now + 0.04);
      }
    }

    renderPassthroughState('charging');
    startChargeAnimation();
  }

  function deactivatePassthrough() {
    if (!isPassthrough && !passthroughLocked) return;
    isPassthrough = false;
    passthroughLocked = false;
    activePointerId = null;
    stopChargeAnimation();
    playChime([1318.5, 1046.5]);

    if (passthroughGain && playCtx) {
      const now = playCtx.currentTime;
      passthroughGain.gain.cancelScheduledValues(now);
      passthroughGain.gain.setValueAtTime(passthroughGain.gain.value, now);
      passthroughGain.gain.linearRampToValueAtTime(0.0, now + 0.04);
      if (gain) {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(Number(ui.vol?.value ?? 1), now + 0.04);
      }
    }

    renderPassthroughState('idle');
    scheduleStandbyMicRelease();
  }

  function lockPassthrough() {
    passthroughLocked = true;
    stopChargeAnimation();
    setPtFillProgress(1);
    if (!isPassthrough) {
      activatePassthrough();
    }
    renderPassthroughState('locked');
  }

  function handlePassthroughDown() {
    if (passthroughLocked) {
      deactivatePassthrough();
      return;
    }
    const now = Date.now();
    const isDouble = (now - lastPassthroughDownTime) < 380;
    lastPassthroughDownTime = now;
    if (isDouble) {
      lockPassthrough();
      return;
    }
    activatePassthrough();
  }

  function handlePassthroughUp() {
    if (!passthroughLocked && isPassthrough) {
      deactivatePassthrough();
    }
  }

  if (ui.passthroughBtn) {
    ui.passthroughBtn.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      try { ui.passthroughBtn.setPointerCapture?.(e.pointerId); } catch (_) {}
      handlePassthroughDown();
    });
    const onPointerEnd = (e) => {
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      e.preventDefault();
      try { ui.passthroughBtn.releasePointerCapture?.(e.pointerId); } catch (_) {}
      activePointerId = null;
      handlePassthroughUp();
    };
    ui.passthroughBtn.addEventListener('pointerup', onPointerEnd);
    ui.passthroughBtn.addEventListener('pointercancel', onPointerEnd);
    ui.passthroughBtn.addEventListener('lostpointercapture', () => {
      activePointerId = null;
      handlePassthroughUp();
    });
  }

  // ---------- 快捷键 (过滤修饰键 + Esc 取消录制 + 防误触) ----------
  function updateHotkeyBtnText() {
    const keyName = (!customHotkey || customHotkey === ' ' || customHotkey === 'Space') ? 'Space' : customHotkey;
    if (ui.hotkeyPrefix) {
      ui.hotkeyPrefix.textContent = t('hotkey_label', currentLang === 'zh' ? '快捷键:' : 'Hotkey:');
    }
    if (ui.hotkeyKeycap) ui.hotkeyKeycap.textContent = keyName;
  }

  function exitHotkeyListening() {
    isListeningHotkey = false;
    ui.hotkeyBtn?.classList.remove('listening');
    updateHotkeyBtnText();
  }

  if (ui.hotkeyBtn) {
    ui.hotkeyBtn.onclick = () => {
      isListeningHotkey = true;
      ui.hotkeyBtn.classList.add('listening');
      if (ui.hotkeyPrefix) {
        ui.hotkeyPrefix.textContent = currentLang === 'zh' ? '请按任意键 (Esc 取消)' : 'Press key (Esc cancel)';
      }
      if (ui.hotkeyKeycap) ui.hotkeyKeycap.textContent = '…';
    };
  }

  function isTypingInTextInput() {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = (el.type || 'text').toLowerCase();
      return ['text', 'password', 'search', 'email', 'url', 'tel', 'number'].includes(type);
    }
    return Boolean(el.isContentEditable);
  }

  window.addEventListener('keydown', (e) => {
    // 1. 最高优先级：多角色音色槽位快捷键录制
    if (listeningVoiceSlotId) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        listeningVoiceSlotId = null;
        setMvModalHint('');
        renderMultiVoiceModalList();
        return;
      }
      if (FORBIDDEN_HOTKEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const normKey = normalizeHotkeyValue(e.key, e.code);
      if (!normKey) return;

      const ptKey = normalizeHotkeyValue(customHotkey) || 'Space';
      if (normKey === ptKey) {
        setMvModalHint(
          currentLang === 'zh'
            ? `快捷键 [${normKey}] 已被「原声直出」占用，请按其他键`
            : `Hotkey [${normKey}] is already used by Direct Mic. Press another key.`
        );
        return;
      }
      const conflictSlot = multiVoiceSlots.find((s) => s.id !== listeningVoiceSlotId && s.key === normKey);
      if (conflictSlot) {
        setMvModalHint(
          currentLang === 'zh'
            ? `快捷键 [${normKey}] 已被「${conflictSlot.label}」占用，请按其他键`
            : `Hotkey [${normKey}] is already used by "${conflictSlot.label}". Press another key.`
        );
        return;
      }

      const targetSlot = multiVoiceSlots.find((s) => s.id === listeningVoiceSlotId);
      if (targetSlot) {
        targetSlot.key = normKey;
        saveMultiVoiceSlots();
      }
      listeningVoiceSlotId = null;
      setMvModalHint('');
      renderMultiVoiceModalList();
      renderMultiVoiceRack();
      return;
    }

    // 2. 次优先级：原声透传快捷键录制（反向冲突保护）
    if (isListeningHotkey) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        exitHotkeyListening();
        return;
      }
      if (FORBIDDEN_HOTKEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const normKey = normalizeHotkeyValue(e.key, e.code);
      if (!normKey) return;

      if (multiVoiceEnabled) {
        const conflictSlot = multiVoiceSlots.find((s) => s.key === normKey);
        if (conflictSlot) {
          setMsg(
            currentLang === 'zh'
              ? `快捷键 [${normKey}] 已被多音色角色「${conflictSlot.label}」占用，请更换其他按键`
              : `Hotkey [${normKey}] conflicts with role "${conflictSlot.label}". Choose another key.`
          );
          exitHotkeyListening();
          return;
        }
      }

      customHotkey = normKey;
      localStorage.setItem('passthrough_hotkey', customHotkey);
      exitHotkeyListening();
      return;
    }

    // 3. 弹窗打开时屏蔽全部控台热键（Esc 关闭弹窗）
    if (isMultiVoiceModalOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMultiVoiceModal();
      }
      return;
    }

    // 4. 忽略修饰键与文本输入焦点
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTypingInTextInput()) return;

    const normPressed = normalizeHotkeyValue(e.key, e.code);
    if (!normPressed) return;

    // 5. 原声透传热键
    const ptKey = normalizeHotkeyValue(customHotkey) || 'Space';
    if (normPressed === ptKey) {
      e.preventDefault();
      e.stopPropagation();
      if (document.activeElement && document.activeElement !== document.body) {
        try { document.activeElement.blur(); } catch (_) {}
      }
      if (!e.repeat) {
        handlePassthroughDown();
      }
      return;
    }

    // 6. 多角色音色热键瞬切（开启且未锁音色且非长按连发）
    if (multiVoiceEnabled && !isLegacyTranslateModel(getActiveTranslateModel()) && !e.repeat) {
      const matchedSlot = multiVoiceSlots.find((s) => s.key === normPressed);
      if (matchedSlot) {
        e.preventDefault();
        e.stopPropagation();
        if (document.activeElement && document.activeElement !== document.body) {
          try { document.activeElement.blur(); } catch (_) {}
        }
        activateMultiVoiceSlot(matchedSlot.id);
      }
    }
  }, { capture: true, passive: false });

  window.addEventListener('keyup', (e) => {
    if (listeningVoiceSlotId || isListeningHotkey || isMultiVoiceModalOpen()) return;
    if (isTypingInTextInput()) return;
    const normPressed = normalizeHotkeyValue(e.key, e.code);
    const ptKey = normalizeHotkeyValue(customHotkey) || 'Space';
    if (normPressed && normPressed === ptKey) {
      e.preventDefault();
      e.stopPropagation();
      handlePassthroughUp();
    }
  }, { capture: true, passive: false });

  window.addEventListener('blur', () => {
    if (isListeningHotkey) exitHotkeyListening();
    if (listeningVoiceSlotId) {
      listeningVoiceSlotId = null;
      setMvModalHint('');
      if (isMultiVoiceModalOpen()) renderMultiVoiceModalList();
    }
    if (!passthroughLocked && isPassthrough) {
      deactivatePassthrough();
    }
  });

  // ---------- 音频编解码与上行背压平滑发送（支持双线镜像 + 流量统计） ----------
  function b64ToInt16(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    const n = len >> 1;
    return new Int16Array(bytes.buffer, 0, n);
  }

  function bytesToB64(buf) {
    const u8 = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function mergeArrayBuffers(buffers) {
    if (buffers.length === 1) return buffers[0];
    let total = 0;
    for (const b of buffers) total += b.byteLength;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const b of buffers) {
      merged.set(new Uint8Array(b), offset);
      offset += b.byteLength;
    }
    return merged.buffer;
  }

  function mirrorPayloadToBackup(payloadStr, isSilent) {
    if (!parallelBackupEnabled || !backupReady || !backupWs || backupWs.readyState !== WebSocket.OPEN) return;
    if (isPassthrough || isPaused) return;
    const bBuf = backupWs.bufferedAmount || 0;
    if (bBuf > WS_BACKPRESSURE_SOFT_BYTES && isSilent) return;
    if (bBuf >= WS_BACKPRESSURE_HARD_BYTES) return;
    sendWsTracked(backupWs, payloadStr);
  }

  function sendAudioBufferWithBackpressure(pcmBuf, isSilent = false) {
    if (isPassthrough || isPaused) return false;

    const canSendPrimary = ready && ws && ws.readyState === WebSocket.OPEN;
    const canSendBackup = parallelBackupEnabled && backupReady && backupWs && backupWs.readyState === WebSocket.OPEN;
    if (!canSendPrimary && !canSendBackup) return false;

    let payloadStr = null;
    const getPayloadStr = () => {
      if (payloadStr === null) {
        payloadStr = JSON.stringify({
          realtimeInput: {
            audio: {
              data: bytesToB64(pcmBuf),
              mimeType: 'audio/pcm;rate=16000',
            },
          },
        });
      }
      return payloadStr;
    };

    let primarySent = false;
    if (canSendPrimary) {
      const buffered = ws.bufferedAmount || 0;

      if (buffered > WS_BACKPRESSURE_SOFT_BYTES && isSilent) {
        if (canSendBackup) mirrorPayloadToBackup(getPayloadStr(), true);
        return false;
      }

      if (buffered > WS_BACKPRESSURE_HARD_BYTES) {
        const now = Date.now();
        if (!congestionStartMs) {
          congestionStartMs = now;
        } else if (now - congestionStartMs >= WS_CONGESTION_RECONNECT_MS) {
          congestionStartMs = 0;
          if (!promoteBackupToPrimary('uplink_congestion')) {
            setMsg(currentLang === 'zh' ? '检测到上行严重拥塞，正在自动重建连接…' : 'Severe uplink congestion detected, reconnecting…');
            try { ws.close(4000, 'uplink_congestion'); } catch (_) {}
          }
        }
        if (canSendBackup) mirrorPayloadToBackup(getPayloadStr(), isSilent);
        return false;
      }

      if (buffered < WS_BACKPRESSURE_SOFT_BYTES) {
        congestionStartMs = 0;
      }

      primarySent = sendWsTracked(ws, getPayloadStr());
      if (primarySent && !isSilent) {
        currentWsSentAudio = true;
        lastUplinkSpeechAt = Date.now();
      }
    }

    if (canSendBackup) {
      mirrorPayloadToBackup(getPayloadStr(), isSilent);
    }
    return primarySent;
  }

  function flushCadenceBuffer() {
    clearTimeout(cadenceFlushTimer);
    cadenceFlushTimer = null;
    if (cadenceBuffer.length === 0) return;

    const batch = cadenceBuffer;
    cadenceBuffer = [];

    if (isPassthrough || isPaused) return;
    const hasOpen = (ready && ws && ws.readyState === WebSocket.OPEN) ||
      (parallelBackupEnabled && backupReady && backupWs && backupWs.readyState === WebSocket.OPEN);
    if (!hasOpen) return;

    const allSilent = batch.every((item) => item.silent);
    const merged = mergeArrayBuffers(batch.map((item) => item.pcm));
    sendAudioBufferWithBackpressure(merged, allSilent);
  }

  function flushPrebufferToSocket() {
    if (prebuffer.length === 0 || !ready || !ws || ws.readyState !== WebSocket.OPEN || isPaused || isPassthrough) {
      prebuffer = [];
      return;
    }
    const now = Date.now();
    const fresh = prebuffer.filter((item) => (now - item.ts) <= PREBUFFER_TTL_MS);
    prebuffer = [];
    if (fresh.length === 0) return;

    const CHUNK_LIMIT = 6;
    for (let i = 0; i < fresh.length; i += CHUNK_LIMIT) {
      const slice = fresh.slice(i, i + CHUNK_LIMIT);
      const allSilent = slice.every((it) => it.silent);
      const merged = mergeArrayBuffers(slice.map((it) => it.pcm));
      sendAudioBufferWithBackpressure(merged, allSilent);
    }
  }

  // ---------- 采集端近讲 DSP 链 (#17 精确参数) ----------
  function makeSoftLimiterCurve(ceiling = 0.92, n = 4096) {
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / (n - 1) - 1;
      curve[i] = ceiling * Math.tanh(x / ceiling);
    }
    return curve;
  }

  function buildCaptureDspChain(ctx, destWorklet, proxEq = true) {
    const hpFreq = proxEq ? 130 : 100;

    const hp1 = ctx.createBiquadFilter();
    hp1.type = 'highpass';
    hp1.frequency.value = hpFreq;
    hp1.Q.value = BW4_Q1_DB;

    const hp2 = ctx.createBiquadFilter();
    hp2.type = 'highpass';
    hp2.frequency.value = hpFreq;
    hp2.Q.value = BW4_Q2_DB;

    const proximityShelf = ctx.createBiquadFilter();
    proximityShelf.type = 'lowshelf';
    proximityShelf.frequency.value = 280;
    proximityShelf.gain.value = proxEq ? -6.5 : 0;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.knee.value = 12;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.08;

    const softLimiter = ctx.createWaveShaper();
    softLimiter.curve = makeSoftLimiterCurve(0.92);
    softLimiter.oversample = '2x';

    hp1.connect(hp2);
    hp2.connect(proximityShelf);

    if (ctx.sampleRate > 20000) {
      const aaLp1 = ctx.createBiquadFilter();
      aaLp1.type = 'lowpass';
      aaLp1.frequency.value = 6400;
      aaLp1.Q.value = BW4_Q1_DB;

      const aaLp2 = ctx.createBiquadFilter();
      aaLp2.type = 'lowpass';
      aaLp2.frequency.value = 6400;
      aaLp2.Q.value = BW4_Q2_DB;

      proximityShelf.connect(aaLp1);
      aaLp1.connect(aaLp2);
      aaLp2.connect(comp);
    } else {
      proximityShelf.connect(comp);
    }

    comp.connect(softLimiter);
    softLimiter.connect(destWorklet);

    const setProximityEq = (enabled) => {
      const now = ctx.currentTime;
      const f = enabled ? 130 : 100;
      if (hp1.frequency.setTargetAtTime) {
        hp1.frequency.setTargetAtTime(f, now, 0.015);
        hp2.frequency.setTargetAtTime(f, now, 0.015);
        proximityShelf.gain.setTargetAtTime(enabled ? -6.5 : 0, now, 0.015);
      } else {
        hp1.frequency.value = f;
        hp2.frequency.value = f;
        proximityShelf.gain.value = enabled ? -6.5 : 0;
      }
    };

    return { entryNode: hp1, setProximityEq };
  }

  // ---------- 播放端 WSOLA Worklet 控制、低水位抢先接力与输出负载统计 ----------
  function pushPlayConfigToNode(node) {
    if (!node) return;
    try {
      node.port.postMessage({
        type: 'config',
        targetJitterSec,
        cadenceAllowanceSec: CADENCE_ALLOWANCE_SEC,
        maxCatchupRate: currentCatchupRate,
        lowWatermarkSec: -1, // 自动按 targetJitterSec * 0.5 触发 <10ms 低水位预警
      });
    } catch (_) {}
  }

  function pushPlayConfig() {
    if (activeRail?.node) pushPlayConfigToNode(activeRail.node);
    else if (playNode) pushPlayConfigToNode(playNode);
    for (const r of fadingRails) {
      if (!r.disposed && r.node) pushPlayConfigToNode(r.node);
    }
  }

  function scheduleShortTurnDrainFallback() {
    clearTimeout(shortTurnDrainTimer);
    if (playWorkletState !== 'buffering') return;
    const waitMs = Math.min(2200, Math.round(targetJitterSec * 1000) + 450);
    shortTurnDrainTimer = setTimeout(() => {
      shortTurnDrainTimer = null;
      if (playNode && running && !isPaused && playWorkletState === 'buffering') {
        playNode.port.postMessage({ type: 'drain' });
      }
    }, waitMs);
  }

  function handlePlaybackTelemetry(msg) {
    if (!msg || msg.type !== 'telemetry') return;

    if (ui.backlog) {
      ui.backlog.textContent = Number(msg.backlogSec || 0).toFixed(1);
    }

    if (ui.liveRateChip) {
      const rate = Number(msg.liveRate || 1.0);
      ui.liveRateChip.textContent = `${rate.toFixed(2)}x`;
      ui.liveRateChip.classList.toggle('active', rate > 1.02);
      if (msg.jumped) {
        ui.liveRateChip.classList.add('jumped');
        clearTimeout(jumpedChipTimer);
        jumpedChipTimer = setTimeout(() => {
          ui.liveRateChip?.classList.remove('jumped');
        }, 1200);
      }
    }

    renderJitterBadge(msg.state || 'idle', msg.bufferPct || 0);
    if (msg.state !== 'buffering') {
      clearTimeout(shortTurnDrainTimer);
      shortTurnDrainTimer = null;
    }

    // 低水位抢先双线接力：如 1.00s 缓冲跌破 0.50s，不等耗尽、不等断线，立即接入备线！
    const lowThreshold = targetJitterSec * 0.5;
    const hitLowWatermark =
      Boolean(msg.lowWatermark) ||
      (msg.state === 'playing' && typeof msg.bufferedSec === 'number' && msg.bufferedSec < lowThreshold);

    if (
      hitLowWatermark &&
      running &&
      !isPaused &&
      connMode === 'hf' &&
      parallelBackupEnabled &&
      backupReady &&
      backupWs &&
      backupWs.readyState === WebSocket.OPEN
    ) {
      const now = Date.now();
      const primaryLagged = lastPrimaryAudioAt === 0 || (now - lastPrimaryAudioAt) > 300;
      const backupAheadByTime = backupLastAudioAt > lastPrimaryAudioAt;
      const backupAheadByDur = backupTurnAudioSec > primaryTurnAudioSec + 0.05;
      const backupAheadBySub = backupRecentDst.length > primaryRecentDst.length && backupRecentDst.length >= 3;
      if (primaryLagged && (backupAheadByTime || backupAheadByDur || backupAheadBySub)) {
        promoteBackupToPrimary('low_watermark');
      }
    }
  }

  function playPcmToRail(rail, b64, spliceCrossfade = false, routeIdOverride = null) {
    if (!playCtx || !rail || rail.disposed || !rail.node || isPaused || !running) return 0;

    if (playCtx.state === 'suspended' && document.visibilityState === 'visible') {
      playCtx.resume().catch(() => {});
    }

    const i16 = b64ToInt16(b64);
    const n = i16.length;
    if (!n) return 0;

    const f32 = new Float32Array(n);
    for (let i = 0; i < n; i++) f32[i] = i16[i] / 32768;

    rail.node.port.postMessage(
      { type: 'push', samples: f32, spliceCrossfade: Boolean(spliceCrossfade) },
      [f32.buffer]
    );

    const durSec = n / OUT_RATE;
    const nowMs = Date.now();
    rail.estimatedPlayEndMs = Math.max(rail.estimatedPlayEndMs, nowMs) + durSec * 1000;
    if (rail.workletState === 'idle') {
      rail.workletState = 'buffering';
    }

    // 严格按实际推送至前端播放器的译文音频时长累计各线路输出负载占比（不计未播备线缓存）
    const contribId = routeIdOverride || rail.routeId || (connMode === 'hf' ? (activeRoute?.id || 'proxy') : 'direct');
    routeOutputSecById.set(contribId, (routeOutputSecById.get(contribId) || 0) + durSec);
    renderRouteOutputLoad();

    if (rail === activeRail && playWorkletState !== 'playing') {
      playWorkletState = 'buffering';
      scheduleShortTurnDrainFallback();
    }
    return durSec;
  }

  function playPcmWithRailDelay(rail, b64, spliceCrossfade = false, routeIdOverride = null) {
    if (!playCtx || !rail || rail.disposed || !rail.node || isPaused || !running || !b64) return 0;

    if (rail.delayActive) {
      rail.pendingDelayChunks.push({ b64, spliceCrossfade: Boolean(spliceCrossfade), routeId: routeIdOverride });
      return getPcmBase64DurationSec(b64);
    }

    if (rail.needsEntryDelay && voiceSwitchDelaySec > 0) {
      rail.needsEntryDelay = false;
      rail.delayActive = true;
      rail.pendingDelayChunks.push({ b64, spliceCrossfade: Boolean(spliceCrossfade), routeId: routeIdOverride });
      const delayMs = Math.round(voiceSwitchDelaySec * 1000);
      rail.delayTimer = setTimeout(() => flushRailDelayQueue(rail), delayMs);
      return getPcmBase64DurationSec(b64);
    }

    rail.needsEntryDelay = false;
    return playPcmToRail(rail, b64, spliceCrossfade, routeIdOverride);
  }

  function playPcm(b64, spliceCrossfade = false, routeIdOverride = null) {
    return playPcmWithRailDelay(activeRail, b64, spliceCrossfade, routeIdOverride);
  }

  function stopPlayback() {
    clearTimeout(shortTurnDrainTimer);
    shortTurnDrainTimer = null;
    playWorkletState = 'idle';
    if (activeRail) {
      clearRailDelayQueue(activeRail);
      activeRail.workletState = 'idle';
      activeRail.estimatedPlayEndMs = 0;
    }
    if (playNode) {
      try { playNode.port.postMessage({ type: 'flush' }); } catch (_) {}
    }
    if (ui.backlog) ui.backlog.textContent = '0.0';
    if (ui.liveRateChip) {
      ui.liveRateChip.textContent = '1.00x';
      ui.liveRateChip.classList.remove('active', 'jumped');
    }
    renderJitterBadge('idle', 0);
  }

  function jumpToLatest() {
    if (!playCtx || !playNode) return;
    disposeAllFadingRails();
    stopPlayback();
  }
  if (ui.jumpLatest) ui.jumpLatest.onclick = jumpToLatest;

  // ---------- 电平表与三态门限更新 ----------
  function updateMeterAndGateDisplay(rms, peak, clipped, gateState) {
    const ratio = rmsToMeterRatio(rms);
    const peakRatio = rmsToMeterRatio(peak || rms);
    const now = performance.now();

    if (ui.meter) {
      ui.meter.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }

    if (peakRatio >= peakHoldRatio || now >= peakHoldUntilMs) {
      peakHoldRatio = peakRatio;
      peakHoldUntilMs = now + 1500;
    } else {
      peakHoldRatio = Math.max(peakRatio, peakHoldRatio - 0.008);
    }

    if (ui.peakHoldTick) {
      ui.peakHoldTick.style.left = (Math.min(1, peakHoldRatio) * 100).toFixed(2) + '%';
      ui.peakHoldTick.className = 'peak-tick' + (
        clipped ? ' clip' : (peakHoldRatio >= 0.90 ? ' hot' : (peakHoldRatio > 0.02 ? ' active' : ''))
      );
    }

    if (clipped) {
      triggerClipLatch();
    }

    const isHot = ratio >= 0.90;
    if (ui.meterParent) {
      ui.meterParent.classList.toggle('gated', gateState === 'closed');
      ui.meterParent.classList.toggle('hold', gateState === 'hold');
      ui.meterParent.classList.toggle('hot', isHot && !clipped);
      if (clipped) ui.meterParent.classList.add('clipped');
    }

    if (ui.gateState) {
      if (gateState === 'open') {
        ui.gateState.className = 'gate-badge open';
        setDynamic(ui.gateState, 'gate_open', false);
      } else if (gateState === 'hold') {
        ui.gateState.className = 'gate-badge hold';
        setDynamic(ui.gateState, 'gate_hold', false);
      } else {
        ui.gateState.className = 'gate-badge closed';
        setDynamic(ui.gateState, 'gate_muted', false);
      }
    }
  }

  function resetMeterDisplay() {
    peakHoldRatio = 0;
    peakHoldUntilMs = 0;
    clearTimeout(clipClearTimer);
    clipClearTimer = null;
    if (ui.meter) ui.meter.style.transform = 'scaleX(0)';
    if (ui.peakHoldTick) {
      ui.peakHoldTick.style.left = '0%';
      ui.peakHoldTick.className = 'peak-tick';
    }
    ui.clipLed?.classList.remove('clipped');
    if (ui.meterParent) {
      ui.meterParent.className = 'meter gated';
    }
    if (ui.gateState) {
      ui.gateState.className = 'gate-badge closed';
      setDynamic(ui.gateState, 'gate_muted', false);
    }
  }

  // ---------- 音频引擎启动与关闭 ----------
  async function startAudio() {
    stopAudio();

    micStream = await acquireMediaStream(audioSourceMode);

    try {
      capCtx = new AudioContext({ sampleRate: 16000 });
    } catch (_) {
      capCtx = new AudioContext();
    }
    await capCtx.audioWorklet.addModule('capture-worklet.js');

    playCtx = createPlayAudioContext();
    if (ui.outDev?.value && 'setSinkId' in playCtx) {
      playCtx.setSinkId(ui.outDev.value).catch(() => {});
    }
    await playCtx.audioWorklet.addModule('playback-worklet.js');

    const attachCtxResume = (ctx) => {
      if (!ctx) return;
      ctx.onstatechange = () => {
        if (running && ctx.state === 'suspended' && document.visibilityState === 'visible') {
          ctx.resume().catch(() => {});
        }
      };
    };
    attachCtxResume(capCtx);
    attachCtxResume(playCtx);

    masterLimiter = playCtx.createDynamicsCompressor();
    masterLimiter.threshold.value = -2;
    masterLimiter.knee.value = 3;
    masterLimiter.ratio.value = 20;
    masterLimiter.attack.value = 0.001;
    masterLimiter.release.value = 0.05;
    masterLimiter.connect(playCtx.destination);

    gain = playCtx.createGain();
    gain.gain.value = Number(ui.vol?.value ?? 1);
    gain.connect(masterLimiter);

    activeRail = createPlaybackRail(
      connMode === 'hf' ? (activeRoute?.id || null) : 'direct',
      ui.voiceSelect?.value || 'auto'
    );
    playNode = activeRail?.node || null;

    ptHpFilter = playCtx.createBiquadFilter();
    ptHpFilter.type = 'highpass';
    ptHpFilter.frequency.value = 110;
    ptHpFilter.Q.value = BW2_Q_DB;

    passthroughGain = playCtx.createGain();
    passthroughGain.gain.value = 0.0;
    ptHpFilter.connect(passthroughGain);
    passthroughGain.connect(masterLimiter);

    if (capCtx.state === 'suspended') await capCtx.resume();
    if (playCtx.state === 'suspended') await playCtx.resume();

    capNode = new AudioWorkletNode(capCtx, 'capture-processor');
    capDsp = buildCaptureDspChain(capCtx, capNode, proximityEqEnabled);

    capNode.port.onmessage = (e) => {
      const { pcm, preRollPcm, rms, level, peak, clipped, gateOpen, gateState } = e.data || {};
      if (!pcm) return;

      const curRms = typeof rms === 'number' ? rms : (level || 0);
      const curState = gateState || (gateOpen ? 'open' : 'closed');
      const isSilent = curState === 'closed';
      const preRollBuf = (preRollPcm && typeof preRollPcm.byteLength === 'number' && preRollPcm.byteLength > 0)
        ? (ArrayBuffer.isView(preRollPcm)
            ? preRollPcm.buffer.slice(preRollPcm.byteOffset, preRollPcm.byteOffset + preRollPcm.byteLength)
            : preRollPcm)
        : null;

      updateMeterAndGateDisplay(curRms, peak || curRms, Boolean(clipped), curState);

      if (isPaused || isPassthrough) return;

      const hasPrimaryOpen = ready && ws && ws.readyState === WebSocket.OPEN;
      if (!isSilent && hasPrimaryOpen) {
        lastUplinkSpeechAt = Date.now();
      }
      if (!hasPrimaryOpen) {
        const now = Date.now();
        if (preRollBuf) {
          prebuffer.push({ pcm: preRollBuf, ts: now, silent: false });
          while (prebuffer.length > PREBUFFER_MAX_FRAMES) prebuffer.shift();
        }
        prebuffer.push({ pcm, ts: now, silent: isSilent });
        while (prebuffer.length > PREBUFFER_MAX_FRAMES) prebuffer.shift();
        if (parallelBackupEnabled && backupReady && backupWs && backupWs.readyState === WebSocket.OPEN) {
          if (preRollBuf) {
            const merged = mergeArrayBuffers([preRollBuf, pcm]);
            sendAudioBufferWithBackpressure(merged, false);
          } else {
            sendAudioBufferWithBackpressure(pcm, isSilent);
          }
        }
        return;
      }

      if (prebuffer.length > 0) {
        flushPrebufferToSocket();
      }

      if (preRollBuf) {
        // 门限从 closed -> open 触发预卷补偿：先冲刷此前残留静音帧，再将 preRollPcm 与当前首帧零延迟合并直发
        if (cadenceBuffer.length > 0) {
          flushCadenceBuffer();
        }
        const merged = mergeArrayBuffers([preRollBuf, pcm]);
        sendAudioBufferWithBackpressure(merged, false);
        return;
      }

      cadenceBuffer.push({ pcm, silent: isSilent });
      if (cadenceBuffer.length >= SMOOTH_BATCH_SIZE) {
        flushCadenceBuffer();
      } else if (!cadenceFlushTimer) {
        cadenceFlushTimer = setTimeout(flushCadenceBuffer, CADENCE_FLUSH_TIMEOUT_MS);
      }
    };

    sendGateParams();
    bindStreamToAudioGraph(micStream);

    const muteGain = capCtx.createGain();
    muteGain.gain.value = 0;
    capNode.connect(muteGain);
    muteGain.connect(capCtx.destination);
  }

  function stopAudio() {
    clearTimeout(standbyMicReleaseTimer);
    standbyMicReleaseTimer = null;
    disposeAllFadingRails();
    stopPlayback();
    if (activeRail) {
      disposePlaybackRail(activeRail);
    }
    isPassthrough = false;
    passthroughLocked = false;
    activePointerId = null;
    stopChargeAnimation();
    clearUplinkBuffers();

    try { capSrcNode?.disconnect(); } catch (_) {}
    try { playSrcNode?.disconnect(); } catch (_) {}
    try { capNode?.disconnect(); } catch (_) {}
    try { playNode?.disconnect(); } catch (_) {}
    try { gain?.disconnect(); } catch (_) {}
    capCtx?.close().catch(() => {});
    playCtx?.close().catch(() => {});
    micStream?.getTracks().forEach((tr) => tr.stop());

    capNode = null;
    capCtx = null;
    capSrcNode = null;
    capDsp = null;
    playCtx = null;
    playNode = null;
    gain = null;
    masterLimiter = null;
    playSrcNode = null;
    ptHpFilter = null;
    passthroughGain = null;
    micStream = null;

    resetMeterDisplay();
    renderPassthroughState('idle');
  }

  // ---------- 统一单引擎 Live Translate buildSetup() ----------
  function buildTranslateSetup({ model, targetLangCode, voiceName, echoTargetLanguage, transcripts, resumeHandle }) {
    const activeModel = model || getActiveTranslateModel();
    const effectiveLang = normalizeTargetLangCode(targetLangCode);
    const generationConfig = {
      responseModalities: ['AUDIO'],
      translationConfig: {
        targetLanguageCode: effectiveLang,
        echoTargetLanguage: Boolean(echoTargetLanguage),
      },
    };
    if (!isLegacyTranslateModel(activeModel) && voiceName && voiceName !== 'auto') {
      generationConfig.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      };
    }
    const setup = {
      model: activeModel,
      generationConfig,
      contextWindowCompression: {
        triggerTokens: 16384,
        slidingWindow: { targetTokens: 8192 },
      },
      sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
    };
    if (!isLegacyTranslateModel(activeModel) && effectiveLang === 'yue') {
      // 普通话 -> 粤语同源极易漂移回普通话口音，补充 systemInstruction 强制锁定地道港式粤语口语与发音
      setup.systemInstruction = {
        parts: [
          {
            text: 'Translate and speak strictly in natural spoken Hong Kong Cantonese (廣東話 / 粵語, using authentic colloquial Cantonese vocabulary and pronunciation such as 係、唔、佢、嘅、咁、啲、乜嘢). Never speak Mandarin (普通话) pronunciation or phrasing.',
          },
        ],
      };
    }
    if (transcripts) {
      setup.inputAudioTranscription = {};
      setup.outputAudioTranscription = {};
    }
    return { setup };
  }

  function buildSetup(useResumeHandle = true) {
    const model = getActiveTranslateModel();
    const targetLangCode = ui.targetLang?.value || cfg.targetLanguage || 'en';
    const voiceName = ui.voiceSelect?.value || 'auto';
    const echoTargetLanguage = Boolean(ui.echoTargetLang?.checked);
    const transcripts = Boolean(ui.transcripts?.checked);
    const sig = getCurrentSessionSig();
    const resumeHandle = (useResumeHandle && sessionResumeHandle && sessionResumeSig === sig)
      ? sessionResumeHandle
      : null;

    activeSessionVoice = voiceName;
    return {
      payload: buildTranslateSetup({ model, targetLangCode, voiceName, echoTargetLanguage, transcripts, resumeHandle }),
      usedHandle: Boolean(resumeHandle),
    };
  }

  // ---------- WebSocket 消息解码与主/备通道绑定 ----------
  async function decodeWsMessageText(data) {
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
    if (data instanceof Blob) return await data.text();
    return '';
  }

  function isFatalAuthError(errText) {
    return /api\s*key|invalid.*key|access\s*code|访问密码|访问码|unauth|forbidden|permission\s*denied|quota|billing|401|403|未提供\s*gemini/i.test(
      String(errText || '')
    );
  }

  function bindPrimarySocketHandlers(sock, gen) {
    sock.onmessage = (ev) => {
      if (gen !== sessionGen || sock !== ws) return;
      trackRx(ev.data);
      if (typeof ev.data === 'string') {
        try {
          handleServer(JSON.parse(ev.data), gen, sock);
        } catch (_) {}
        return;
      }
      decodeWsMessageText(ev.data).then((textData) => {
        if (gen !== sessionGen || sock !== ws || !textData) return;
        try {
          handleServer(JSON.parse(textData), gen, sock);
        } catch (_) {}
      }).catch(() => {});
    };

    sock.onerror = () => {
      if (gen !== sessionGen || sock !== ws) return;
    };

    sock.onclose = (ev) => {
      if (gen !== sessionGen || sock !== ws) return;
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
      ready = false;
      if (!running) return;

      if (promoteBackupToPrimary('primary_close')) {
        return;
      }

      if (activeConnectUsedHandle && [1007, 1008, 1011].includes(ev.code)) {
        clearSessionResume();
        retry = 0;
        connect();
        return;
      }

      if (!everReady && retry === 0) {
        const routeHint = activeRoute ? ` [${activeRoute.name}]` : '';
        const detail = ev.reason ? ` (${ev.code}: ${ev.reason})` : ` (Code: ${ev.code || 1006})`;
        const defaultErr = currentLang === 'zh' ? '网络节点不可达' : 'Node unreachable';
        fail((ui.msg?.textContent || defaultErr) + routeHint + detail);
        checkNetwork();
        return;
      }
      scheduleReconnect(ev.reason);
    };
  }

  function connect() {
    if (!running) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
    closeStandbySocket();

    clearTimeout(cadenceFlushTimer);
    cadenceFlushTimer = null;
    cadenceBuffer = [];
    congestionStartMs = 0;

    ready = false;
    currentWsSentAudio = false;
    const gen = ++sessionGen;
    currentStatusMode = 'connecting';
    setStatus('status_connecting', 'connecting', false);

    let sock;
    try {
      sock = new WebSocket(connUrl);
    } catch (_) {
      const routeName = activeRoute?.name || (currentLang === 'zh' ? '当前线路' : 'selected route');
      fail(
        currentLang === 'zh'
          ? `连接地址异常 (${routeName})，请检查后台线路配置`
          : `Invalid endpoint configuration (${routeName})`
      );
      return;
    }

    ws = sock;
    sock.binaryType = 'arraybuffer';

    const { payload: setupPayload, usedHandle } = buildSetup(true);
    activeConnectUsedHandle = usedHandle;

    handshakeTimer = setTimeout(() => {
      if (gen !== sessionGen || sock !== ws || ready || !running) return;
      if (promoteBackupToPrimary('handshake_timeout')) {
        return;
      }
      if (everReady) {
        try { sock.close(4001, 'handshake_timeout'); } catch (_) {}
      } else {
        const routeHint = activeRoute ? ` (${activeRoute.name})` : '';
        fail(
          currentLang === 'zh'
            ? `握手超时${routeHint} (12s 未收到 setupComplete)，请检查 API Key 或切换线路`
            : `Handshake timed out${routeHint} (12s). Check API Key or switch route.`
        );
        checkNetwork();
      }
    }, 12000);

    sock.onopen = () => {
      if (gen !== sessionGen || sock !== ws) return;
      sendWsTracked(sock, JSON.stringify(setupPayload));
    };

    bindPrimarySocketHandlers(sock, gen);
  }

  // ---------- 双线并行热备通道 (backupWs) 与 "1234567 -> 8" 精确无缝顶替 ----------
  function scheduleBackupRefill(delayMs = 1500, fallbackRouteId = null) {
    clearTimeout(backupRefillTimer);
    backupRefillTimer = null;
    if (!running || !parallelBackupEnabled || connMode !== 'hf') return;

    backupRefillTimer = setTimeout(() => {
      backupRefillTimer = null;
      if (!running || !parallelBackupEnabled || connMode !== 'hf' || backupWs) return;
      const exclude = new Set(activeRoute ? [activeRoute.id] : []);
      let candidates = getOrderedCandidateRoutes(exclude);
      if (candidates.length === 0) return;

      if (fallbackRouteId && candidates.length > 1) {
        const nonFailed = candidates.filter((r) => r.id !== fallbackRouteId);
        if (nonFailed.length > 0) candidates = nonFailed;
      }
      connectBackup(candidates[0]);
    }, delayMs);
  }

  function handleBackupServerMessage(m, bGen, bSock) {
    if (bGen !== backupGen || bSock !== backupWs || !running) return;

    if (m.error) {
      clearTimeout(backupHandshakeTimer);
      backupHandshakeTimer = null;
      const failedId = backupRoute?.id || null;
      closeBackupSocket(true);
      if (!isFatalAuthError(typeof m.error === 'string' ? m.error : JSON.stringify(m.error))) {
        scheduleBackupRefill(3000, failedId);
      }
      return;
    }

    if (m.setupComplete) {
      clearTimeout(backupHandshakeTimer);
      backupHandshakeTimer = null;
      backupReady = true;
      updateAdvancedSummary();
      return;
    }

    if (m.goAway) {
      const oldId = backupRoute?.id || null;
      closeBackupSocket(true);
      scheduleBackupRefill(1000, oldId);
      return;
    }

    const sc = m.serverContent;
    if (!sc || isPaused) return;

    const now = Date.now();
    maybeResetTurnEpoch(now);

    if (sc.interrupted) {
      standbyPcmBuffer = [];
      standbySubBuffer = [];
      standbyTextSpans = [];
      backupTurnAudioSec = 0;
      backupRecentDst = '';
    }

    for (const p of sc.modelTurn?.parts || []) {
      if (p.inlineData?.data) {
        const b64 = p.inlineData.data;
        const durSec = getPcmBase64DurationSec(b64);
        backupTurnAudioSec += durSec;
        standbyPcmBuffer.push({ b64, durSec, cumSec: backupTurnAudioSec, ts: now });
        backupLastAudioAt = now;
        backupTurnDone = false;
      }
    }
    while (
      standbyPcmBuffer.length > STANDBY_BUFFER_MAX_ITEMS ||
      (standbyPcmBuffer.length > 0 && (now - standbyPcmBuffer[0].ts) > STANDBY_BUFFER_TTL_MS)
    ) {
      standbyPcmBuffer.shift();
    }

    const srcTxt = sc.inputTranscription?.text || '';
    const dstTxt = sc.outputTranscription?.text || '';
    if (dstTxt) {
      const startChar = backupRecentDst.length;
      backupRecentDst += dstTxt;
      const endChar = backupRecentDst.length;
      standbyTextSpans.push({ text: dstTxt, startChar, endChar, cumAudioSec: backupTurnAudioSec, ts: now });

      // 防止长时间同传无限增长，超出 1200 字符裁剪头部并平移索引
      if (backupRecentDst.length > 1200) {
        const cut = backupRecentDst.length - 720;
        backupRecentDst = backupRecentDst.slice(cut);
        const shifted = [];
        for (const sp of standbyTextSpans) {
          if (sp.endChar > cut) {
            shifted.push({
              ...sp,
              startChar: Math.max(0, sp.startChar - cut),
              endChar: sp.endChar - cut,
            });
          }
        }
        standbyTextSpans = shifted;
      }
    }

    if (srcTxt || dstTxt) {
      standbySubBuffer.push({ src: srcTxt, dst: dstTxt, ts: now });
      while (
        standbySubBuffer.length > STANDBY_BUFFER_MAX_ITEMS ||
        (standbySubBuffer.length > 0 && (now - standbySubBuffer[0].ts) > STANDBY_BUFFER_TTL_MS)
      ) {
        standbySubBuffer.shift();
      }
    }

    if (sc.turnComplete) {
      backupTurnDone = true;
    }
  }

  function connectBackup(route) {
    if (!running || !parallelBackupEnabled || connMode !== 'hf' || !route) return;
    if (!routeUrlsById.has(route.id)) return;
    if (activeRoute && route.id === activeRoute.id) return;

    closeBackupSocket(false);
    backupRoute = route;
    const bGen = ++backupGen;

    const bUrl = buildRouteWsEndpoint(route.id, activeApiKey || ui.key?.value?.trim() || '');
    if (!bUrl) return;

    let bSock;
    try {
      bSock = new WebSocket(bUrl);
    } catch (_) {
      backupRoute = null;
      return;
    }

    backupWs = bSock;
    bSock.binaryType = 'arraybuffer';
    const { payload: setupPayload } = buildSetup(false);

    backupHandshakeTimer = setTimeout(() => {
      if (bGen === backupGen && backupWs === bSock && !backupReady) {
        const failedId = backupRoute?.id || null;
        closeBackupSocket(true);
        scheduleBackupRefill(4000, failedId);
      }
    }, 12000);

    bSock.onopen = () => {
      if (bGen !== backupGen || backupWs !== bSock || !running) return;
      sendWsTracked(bSock, JSON.stringify(setupPayload));
    };

    bSock.onmessage = (ev) => {
      if (bGen !== backupGen || backupWs !== bSock || !running) return;
      trackRx(ev.data);
      if (typeof ev.data === 'string') {
        try {
          handleBackupServerMessage(JSON.parse(ev.data), bGen, bSock);
        } catch (_) {}
        return;
      }
      decodeWsMessageText(ev.data).then((textData) => {
        if (bGen !== backupGen || backupWs !== bSock || !running || !textData) return;
        try {
          handleBackupServerMessage(JSON.parse(textData), bGen, bSock);
        } catch (_) {}
      }).catch(() => {});
    };

    bSock.onerror = () => {
      if (bGen !== backupGen || backupWs !== bSock) return;
    };

    bSock.onclose = () => {
      if (bGen !== backupGen || backupWs !== bSock) return;
      clearTimeout(backupHandshakeTimer);
      backupHandshakeTimer = null;
      const failedId = backupRoute?.id || null;
      backupReady = false;
      backupWs = null;
      clearBackupBuffers();
      backupRoute = null;
      if (running && parallelBackupEnabled && connMode === 'hf') {
        scheduleBackupRefill(3000, failedId);
      }
    };
  }

  function promoteBackupToPrimary(reason = 'failover') {
    if (!running || !parallelBackupEnabled || !backupReady || !backupWs || backupWs.readyState !== WebSocket.OPEN) {
      return false;
    }

    const promotedWs = backupWs;
    const promotedRoute = backupRoute;
    const oldPrimaryRoute = activeRoute;
    const bufferedAudio = standbyPcmBuffer;
    const bufferedSubs = standbySubBuffer;
    const snapBackupRecentDst = backupRecentDst;
    const snapBackupTurnSec = backupTurnAudioSec;
    const snapPrimaryTurnSec = primaryTurnAudioSec;
    const snapPrimaryRecentDst = primaryRecentDst;

    // 1. 解除备线绑定并清理旧定时器
    clearTimeout(backupHandshakeTimer);
    backupHandshakeTimer = null;
    clearTimeout(backupRefillTimer);
    backupRefillTimer = null;
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
    clearTimeout(retryTimer);
    retryTimer = null;
    closeStandbySocket();

    backupWs = null;
    backupReady = false;
    backupRoute = null;
    backupGen++;

    // 2. 作废旧主路并原子提升备线为主路
    const oldWs = ws;
    const newGen = ++sessionGen;
    ws = promotedWs;
    try { oldWs?.close(1000, `failover_${reason}`); } catch (_) {}

    activeRoute = promotedRoute;
    connUrl = promotedRoute ? buildRouteWsEndpoint(promotedRoute.id, activeApiKey || ui.key?.value?.trim() || '') : connUrl;
    ready = true;
    everReady = true;
    retry = 0;
    congestionStartMs = 0;
    activeConnectUsedHandle = false;
    clearSessionResume();
    primaryLastMsgAt = Date.now();

    bindPrimarySocketHandlers(promotedWs, newGen);

    // 3. 连贯性对齐引擎（"1234567 -> 8" 精确衔接 + 采样级裁剪 + 12ms Hann 交叉淡化）
    promotedSkipAudioSec = 0;
    promotedSkipTextTail = '';
    pendingSpliceCrossfade = true;

    if (!isPaused) {
      const anchor = findTextOverlapAnchor(snapPrimaryRecentDst, snapBackupRecentDst);
      let cutSec = snapPrimaryTurnSec;
      let skipAllBuffered = false;
      let dstTailToEmit = '';

      if (anchor) {
        if (anchor.kind === 'aligned') {
          // 优先级 1A：文本语义重叠锚定，精确找到 "7" 结束、"8" 开始切点
          cutSec = mapBackupCharIdxToAudioSec(anchor.matchEndIdx);
          dstTailToEmit = snapBackupRecentDst.slice(anchor.matchEndIdx);
        } else if (anchor.kind === 'behind') {
          // 优先级 1B：备路略落后于主路（如主路 "1234567"，备路 "12345"）
          skipAllBuffered = true;
          const durGap = snapPrimaryTurnSec - snapBackupTurnSec;
          const estGap = durGap > 0.04 ? durGap : Math.max(0.08, anchor.lagChars * 0.14);
          promotedSkipAudioSec = Math.min(PROMOTED_SKIP_MAX_SEC, estGap);
          promotedSkipTextTail = anchor.remainingTail;
        }
      } else {
        // 优先级 2：回合音频时长精确对齐兜底
        if (snapBackupTurnSec < snapPrimaryTurnSec - 0.02) {
          skipAllBuffered = true;
          promotedSkipAudioSec = Math.min(PROMOTED_SKIP_MAX_SEC, snapPrimaryTurnSec - snapBackupTurnSec);
        } else {
          cutSec = snapPrimaryTurnSec;
        }
      }

      const now = Date.now();
      let latestAudioTs = lastPrimaryAudioAt;
      let replayedDurSec = 0;

      if (!skipAllBuffered && bufferedAudio.length > 0) {
        let isFirstSpliceChunk = true;
        for (const chunk of bufferedAudio) {
          if ((now - chunk.ts) > STANDBY_BUFFER_TTL_MS) continue;
          const chunkStartSec = chunk.cumSec - chunk.durSec;
          if (chunk.cumSec <= cutSec + 0.002) {
            continue; // 该包在主路已播完，跳过防重复
          }

          let outB64 = chunk.b64;
          if (chunkStartSec < cutSec) {
            // 跨越 cutSec 的边界包：执行样本级精确裁剪，从 "8" 开头切入！
            const trimSec = cutSec - chunkStartSec;
            outB64 = trimLeadingPcmB64(chunk.b64, trimSec);
            if (!outB64) continue;
          }

          const pushedDur = playPcm(outB64, isFirstSpliceChunk, promotedRoute?.id || null);
          if (pushedDur > 0) {
            replayedDurSec += pushedDur;
            isFirstSpliceChunk = false;
            pendingSpliceCrossfade = false;
            if (chunk.ts > latestAudioTs) latestAudioTs = chunk.ts;
          }
        }
      }

      primaryTurnAudioSec = Math.max(snapPrimaryTurnSec + replayedDurSec, snapBackupTurnSec);
      lastPrimaryAudioAt = latestAudioTs;

      // 字幕无缝续接：优先用文本重叠锚定的精确尾段，否则按时间戳补推未输出字幕
      if (anchor) {
        if (dstTailToEmit) {
          appendText(ui.dst, dstTailToEmit, true);
          primaryRecentDst = (primaryRecentDst + dstTailToEmit).slice(-RECENT_DST_MAX_CHARS);
          lastPrimarySubAt = now;
        }
      } else {
        let latestSubTs = lastPrimarySubAt;
        for (const sub of bufferedSubs) {
          if (sub.ts > lastPrimarySubAt && (now - sub.ts) < STANDBY_BUFFER_TTL_MS) {
            if (sub.src) appendText(ui.src, sub.src, true);
            if (sub.dst) {
              appendText(ui.dst, sub.dst, true);
              primaryRecentDst = (primaryRecentDst + sub.dst).slice(-RECENT_DST_MAX_CHARS);
            }
            if (sub.ts > latestSubTs) latestSubTs = sub.ts;
          }
        }
        lastPrimarySubAt = latestSubTs;
      }

      currentStatusMode = 'live';
      setStatus('status_live', 'live', false);
      flushPrebufferToSocket();
    } else {
      currentStatusMode = 'paused';
      setStatus('status_paused', 'paused', false);
    }

    // 清空已交接的备线缓存，准备下一次补建冗余
    clearBackupBuffers();

    // 4. 更新摘要、负载高亮与 RTT（绝不展示 URL），并 1.5s 后补充新备线恢复双线冗余
    updateAdvancedSummary();
    renderRouteOutputLoad();
    if (!isPaused) {
      syncVoicePool();
    }
    if (promotedRoute) {
      const stat = routeRttById.get(promotedRoute.id);
      if (stat?.ok) recordRttSample(true, stat.rtt);
      setMsg(
        currentLang === 'zh'
          ? `已无缝切换至备线：${promotedRoute.name}`
          : `Switched seamlessly to ${promotedRoute.name}`
      );
    }
    scheduleBackupRefill(1500, oldPrimaryRoute?.id || null);
    return true;
  }

  // goAway 后台预建新连接 (Make-Before-Break，0ms 盲区无痕切流)
  function startGoAwayMakeBeforeBreak() {
    if (!running || standbyWs) return;
    const sGen = ++standbyGen;

    let nextSock;
    try {
      nextSock = new WebSocket(connUrl);
    } catch (_) {
      return;
    }
    standbyWs = nextSock;
    nextSock.binaryType = 'arraybuffer';

    const { payload: setupPayload, usedHandle } = buildSetup(true);

    standbyTimer = setTimeout(() => {
      if (sGen === standbyGen && standbyWs === nextSock) {
        closeStandbySocket();
      }
    }, 10000);

    nextSock.onopen = () => {
      if (sGen !== standbyGen || standbyWs !== nextSock || !running) return;
      sendWsTracked(nextSock, JSON.stringify(setupPayload));
    };

    const handleStandbyData = (textData) => {
      if (sGen !== standbyGen || standbyWs !== nextSock || !running || !textData) return;
      try {
        const m = JSON.parse(textData);
        if (m.setupComplete) {
          clearTimeout(standbyTimer);
          standbyTimer = null;
          standbyWs = null;

          const oldWs = ws;
          const newGen = ++sessionGen;
          ws = nextSock;
          ready = true;
          everReady = true;
          retry = 0;
          activeConnectUsedHandle = usedHandle;
          primaryLastMsgAt = Date.now();

          bindPrimarySocketHandlers(nextSock, newGen);
          try { oldWs?.close(1000, 'goAway_handoff'); } catch (_) {}

          if (isPaused) {
            currentStatusMode = 'paused';
            setStatus('status_paused', 'paused', false);
          } else {
            currentStatusMode = 'live';
            setStatus('status_live', 'live', false);
            flushPrebufferToSocket();
          }
        } else if (m.error) {
          if (usedHandle) clearSessionResume();
          closeStandbySocket();
        }
      } catch (_) {}
    };

    nextSock.onmessage = (ev) => {
      if (sGen !== standbyGen || standbyWs !== nextSock || !running) return;
      trackRx(ev.data);
      if (typeof ev.data === 'string') {
        handleStandbyData(ev.data);
        return;
      }
      decodeWsMessageText(ev.data).then(handleStandbyData).catch(() => {});
    };

    nextSock.onerror = () => {
      if (sGen === standbyGen && standbyWs === nextSock) {
        closeStandbySocket();
      }
    };

    nextSock.onclose = () => {
      if (sGen === standbyGen && standbyWs === nextSock) {
        if (usedHandle) clearSessionResume();
        closeStandbySocket();
      }
    };
  }

  function rotateRouteForFailover() {
    if (connMode !== 'hf') return;
    const ordered = getOrderedCandidateRoutes();
    if (ordered.length < 2) return;
    const curIdx = activeRoute ? ordered.findIndex((r) => r.id === activeRoute.id) : -1;
    const nextRoute = ordered[(curIdx + 1) % ordered.length];
    if (!nextRoute) return;
    activeRoute = nextRoute;
    connUrl = buildRouteWsEndpoint(nextRoute.id, activeApiKey || ui.key?.value?.trim() || '');
    clearSessionResume();
    updateAdvancedSummary();
  }

  function scheduleReconnect(reason) {
    if (!running) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    retry++;
    if (retry > 8) {
      fail((currentLang === 'zh' ? '多次重连失败' : 'Reconnect failed repeatedly') + (reason ? `: ${reason}` : ''));
      return;
    }

    if (connMode === 'hf') {
      rotateRouteForFailover();
    }

    const delay = Math.min(1000 * 2 ** (retry - 1), 8000);
    reconnectTargetSec = Math.round(delay / 1000);
    if (!isPaused) {
      currentStatusMode = 'reconnecting';
      const txt = currentLang === 'zh'
        ? `断线,${reconnectTargetSec}s 后重连`
        : `Reconnect in ${reconnectTargetSec}s`;
      setStatus(txt, 'connecting', true);
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!running) return;
      reconnectCount++;
      if (ui.reconnects) ui.reconnects.textContent = String(reconnectCount);
      connect();
    }, delay);
  }

  function handleServer(m, gen, sock) {
    if (gen !== sessionGen || sock !== ws) return;
    primaryLastMsgAt = Date.now();

    if (m.error) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
      const errText = typeof m.error === 'string' ? m.error : JSON.stringify(m.error);

      if (activeConnectUsedHandle && !ready) {
        clearSessionResume();
        try { sock.close(1000, 'resume_fallback'); } catch (_) {}
        return;
      }

      if (isFatalAuthError(errText) || (!everReady && retry === 0 && !backupReady)) {
        fail(errText);
      } else {
        if (promoteBackupToPrimary('primary_error')) {
          return;
        }
        setMsg(errText);
        try { sock.close(1011, 'transient_error'); } catch (_) {}
        if (sock.readyState === WebSocket.CLOSED) {
          scheduleReconnect(errText);
        }
      }
      return;
    }

    if (m.setupComplete) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
      ready = true;
      everReady = true;
      retry = 0;
      activeConnectUsedHandle = false;
      setMsg('');

      if (isPaused) {
        currentStatusMode = 'paused';
        setStatus('status_paused', 'paused', false);
      } else {
        currentStatusMode = 'live';
        setStatus('status_live', 'live', false);
        flushPrebufferToSocket();
        syncVoicePool();
      }
      return;
    }

    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate?.newHandle) {
      sessionResumeHandle = m.sessionResumptionUpdate.newHandle;
      sessionResumeSig = getCurrentSessionSig();
    }

    if (m.goAway) {
      startGoAwayMakeBeforeBreak();
      return;
    }

    const sc = m.serverContent;
    if (!sc) return;

    if (isPaused) return;

    const now = Date.now();
    maybeResetTurnEpoch(now);

    if (sc.interrupted) {
      clearTimeout(shortTurnDrainTimer);
      shortTurnDrainTimer = null;
      playWorkletState = 'idle';
      promotedSkipAudioSec = 0;
      promotedSkipTextTail = '';
      pendingSpliceCrossfade = false;
      pendingVoiceLeadingTrim = false;
      voiceLeadingTrimmedSec = 0;
      primaryTurnAudioSec = 0;
      primaryRecentDst = '';
      if (activeRail) {
        clearRailDelayQueue(activeRail);
      }
      if (playNode) {
        try { playNode.port.postMessage({ type: 'flush' }); } catch (_) {}
      }
    }

    for (const p of sc.modelTurn?.parts || []) {
      if (p.inlineData?.data) {
        let b64 = p.inlineData.data;
        const durSec = getPcmBase64DurationSec(b64);

        // 若刚刚顶替上来的原备线略落后于原主路（如原主路说到 "567"，备线说到 "5"），静默裁剪追赶 "67" 直至 "8" 到达
        if (promotedSkipAudioSec > 0) {
          if (durSec <= promotedSkipAudioSec + 0.002) {
            promotedSkipAudioSec = Math.max(0, promotedSkipAudioSec - durSec);
            continue;
          }
          b64 = trimLeadingPcmB64(b64, promotedSkipAudioSec);
          promotedSkipAudioSec = 0;
          if (!b64) continue;
        }

        // 角色切换后裁除新音色首包头部纯数字静音（保留 40ms 软辅音前垫），消除开句空白且不擦伤轻辅音
        if (pendingVoiceLeadingTrim) {
          const trimRes = trimLeadingSilencePcmB64(b64, 0.040);
          voiceLeadingTrimmedSec += trimRes.trimmedSec;
          if (!trimRes.foundSpeech) {
            if (voiceLeadingTrimmedSec < VOICE_LEADING_TRIM_MAX_SEC) {
              continue;
            }
            pendingVoiceLeadingTrim = false;
          } else {
            pendingVoiceLeadingTrim = false;
            b64 = trimRes.b64;
            if (!b64) continue;
          }
        }

        // 0ms 直接在平行主导轨按原音量播放（不做任何渐变/压低，旧音色也继续原音量播完）
        const useCrossfade = pendingSpliceCrossfade;
        pendingSpliceCrossfade = false;
        const pushedDur = playPcm(b64, useCrossfade, activeRoute?.id || null);
        primaryTurnAudioSec += pushedDur;
        lastPrimaryAudioAt = now;
        primaryTurnDone = false;
      }
    }

    if (sc.inputTranscription?.text) {
      lastPrimarySubAt = now;
      appendText(ui.src, sc.inputTranscription.text, true);
    }
    if (sc.outputTranscription?.text) {
      const cleanDst = stripPromotedDuplicateText(sc.outputTranscription.text);
      if (cleanDst) {
        lastPrimarySubAt = now;
        primaryRecentDst = (primaryRecentDst + cleanDst).slice(-RECENT_DST_MAX_CHARS);
        appendText(ui.dst, cleanDst, true);
      }
    }

    if (sc.turnComplete) {
      clearTimeout(shortTurnDrainTimer);
      shortTurnDrainTimer = null;
      primaryTurnDone = true;
      if (!cadenceBuffer.some((it) => !it.silent)) {
        currentWsSentAudio = false;
      }
      promotedSkipAudioSec = 0;
      promotedSkipTextTail = '';
      if (activeRail?.delayActive) {
        activeRail.drainPendingAfterDelay = true;
      } else if (playNode) {
        try { playNode.port.postMessage({ type: 'drain' }); } catch (_) {}
      }
      if (activeRail?.subSegSrc?.text) appendText(ui.src, '\n', false);
      if (activeRail?.subSegDst?.text) appendText(ui.dst, '\n', false);
    }
  }

  // ---------- 字幕台智能跟随滚底 + 字号调节 + 二段确认清屏 ----------
  function applySubFontStep() {
    const step = SUB_FONT_STEPS[subFontIdx] || SUB_FONT_STEPS[1];
    document.documentElement?.style?.setProperty('--sub-font-size', step.size);
    document.documentElement?.style?.setProperty('--sub-line-height', step.line);
    localStorage.setItem('sub_font_idx', String(subFontIdx));
  }
  applySubFontStep();

  if (ui.subFontDecBtn) {
    ui.subFontDecBtn.onclick = () => {
      if (subFontIdx > 0) {
        subFontIdx--;
        applySubFontStep();
      }
    };
  }
  if (ui.subFontIncBtn) {
    ui.subFontIncBtn.onclick = () => {
      if (subFontIdx < SUB_FONT_STEPS.length - 1) {
        subFontIdx++;
        applySubFontStep();
      }
    };
  }

  function checkSubScrollPosition(el) {
    if (!el) return;
    const dist = (el.scrollHeight || 0) - (el.scrollTop || 0) - (el.clientHeight || 0);
    if (dist > 24) {
      subAutoScroll = false;
      if (ui.subScrollLockBtn) ui.subScrollLockBtn.hidden = false;
    } else if (dist <= 8) {
      subAutoScroll = true;
      if (ui.subScrollLockBtn) ui.subScrollLockBtn.hidden = true;
    }
  }

  ui.src?.addEventListener('scroll', () => checkSubScrollPosition(ui.src));
  ui.dst?.addEventListener('scroll', () => checkSubScrollPosition(ui.dst));

  if (ui.subScrollLockBtn) {
    ui.subScrollLockBtn.onclick = () => {
      subAutoScroll = true;
      if (ui.src) ui.src.scrollTop = ui.src.scrollHeight;
      if (ui.dst) ui.dst.scrollTop = ui.dst.scrollHeight;
      ui.subScrollLockBtn.hidden = true;
    };
  }

  function createSubtitleSegment(segmentsArr) {
    const seg = { text: '' };
    segmentsArr.push(seg);
    return seg;
  }

  function resetSubtitleSegments() {
    srcSegments = [];
    dstSegments = [];
    if (activeRail && !activeRail.disposed) {
      activeRail.subSegSrc = createSubtitleSegment(srcSegments);
      activeRail.subSegDst = createSubtitleSegment(dstSegments);
    }
    if (ui.src) ui.src.textContent = '';
    if (ui.dst) ui.dst.textContent = '';
  }

  function renderSubtitleChannel(el, segmentsArr) {
    if (!el) return;
    const formatSegs = () => segmentsArr
      .map((s) => s.text)
      .filter((t) => t.length > 0)
      .join('\n');
    let joined = formatSegs();
    while (joined.length > 6000 && segmentsArr.length > 1) {
      segmentsArr.shift();
      joined = formatSegs();
    }
    if (joined.length > 6000) {
      joined = joined.slice(-4000);
      if (segmentsArr.length === 1) segmentsArr[0].text = joined;
    }
    el.textContent = joined;
    if (subAutoScroll) {
      el.scrollTop = el.scrollHeight;
    }
  }

  function appendTextToSegment(el, segmentsArr, seg, txt, autoBreakPunct = false) {
    if (!el || !txt) return;
    let targetSeg = seg;
    if (!targetSeg) {
      if (segmentsArr.length === 0) {
        segmentsArr.push({ text: '' });
      }
      targetSeg = segmentsArr[segmentsArr.length - 1];
    } else if (!segmentsArr.includes(targetSeg)) {
      segmentsArr.push(targetSeg);
    }

    let out = txt;
    if (autoBreakPunct && /[.!?。！？]\s*$/.test(txt)) {
      const lastNl = targetSeg.text.lastIndexOf('\n');
      if (targetSeg.text.length - lastNl > 36) {
        out = txt + '\n';
      }
    }
    targetSeg.text += out;
    renderSubtitleChannel(el, segmentsArr);
  }

  function appendText(el, txt, autoBreakPunct = false, segOverride = null) {
    if (!el || !txt) return;
    if (el === ui.src) {
      const seg = segOverride || activeRail?.subSegSrc || null;
      appendTextToSegment(ui.src, srcSegments, seg, txt, autoBreakPunct);
    } else if (el === ui.dst) {
      const seg = segOverride || activeRail?.subSegDst || null;
      appendTextToSegment(ui.dst, dstSegments, seg, txt, autoBreakPunct);
    }
  }

  function resetClearSubsConfirm() {
    clearSubsArmed = false;
    clearTimeout(clearSubsTimer);
    clearSubsTimer = null;
    if (ui.clearSubsBtn) {
      setDynamic(ui.clearSubsBtn, 'subs_clear', false);
    }
  }

  if (ui.clearSubsBtn) {
    ui.clearSubsBtn.onclick = () => {
      if (!clearSubsArmed) {
        clearSubsArmed = true;
        setDynamic(ui.clearSubsBtn, currentLang === 'zh' ? '确认清屏?' : 'Confirm?', true);
        clearTimeout(clearSubsTimer);
        clearSubsTimer = setTimeout(resetClearSubsConfirm, 2500);
        return;
      }
      resetClearSubsConfirm();
      resetSubtitleSegments();
      subAutoScroll = true;
      if (ui.subScrollLockBtn) ui.subScrollLockBtn.hidden = true;
    };
  }

  // ---------- 流程控制 (开始 / 暂停 / 停止 + 二段确认防误触) ----------
  function fail(text) {
    setMsg(text);
    stop(true);
    currentStatusMode = 'error';
    setStatus('status_error', 'error', false);
  }

  function lockInputs(locked) {
    if (ui.key) ui.key.disabled = locked;
    if (ui.code) ui.code.disabled = locked;
  }

  function resetStopConfirm() {
    stopConfirmArmed = false;
    clearTimeout(stopConfirmTimer);
    stopConfirmTimer = null;
    if (ui.stop) {
      ui.stop.classList.remove('confirming');
      setDynamic(ui.stop, 'btn_stop', false);
    }
  }

  async function requestWakeLockSafe() {
    if (!running || document.visibilityState !== 'visible') return;
    try {
      if (navigator.wakeLock?.request) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) {}
  }

  async function start() {
    if (starting || running) return;
    starting = true;
    if (ui.start) ui.start.disabled = true;
    setMsg('');

    try {
      if (!netReady) {
        currentStatusMode = 'connecting';
        setStatus('status_connecting', 'connecting', false);
        const ok = await checkNetwork();
        if (!ok) {
          currentStatusMode = 'error';
          setStatus('status_error', 'error', false);
          setMsg(currentLang === 'zh' ? '网络节点不可达，请检查线路配置或网络状态' : 'Node unreachable. Check proxy route or network.');
          if (ui.advancedDrawer) ui.advancedDrawer.open = true;
          return;
        }
      }

      let key = ui.key?.value?.trim() || '';
      const accessCode = ui.code?.value?.trim() || '';

      if (key) {
        localStorage.setItem('directKey', key);
        if (connMode === 'hf' && routeUrlsById.size === 0) {
          if (cfg.requiresCode && !accessCode) {
            if (ui.advancedDrawer) ui.advancedDrawer.open = true;
            ui.code?.focus();
            setMsg(currentLang === 'zh' ? '请输入访问密码以获取后台反代线路' : 'Enter passcode to load managed proxy routes');
            return;
          }
          currentStatusMode = 'connecting';
          setStatus('status_connecting', 'connecting', false);
          const routeRes = await fetchRoutesOnly(accessCode);
          if (!routeRes.ok) {
            currentStatusMode = 'error';
            setStatus('status_error', 'error', false);
            if (ui.advancedDrawer) ui.advancedDrawer.open = true;
            setMsg(routeRes.error || (currentLang === 'zh' ? '访问密码错误，无法拉取反代线路' : 'Invalid passcode for proxy routes'));
            return;
          }
          if (accessCode) sessionStorage.setItem('accessCode', accessCode);
        }
      } else {
        if (cfg.requiresCode && !accessCode) {
          if (ui.advancedDrawer) ui.advancedDrawer.open = true;
          ui.code?.focus();
          setMsg(currentLang === 'zh' ? '请输入访问密码' : 'Please enter access passcode');
          return;
        }
        currentStatusMode = 'connecting';
        setStatus('status_connecting', 'connecting', false);
        try {
          const r = await fetch('/api/key', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: accessCode }),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) {
            currentStatusMode = 'error';
            setStatus('status_error', 'error', false);
            if (ui.advancedDrawer) ui.advancedDrawer.open = true;
            if (r.status === 403 && j.openKeyBlocked) {
              setMsg(
                j.error ||
                (currentLang === 'zh'
                  ? '安全策略已拦截免密拉取服务端密钥：请先在管理后台设置访问码，或在本页输入自定义 API Key'
                  : 'Server blocked anonymous key fetch: set an access code in Admin, or enter your own API Key.')
              );
              ui.key?.focus();
            } else {
              setMsg(j.error || (currentLang === 'zh' ? '访问密码错误或服务端未配置 Key' : 'Invalid passcode or server key not configured'));
            }
            return;
          }
          key = j.key || '';
          if (Array.isArray(j.proxyRoutes)) {
            ingestDecryptedRoutes(j.proxyRoutes);
          }
          if (accessCode) sessionStorage.setItem('accessCode', accessCode);
        } catch (_) {
          if (connMode !== 'hf') {
            currentStatusMode = 'error';
            setStatus('status_error', 'error', false);
            if (ui.advancedDrawer) ui.advancedDrawer.open = true;
            setMsg(currentLang === 'zh' ? '获取服务端配置失败，请检查网络或填写 API Key' : 'Failed to fetch server config. Enter API Key below.');
            return;
          }
        }
      }

      activeApiKey = key;
      let initialBackup = null;

      if (connMode === 'hf') {
        if (routeUrlsById.size === 0) {
          if (ui.advancedDrawer) ui.advancedDrawer.open = true;
          currentStatusMode = 'error';
          setStatus('status_error', 'error', false);
          setMsg(currentLang === 'zh' ? '后台尚未配置可用的反向代理线路，请先在管理后台添加' : 'No enabled proxy routes configured in Admin');
          return;
        }
        if (routeRttById.size === 0) {
          await probeAllRoutes();
        }
        const choice = choosePrimaryAndBackupRoutes();
        if (!choice.primary) {
          currentStatusMode = 'error';
          setStatus('status_error', 'error', false);
          setMsg(currentLang === 'zh' ? '未找到可用反代线路' : 'No usable proxy route found');
          return;
        }
        activeRoute = choice.primary;
        initialBackup = choice.backup;
        connUrl = buildRouteWsEndpoint(activeRoute.id, activeApiKey);
        const stat = routeRttById.get(activeRoute.id);
        if (stat?.ok) recordRttSample(true, stat.rtt);
        updateAdvancedSummary();
      } else {
        activeRoute = null;
        if (!activeApiKey) {
          if (ui.advancedDrawer) ui.advancedDrawer.open = true;
          ui.key?.focus();
          currentStatusMode = 'error';
          setStatus('status_error', 'error', false);
          setMsg(currentLang === 'zh' ? '直连模式需要提供 API Key' : 'API Key is required for Direct mode');
          return;
        }
        connUrl = `${DIRECT_URL}?key=${encodeURIComponent(activeApiKey)}`;
      }

      currentStatusMode = 'connecting';
      setStatus('status_connecting', 'connecting', false);

      try {
        await startAudio();
      } catch (e) {
        stopAudio();
        currentStatusMode = 'error';
        setStatus('status_error', 'error', false);
        setMsg(
          e?.name === 'NotAllowedError'
            ? (currentLang === 'zh' ? '麦克风权限被拒绝' : 'Microphone permission denied')
            : (e?.message || 'Audio init failed')
        );
        return;
      }

      // 新会话清零本场次流量与前端输出负载统计
      running = true;
      isPaused = false;
      retry = 0;
      everReady = false;
      reconnectCount = 0;
      txBytes = 0;
      rxBytes = 0;
      routeOutputSecById.clear();
      renderTrafficStats(true);
      renderRouteOutputLoad();

      resetTurnEpoch();
      promotedSkipAudioSec = 0;
      promotedSkipTextTail = '';
      pendingSpliceCrossfade = false;
      lastPrimaryAudioAt = 0;
      lastPrimarySubAt = 0;
      primaryLastMsgAt = Date.now();
      currentWsSentAudio = false;
      clearSessionResume();

      if (ui.reconnects) ui.reconnects.textContent = '0';
      if (ui.pause) {
        ui.pause.disabled = false;
        ui.pause.className = 'pause-btn';
        setDynamic(ui.pause, 'btn_pause', false);
      }
      if (ui.stop) {
        ui.stop.disabled = false;
        resetStopConfirm();
      }
      if (ui.subs) ui.subs.hidden = !ui.transcripts?.checked;
      resetSubtitleSegments();
      subAutoScroll = true;
      if (ui.subScrollLockBtn) ui.subScrollLockBtn.hidden = true;

      lockInputs(true);
      startSessionClock();
      startPrimaryWatchdog();
      listDevices();
      requestWakeLockSafe();
      connect();
      if (connMode === 'hf' && parallelBackupEnabled && initialBackup) {
        connectBackup(initialBackup);
      }
    } finally {
      starting = false;
      if (!running && ui.start) {
        ui.start.disabled = false;
      }
    }
  }

  function togglePause() {
    if (!running) return;
    isPaused = !isPaused;
    if (isPaused) {
      closeVoicePool();
      disposeAllFadingRails();
      clearUplinkBuffers();
      clearBackupBuffers();
      clearTimeout(shortTurnDrainTimer);
      shortTurnDrainTimer = null;
      playWorkletState = 'idle';
      promotedSkipAudioSec = 0;
      promotedSkipTextTail = '';
      pendingSpliceCrossfade = false;
      pendingVoiceLeadingTrim = false;
      voiceLeadingTrimmedSec = 0;
      if (ui.pause) {
        ui.pause.className = 'pause-btn paused';
        setDynamic(ui.pause, 'btn_resume', false);
      }
      currentStatusMode = 'paused';
      setStatus('status_paused', 'paused', false);
      if (activeRail) {
        clearRailDelayQueue(activeRail);
      }
      if (playNode) {
        try {
          playNode.port.postMessage({ type: 'flush' });
          playNode.port.postMessage({ type: 'pause', paused: true });
        } catch (_) {}
      }
    } else {
      if (ui.pause) {
        ui.pause.className = 'pause-btn';
        setDynamic(ui.pause, 'btn_pause', false);
      }
      if (playNode) {
        try { playNode.port.postMessage({ type: 'pause', paused: false }); } catch (_) {}
      }
      if (ready && ws && ws.readyState === WebSocket.OPEN) {
        currentStatusMode = 'live';
        setStatus('status_live', 'live', false);
        syncVoicePool();
      } else {
        currentStatusMode = 'connecting';
        setStatus('status_connecting', 'connecting', false);
        if (!ws || ws.readyState === WebSocket.CLOSED) {
          connect();
        }
      }
    }
  }

  function stop(preserveErrorStatus = false) {
    running = false;
    isPaused = false;
    ready = false;
    activeApiKey = '';
    activeSessionVoice = '';
    clearTimeout(retryTimer);
    retryTimer = null;
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
    stopPrimaryWatchdog();
    closeStandbySocket();
    closeBackupSocket(true);
    closeVoicePool();
    disposeAllFadingRails();
    lastUplinkSpeechAt = 0;
    currentWsSentAudio = false;
    clearSessionResume();
    resetTurnEpoch();
    promotedSkipAudioSec = 0;
    promotedSkipTextTail = '';
    pendingSpliceCrossfade = false;
    pendingVoiceLeadingTrim = false;
    voiceLeadingTrimmedSec = 0;
    resetStopConfirm();
    stopSessionClock();

    const s = ws;
    ws = null;
    sessionGen++;
    try { s?.close(1000, 'bye'); } catch (_) {}

    stopAudio();
    wakeLock?.release().catch(() => {});
    wakeLock = null;

    if (ui.start) ui.start.disabled = false;
    if (ui.pause) {
      ui.pause.disabled = true;
      ui.pause.className = 'pause-btn';
      setDynamic(ui.pause, 'btn_pause', false);
    }
    if (ui.stop) ui.stop.disabled = true;
    lockInputs(false);

    if (!preserveErrorStatus && !ui.status?.classList.contains('error')) {
      currentStatusMode = 'idle';
      setStatus('status_idle', 'idle', false);
    }
  }

  function handleStopClick() {
    if (!running) return;
    if (!stopConfirmArmed) {
      stopConfirmArmed = true;
      if (ui.stop) {
        ui.stop.classList.add('confirming');
        setDynamic(ui.stop, 'btn_stop_confirm', false);
      }
      clearTimeout(stopConfirmTimer);
      stopConfirmTimer = setTimeout(resetStopConfirm, 2500);
      return;
    }
    stop(false);
  }

  if (ui.start) ui.start.onclick = start;
  if (ui.pause) ui.pause.onclick = togglePause;
  if (ui.stop) ui.stop.onclick = handleStopClick;

  if (ui.vol) {
    ui.vol.oninput = () => {
      const v = Number(ui.vol.value);
      if (gain && !isPassthrough) gain.gain.value = v;
      if (passthroughGain && isPassthrough) passthroughGain.gain.value = Math.max(0.2, v);
      if (ui.volNum) ui.volNum.textContent = Math.round(v * 100) + '%';
    };
  }

  if (ui.transcripts) {
    ui.transcripts.onchange = () => {
      if (ui.subs) ui.subs.hidden = !ui.transcripts.checked;
      if (running && ui.transcripts.checked) {
        reconfigureSessionIfRunning();
      }
    };
  }

  if (ui.echoTargetLang) {
    ui.echoTargetLang.checked = localStorage.getItem('echo_target_lang') === '1';
    ui.echoTargetLang.onchange = () => {
      localStorage.setItem('echo_target_lang', ui.echoTargetLang.checked ? '1' : '0');
      clearSessionResume();
      reconfigureSessionIfRunning();
    };
  }

  if (ui.micProc) {
    ui.micProc.addEventListener('change', () => {
      if (ui.micProc.checked) {
        const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
        if (isMobile) {
          setMsg(
            currentLang === 'zh'
              ? '提示：手机端开启浏览器软降噪可能切至听筒通话模式，佩戴耳机建议保持关闭'
              : 'Tip: Browser noise suppression on mobile may route audio to earpiece.'
          );
        }
      }
      if (running && audioSourceMode === 'mic') {
        hotSwapInputSource('mic');
      }
    });
  }

  if (ui.gateThreshold) ui.gateThreshold.oninput = updateGateUI;
  if (ui.gateEnable) ui.gateEnable.onchange = updateGateUI;

  // ---------- 移动端切后台 / 恢复前台 / 网络恢复生命周期 ----------
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (!passthroughLocked && isPassthrough) {
        deactivatePassthrough();
      }
      return;
    }
    if (running) {
      requestWakeLockSafe();
      if (capCtx && capCtx.state === 'suspended') capCtx.resume().catch(() => {});
      if (playCtx && playCtx.state === 'suspended') playCtx.resume().catch(() => {});
    }
  });

  window.addEventListener('online', () => {
    checkNetwork();
    if (running && !ready && retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
      retry = Math.max(0, retry - 1);
      connect();
    }
  });

  window.addEventListener('focus', () => {
    if (!running) checkNetwork();
  });

  if (navigator.mediaDevices?.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', listDevices);
  }

  // ---------- 恢复本地偏好并初始化 ----------
  const savedThresh = localStorage.getItem('gateThresh');
  if (savedThresh && ui.gateThreshold) ui.gateThreshold.value = savedThresh;
  const savedEnabled = localStorage.getItem('gateEnabled');
  if (savedEnabled !== null && ui.gateEnable) ui.gateEnable.checked = savedEnabled === '1';
  updateGateUI();

  if (ui.key) {
    ui.key.value = localStorage.getItem('directKey') || '';
    ui.key.oninput = () => localStorage.setItem('directKey', ui.key.value.trim());
  }

  setLanguage(currentLang);
  updateAdvancedSummary();
  renderJitterBadge('idle', 0);
  resetMeterDisplay();
  renderTrafficStats(true);
  renderRouteOutputLoad();
  loadConfig();
  listDevices();
  startRttMonitor();
})();
