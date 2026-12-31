import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

const DEFAULT_ROUTES = [
  { id: 'sg_main', name: '新加坡主线', url: 'https://sg-proxy.example.com' },
  { id: 'jp_backup', name: '东京备线', url: 'https://jp-proxy.example.com' },
];

/**
 * Deterministic Virtual Clock + WebAudio (DSP + Worklets) + WebSocket + Multi-Route DOM Sandbox
 * Runs public/app.js verbatim to verify multi-route URL hiding, RTT selection, parallel failover,
 * protocol, DSP, and booth UI/UX contracts.
 */
export function createAppSandbox(options = {}) {
  let nowMs = 10000;
  let nextTimerId = 1;
  const timers = new Map();

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };

  const advanceTime = async (ms) => {
    await flushMicrotasks();
    const target = nowMs + ms;
    while (true) {
      let next = null;
      for (const [id, t] of timers.entries()) {
        if (t.at <= target && (!next || t.at < next.t.at)) {
          next = { id, t };
        }
      }
      if (!next) break;
      nowMs = next.t.at;
      if (next.t.interval != null) {
        next.t.at += next.t.interval;
      } else {
        timers.delete(next.id);
      }
      try {
        next.t.fn();
      } catch (err) {
        sandboxMetrics.uncaughtErrors.push(err);
      }
      await flushMicrotasks();
    }
    nowMs = target;
    for (const ctx of sandboxMetrics.audioContexts) {
      ctx._syncClock(nowMs);
    }
    await flushMicrotasks();
  };

  const sandboxMetrics = {
    wsInstances: [],
    audioContexts: [],
    mediaStreams: [],
    biquadFilters: [],
    compressors: [],
    waveShapers: [],
    gainNodes: [],
    workletNodes: [],
    capWorkletMessages: [],
    playWorkletMessages: [],
    wakeLockRequests: 0,
    wakeLockReleases: 0,
    uncaughtErrors: [],
    fetchCalls: [],
    setDynamicCalls: [],
  };

  function makeEl(id, tag = 'DIV', extra = {}) {
    const listeners = new Map();
    const classSet = new Set((extra.className || '').split(/\s+/).filter(Boolean));
    let innerHtmlVal = '';
    let textVal = extra.textContent ?? '';
    const el = {
      id,
      tagName: tag,
      type: extra.type || '',
      value: extra.value ?? '',
      checked: extra.checked ?? false,
      disabled: extra.disabled ?? false,
      hidden: extra.hidden ?? false,
      open: extra.open ?? false,
      children: [],
      get textContent() {
        if (this.children.length > 0) {
          return this.children.map((c) => c.textContent).join(' · ');
        }
        return textVal;
      },
      set textContent(v) {
        textVal = String(v ?? '');
        this.children = [];
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      get innerHTML() { return innerHtmlVal; },
      set innerHTML(v) {
        innerHtmlVal = String(v ?? '');
        if (tag === 'SELECT' && innerHtmlVal === '') {
          this.options = [];
        }
      },
      style: {
        setProperty(k, v) { this[k] = v; },
      },
      options: extra.options || [],
      parentElement: null,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 100,
      _attrs: { ...(extra.attrs || {}) },
      _children: extra.children || [],
      classList: {
        add: (...cls) => cls.forEach((c) => classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classSet.has(c)) classSet.delete(c);
            else classSet.add(c);
          } else if (force) classSet.add(c);
          else classSet.delete(c);
        },
        contains: (c) => classSet.has(c),
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(v) {
        classSet.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      getAttribute(k) { return this._attrs[k] ?? null; },
      setAttribute(k, v) { this._attrs[k] = String(v); },
      removeAttribute(k) { delete this._attrs[k]; },
      querySelectorAll(sel) {
        if (sel === '.pill-btn') return this._children;
        return [];
      },
      add(opt) { this.options.push(opt); },
      focus() { sandbox.document.activeElement = this; },
      blur() { if (sandbox.document.activeElement === this) sandbox.document.activeElement = sandbox.document.body; },
      setPointerCapture() {},
      releasePointerCapture() {},
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent(evName, evObj = {}) {
        const ev = { preventDefault() {}, stopPropagation() {}, ...evObj };
        for (const fn of listeners.get(evName) || []) fn(ev);
      },
    };
    return el;
  }

  function makePill(attrs, active = false) {
    return makeEl('', 'BUTTON', {
      attrs: { role: 'radio', 'aria-checked': active ? 'true' : 'false', ...attrs },
      className: active ? 'pill-btn active' : 'pill-btn',
    });
  }

  const meterParent = makeEl('meterParent', 'DIV', { className: 'meter gated' });
  const meterBar = makeEl('meterBar', 'DIV');
  meterBar.parentElement = meterParent;

  const connPills = [
    makePill({ 'data-mode': 'hf' }, true),
    makePill({ 'data-mode': 'direct' }, false),
  ];
  const audioSrcPills = [
    makePill({ 'data-src': 'mic' }, true),
    makePill({ 'data-src': 'system' }, false),
  ];

  const elements = {
    langToggleBtn: makeEl('langToggleBtn', 'BUTTON'),
    status: makeEl('status', 'SPAN', { className: 'status idle' }),
    msg: makeEl('msg', 'P'),
    sessionTimer: makeEl('sessionTimer', 'SPAN', { hidden: true }),

    healthMonitorBar: makeEl('healthMonitorBar', 'SECTION'),
    hmHealthBadge: makeEl('hmHealthBadge', 'SPAN', { className: 'hm-badge good' }),
    hmLiveRtt: makeEl('hmLiveRtt', 'STRONG', { className: 'hm-val', textContent: '-- ms' }),
    hmAvgRtt: makeEl('hmAvgRtt', 'SPAN', { className: 'hm-val', textContent: '--' }),
    hmMinRtt: makeEl('hmMinRtt', 'SPAN', { className: 'hm-val', textContent: '--' }),
    hmMaxRtt: makeEl('hmMaxRtt', 'SPAN', { className: 'hm-val', textContent: '--' }),
    hmRouteLoad: makeEl('hmRouteLoad', 'SPAN', { className: 'hm-load-list', textContent: '--' }),
    hmTraffic: makeEl('hmTraffic', 'SPAN', { className: 'hm-val', textContent: '↑0 KB · ↓0 KB' }),

    targetLang: makeEl('targetLang', 'SELECT', { value: 'en' }),
    voiceSelect: makeEl('voiceSelect', 'SELECT', {
      value: 'Kore',
      options: [
        'auto', 'Kore', 'Aoede', 'Zephyr', 'Leda', 'Charon', 'Puck', 'Fenrir', 'Orus',
        'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina',
        'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar',
        'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia',
        'Sadaltager', 'Sulafat',
      ].map((v) => ({ value: v, textContent: v })),
    }),
    multiVoiceEnable: makeEl('multiVoiceEnable', 'INPUT', { type: 'checkbox', checked: false }),
    multiVoiceRack: makeEl('multiVoiceRack', 'DIV', { hidden: true }),
    multiVoiceGrid: makeEl('multiVoiceGrid', 'DIV'),
    voiceSwitchDelay: makeEl('voiceSwitchDelay', 'INPUT', { type: 'range', value: '0' }),
    voiceSwitchDelayVal: makeEl('voiceSwitchDelayVal', 'SPAN', { textContent: '0.0s' }),
    multiVoiceConfigBtn: makeEl('multiVoiceConfigBtn', 'BUTTON'),
    multiVoiceModal: Object.assign(makeEl('multiVoiceModal', 'DIALOG', { open: false }), {
      showModal() { this.open = true; },
      close() {
        this.open = false;
        this.dispatchEvent('close');
      },
    }),
    mvModalTitle: makeEl('mvModalTitle', 'SPAN'),
    mvModalCloseBtn: makeEl('mvModalCloseBtn', 'BUTTON'),
    mvSlotList: makeEl('mvSlotList', 'DIV'),
    mvModalHint: makeEl('mvModalHint', 'P'),
    mvAddSlotBtn: makeEl('mvAddSlotBtn', 'BUTTON'),
    mvResetSlotsBtn: makeEl('mvResetSlotsBtn', 'BUTTON'),
    mvDoneBtn: makeEl('mvDoneBtn', 'BUTTON'),

    audioSourceGroup: makeEl('audioSourceGroup', 'DIV', { children: audioSrcPills }),
    volume: makeEl('volume', 'INPUT', { type: 'range', value: '1' }),
    volNum: makeEl('volNum', 'SPAN'),
    micProc: makeEl('micProc', 'INPUT', { type: 'checkbox', checked: false }),
    transcripts: makeEl('transcripts', 'INPUT', { type: 'checkbox', checked: true }),
    echoTargetLang: makeEl('echoTargetLang', 'INPUT', { type: 'checkbox', checked: false }),

    advancedDrawer: makeEl('advancedDrawer', 'DETAILS', { open: false }),
    advancedSummaryText: makeEl('advancedSummaryText', 'SPAN'),
    jitterStateBadge: makeEl('jitterStateBadge', 'SPAN', { className: 'jitter-badge ready' }),
    connModeGroup: makeEl('connModeGroup', 'DIV', { children: connPills }),
    hfRouteRow: makeEl('hfRouteRow', 'DIV'),
    proxyRouteSelect: makeEl('proxyRouteSelect', 'SELECT', {
      value: 'auto',
      options: [{ value: 'auto', textContent: '自动 (最低延迟)' }],
    }),
    parallelBackupEnable: makeEl('parallelBackupEnable', 'INPUT', {
      type: 'checkbox',
      checked: Boolean(options.parallelBackup),
    }),
    jitterBufferSelect: makeEl('jitterBufferSelect', 'SELECT', {
      value: String(options.initialJitterSec ?? '0.45'),
      options: [
        { value: '0.08', textContent: '0.08s' },
        { value: '0.45', textContent: '0.45s' },
        { value: '0.85', textContent: '0.85s' },
        { value: '1.0', textContent: '1.00s' },
        { value: '1.5', textContent: '1.50s' },
        { value: '2.4', textContent: '2.40s' },
      ],
    }),
    inDevRow: makeEl('inDevRow', 'DIV'),
    outDevRow: makeEl('outDevRow', 'DIV'),
    inputDevice: makeEl('inputDevice', 'SELECT', { value: '' }),
    outputDevice: makeEl('outputDevice', 'SELECT', { value: '' }),
    code: makeEl('code', 'INPUT', { type: 'password', value: options.initialCode ?? '' }),
    codeRow: makeEl('codeRow', 'DIV', { hidden: true }),
    key: makeEl('key', 'INPUT', { type: 'password', value: options.initialKey ?? '' }),
    keyRow: makeEl('keyRow', 'DIV'),

    startBtn: makeEl('startBtn', 'BUTTON'),
    pauseBtn: makeEl('pauseBtn', 'BUTTON', { disabled: true }),
    stopBtn: makeEl('stopBtn', 'BUTTON', { disabled: true, className: 'stop-btn' }),

    passthroughBtn: makeEl('passthroughBtn', 'BUTTON', { className: 'passthrough-btn idle' }),
    ptFill: makeEl('ptFill', 'SPAN'),
    ptLabel: makeEl('ptLabel', 'SPAN'),
    hotkeyBtn: makeEl('hotkeyBtn', 'BUTTON'),
    hotkeyPrefix: makeEl('hotkeyPrefix', 'SPAN'),
    hotkeyKeycap: makeEl('hotkeyKeycap', 'KBD'),

    gateEnable: makeEl('gateEnable', 'INPUT', { type: 'checkbox', checked: true }),
    proximityEqEnable: makeEl('proximityEqEnable', 'INPUT', { type: 'checkbox', checked: true }),
    clipLed: makeEl('clipLed', 'BUTTON', { className: 'clip-led' }),
    gateState: makeEl('gateState', 'SPAN', { className: 'gate-badge closed' }),
    gateThreshold: makeEl('gateThreshold', 'INPUT', { type: 'range', value: '0.03' }),
    gateVal: makeEl('gateVal', 'SPAN'),
    meterBar,
    peakHoldTick: makeEl('peakHoldTick', 'DIV', { className: 'peak-tick' }),
    gateMarker: makeEl('gateMarker', 'DIV'),

    backlog: makeEl('backlog', 'SPAN', { textContent: '0.0' }),
    catchupRate: makeEl('catchupRate', 'SELECT', {
      value: '1.35',
      options: ['1.0', '1.15', '1.25', '1.35'].map((v) => ({ value: v, textContent: `${Number(v).toFixed(2)}x` })),
    }),
    liveRateChip: makeEl('liveRateChip', 'SPAN', { textContent: '1.00x', className: 'live-rate-chip' }),
    jumpLatestBtn: makeEl('jumpLatestBtn', 'BUTTON'),
    reconnects: makeEl('reconnects', 'SPAN', { textContent: '0' }),

    subs: makeEl('subs', 'SECTION'),
    srcText: makeEl('srcText', 'DIV'),
    dstText: makeEl('dstText', 'DIV'),
    clearSubsBtn: makeEl('clearSubsBtn', 'BUTTON'),
    subScrollLockBtn: makeEl('subScrollLockBtn', 'BUTTON', { hidden: true }),
    subFontDecBtn: makeEl('subFontDecBtn', 'BUTTON'),
    subFontIncBtn: makeEl('subFontIncBtn', 'BUTTON'),
  };

  let ctxSeq = 1;
  let lastCapWorkletNode = null;
  let lastPlayWorkletNode = null;

  class FakeAudioParam {
    constructor(val = 0) {
      this.value = val;
      this.events = [];
    }
    cancelScheduledValues(t) {
      this.events.push({ type: 'cancel', at: t });
    }
    setValueAtTime(v, t) {
      this.value = v;
      this.events.push({ type: 'set', value: v, at: t });
    }
    setTargetAtTime(v, t, tc) {
      this.value = v;
      this.events.push({ type: 'target', value: v, at: t, timeConstant: tc });
    }
    linearRampToValueAtTime(v, t) {
      this.value = v;
      this.events.push({ type: 'linearRamp', value: v, at: t });
    }
    exponentialRampToValueAtTime(v, t) {
      this.value = v;
      this.events.push({ type: 'expRamp', value: v, at: t });
    }
  }

  class FakeAudioContext {
    constructor(opts = {}) {
      if (options.reject24kPlayCtx && opts.sampleRate === 24000) {
        throw new Error('NotSupportedError: 24000Hz unsupported');
      }
      this.id = ctxSeq++;
      this.sampleRate = opts.sampleRate || 48000;
      this.state = 'running';
      this.onstatechange = null;
      this._baseWallMs = nowMs;
      this._audioTimeSec = 0;
      this.destination = { kind: 'destination' };
      this.audioWorklet = {
        loadedModules: [],
        addModule: async (m) => { this.audioWorklet.loadedModules.push(m); },
      };
      sandboxMetrics.audioContexts.push(this);
    }
    get currentTime() {
      this._syncClock(nowMs);
      return this._audioTimeSec;
    }
    _syncClock(wallMs) {
      if (this.state === 'running') {
        const dt = (wallMs - this._baseWallMs) / 1000;
        if (dt > 0) this._audioTimeSec += dt;
      }
      this._baseWallMs = wallMs;
    }
    async resume() {
      this._syncClock(nowMs);
      this.state = 'running';
      if (this.onstatechange) this.onstatechange();
    }
    async suspend() {
      this._syncClock(nowMs);
      this.state = 'suspended';
      if (this.onstatechange) this.onstatechange();
    }
    async close() {
      this._syncClock(nowMs);
      this.state = 'closed';
    }
    createGain() {
      const g = {
        ctxId: this.id,
        gain: new FakeAudioParam(1),
        connected: true,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
      };
      sandboxMetrics.gainNodes.push(g);
      return g;
    }
    createBiquadFilter() {
      const f = {
        ctxId: this.id,
        railId: null,
        type: 'lowpass',
        frequency: new FakeAudioParam(350),
        Q: new FakeAudioParam(1),
        gain: new FakeAudioParam(0),
        connected: true,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
      };
      sandboxMetrics.biquadFilters.push(f);
      return f;
    }
    createDynamicsCompressor() {
      const c = {
        ctxId: this.id,
        threshold: new FakeAudioParam(-24),
        knee: new FakeAudioParam(30),
        ratio: new FakeAudioParam(12),
        attack: new FakeAudioParam(0.003),
        release: new FakeAudioParam(0.25),
        connect() {},
        disconnect() {},
      };
      sandboxMetrics.compressors.push(c);
      return c;
    }
    createWaveShaper() {
      const w = { ctxId: this.id, curve: null, oversample: 'none', connect() {}, disconnect() {} };
      sandboxMetrics.waveShapers.push(w);
      return w;
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createOscillator() {
      return { type: 'sine', frequency: new FakeAudioParam(440), connect() {}, start() {}, stop() {} };
    }
    setSinkId() { return Promise.resolve(); }
  }

  class FakeAudioWorkletNode {
    constructor(ctx, name) {
      this.ctx = ctx;
      this.name = name;
      this.railId = null;
      this.messages = [];
      this.disconnected = false;
      this.port = {
        onmessage: null,
        postMessage: (d) => {
          this.messages.push(d);
          if (name === 'capture-processor') sandboxMetrics.capWorkletMessages.push(d);
          if (name === 'playback-processor') sandboxMetrics.playWorkletMessages.push(d);
        },
      };
      sandboxMetrics.workletNodes.push(this);
      if (name === 'capture-processor') lastCapWorkletNode = this;
      if (name === 'playback-processor') lastPlayWorkletNode = this;
    }
    connect() { this.disconnected = false; }
    disconnect() { this.disconnected = true; }
  }

  const wsConfig = {
    uplinkBytesPerSec: Infinity,
    throwOnConstruct: false,
  };

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      if (wsConfig.throwOnConstruct) throw new SyntaxError(`Invalid URL: ${url}`);
      this.id = sandboxMetrics.wsInstances.length + 1;
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.binaryType = 'blob';
      this._bufferedAmount = 0;
      this.sentMessages = [];
      this.closedWith = null;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this._lastDrainMs = nowMs;
      sandboxMetrics.wsInstances.push(this);
    }
    get bufferedAmount() {
      this._drainBuffer();
      return this._bufferedAmount;
    }
    _drainBuffer() {
      if (wsConfig.uplinkBytesPerSec === Infinity) {
        this._bufferedAmount = 0;
        this._lastDrainMs = nowMs;
        return;
      }
      const elapsedSec = Math.max(0, (nowMs - this._lastDrainMs) / 1000);
      const drained = Math.floor(elapsedSec * wsConfig.uplinkBytesPerSec);
      this._bufferedAmount = Math.max(0, this._bufferedAmount - drained);
      this._lastDrainMs = nowMs;
    }
    send(data) {
      this._drainBuffer();
      const byteLen = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : (data?.byteLength || 0);
      this.sentMessages.push({ atMs: nowMs, byteLen, data });
      if (wsConfig.uplinkBytesPerSec !== Infinity) {
        this._bufferedAmount += byteLen;
      }
    }
    close(code = 1000, reason = '') {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSING;
      this.closedWith = { code, reason, atMs: nowMs };
      const id = nextTimerId++;
      timers.set(id, {
        at: nowMs + 5,
        interval: null,
        fn: () => {
          this.readyState = FakeWebSocket.CLOSED;
          if (this.onclose) this.onclose({ code, reason });
        },
      });
    }
    _serverOpen() {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      if (this.onopen) this.onopen({});
    }
    _serverMessage(obj) {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      const payload = typeof obj === 'string' ? obj : JSON.stringify(obj);
      if (this.onmessage) this.onmessage({ data: payload });
    }
    _serverClose(code = 1006, reason = '') {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      if (this.onclose) this.onclose({ code, reason });
    }
  }

  const serverRoutes = options.proxyRoutes ?? DEFAULT_ROUTES;
  const requiresCode = options.requiresCode ?? false;

  const storageMap = new Map(Object.entries({
    ...(options.initialKey ? { directKey: options.initialKey } : {}),
    ...(options.parallelBackup ? { parallel_backup_enable: '1' } : {}),
    ...(options.localStorage || {}),
  }));
  const sessionMap = new Map(Object.entries({
    ...(options.initialCode ? { accessCode: options.initialCode } : {}),
    ...(options.sessionStorage || {}),
  }));
  const makeStorage = (m) => ({
    _map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  });

  const windowListeners = new Map();
  const documentListeners = new Map();

  const waitVirtual = (ms) => new Promise((resolve) => {
    if (!ms || ms <= 0) return resolve();
    const id = nextTimerId++;
    timers.set(id, { at: nowMs + ms, interval: null, fn: resolve });
  });

  const fetchImpl = options.fetch || (async (url, init) => {
    sandboxMetrics.fetchCalls.push({ url, init, atMs: nowMs });
    if (url === '/api/config') {
      // 方式 A：严禁返回任何 url 或 hfRelayUrl，仅返回 { id, name }
      const overrides = options.configOverrides || {};
      const activeTranslateModel = overrides.translateModel || overrides.model || 'models/gemini-4-live-translate';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: activeTranslateModel,
          translateModel: activeTranslateModel,
          targetLanguage: 'en',
          proxyRoutes: serverRoutes.map(({ id, name }) => ({ id, name })),
          requiresCode,
          configured: options.configured ?? true,
          openKeyBlocked: options.openKeyBlocked ?? false,
          kvBound: true,
          ...overrides,
        }),
      };
    }
    if (url === '/api/health') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, kvBound: true, ts: nowMs }),
      };
    }
    if (url === '/api/key') {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (options.apiKeyDelayMs) {
        await waitVirtual(options.apiKeyDelayMs);
      }
      if (requiresCode && reqBody.code !== (options.expectedCode ?? options.initialCode ?? '8888')) {
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: '访问码错误' }),
        };
      }
      if (reqBody.routesOnly) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            proxyRoutes: serverRoutes.map(({ id, name, url: u }) => ({ id, name, url: u })),
            requiresCode,
          }),
        };
      }
      if (options.openKeyBlocked) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            error: '服务端已配置密钥但未设置访问码，已禁止免密拉取',
            requiresCode: true,
            openKeyBlocked: true,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          key: options.serverApiKey ?? 'AIzaSySERVER_SECRET_KEY_12345',
          proxyRoutes: serverRoutes.map(({ id, name, url: u }) => ({ id, name, url: u })),
          requiresCode,
        }),
      };
    }

    // Per-route simulated latency / status map (supports single obj or array sequence!)
    if (options.routeProbeMap) {
      for (const [prefix, cfgEntry] of Object.entries(options.routeProbeMap)) {
        if (String(url).startsWith(prefix)) {
          let cfgProbe = cfgEntry;
          if (Array.isArray(cfgEntry)) {
            const idx = cfgEntry._idx || 0;
            cfgProbe = cfgEntry[Math.min(idx, cfgEntry.length - 1)];
            cfgEntry._idx = idx + 1;
          }
          if (cfgProbe.delayMs) await waitVirtual(cfgProbe.delayMs);
          if (cfgProbe.throwErr) throw new TypeError('Failed to fetch');
          const st = cfgProbe.status ?? 200;
          return { ok: st >= 200 && st < 300, status: st, json: async () => ({ ok: st === 200 }) };
        }
      }
    }

    if (options.probeStatus != null) {
      return {
        ok: options.probeStatus >= 200 && options.probeStatus < 300,
        status: options.probeStatus,
        json: async () => ({ ok: options.probeStatus === 200 }),
      };
    }
    if (options.probeShouldThrow) {
      throw new TypeError('Failed to fetch');
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  const makeMockStream = (kind = 'mic') => {
    const audioTrack = {
      kind: 'audio',
      onended: null,
      stopped: false,
      stop() { this.stopped = true; },
    };
    const stream = {
      id: sandboxMetrics.mediaStreams.length + 1,
      kind,
      stopped: false,
      audioTrack,
      getTracks() { return [audioTrack]; },
      getAudioTracks() { return [audioTrack]; },
      getVideoTracks() { return [{ stop() {} }]; },
    };
    sandboxMetrics.mediaStreams.push(stream);
    return stream;
  };

  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    RegExp,
    Date: { now: () => nowMs },
    performance: { now: () => nowMs },
    Uint8Array,
    Int16Array,
    Float32Array,
    ArrayBuffer,
    TextDecoder,
    TextEncoder,
    encodeURIComponent,
    decodeURIComponent,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    Blob: class FakeBlob {
      constructor(parts) { this._s = parts.join(''); }
      async text() { return this._s; }
    },
    Option: function Option(text, value) { return { text, value, textContent: text }; },
    AbortSignal: { timeout: () => ({}) },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    WebSocket: FakeWebSocket,
    localStorage: makeStorage(storageMap),
    sessionStorage: makeStorage(sessionMap),
    fetch: fetchImpl,
    alert: () => {},
    setTimeout: (fn, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { at: nowMs + Math.max(0, delay), interval: null, fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, interval = 100) => {
      const id = nextTimerId++;
      timers.set(id, { at: nowMs + interval, interval, fn });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => {
      const id = nextTimerId++;
      timers.set(id, { at: nowMs + 16, interval: null, fn: () => fn(nowMs) });
      return id;
    },
    cancelAnimationFrame: (id) => { timers.delete(id); },
    document: {
      activeElement: null,
      body: {},
      documentElement: {
        style: {
          vars: {},
          setProperty(k, v) { this.vars[k] = v; },
        },
      },
      visibilityState: 'visible',
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeEl('', String(tag || 'DIV').toUpperCase()),
      addEventListener: (ev, fn) => {
        if (!documentListeners.has(ev)) documentListeners.set(ev, []);
        documentListeners.get(ev).push(fn);
      },
      dispatchEvent: (evName, evObj = {}) => {
        for (const fn of documentListeners.get(evName) || []) fn(evObj);
      },
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      mediaDevices: {
        enumerateDevices: async () => [
          { kind: 'audioinput', deviceId: 'mic-1', label: 'Shure SM58' },
          { kind: 'audiooutput', deviceId: 'spk-1', label: 'Headphones' },
        ],
        getUserMedia: async () => makeMockStream('mic'),
        getDisplayMedia: async () => makeMockStream('system'),
        addEventListener: () => {},
      },
      wakeLock: {
        request: async () => {
          sandboxMetrics.wakeLockRequests++;
          return {
            released: false,
            async release() {
              this.released = true;
              sandboxMetrics.wakeLockReleases++;
            },
          };
        },
      },
    },
    window: null,
  };
  sandbox.window = sandbox;

  const cmsDict = {
    status_idle: { text: { zh: '待机', en: 'Standby' } },
    status_connecting: { text: { zh: '连接中', en: 'Connecting' } },
    status_live: { text: { zh: '同传在线', en: 'On Air' } },
    status_paused: { text: { zh: '已暂停', en: 'Paused' } },
    status_error: { text: { zh: '连接异常', en: 'Fault' } },
    proxy_route_auto: { text: { zh: '自动 (最低延迟)', en: 'Auto (Lowest Latency)' } },
    proxy_route_empty: { text: { zh: '暂无可用线路 (请后台配置)', en: 'No routes configured' } },
    hm_good: { text: { zh: '健康度: 优', en: 'Health: Good' } },
    hm_fair: { text: { zh: '健康度: 良', en: 'Health: Fair' } },
    hm_poor: { text: { zh: '健康度: 波动', en: 'Health: Poor' } },
    gate_open: { text: { zh: '信号放行', en: 'Open' } },
    gate_hold: { text: { zh: '尾音保持', en: 'Hold' } },
    gate_muted: { text: { zh: '静音阻断', en: 'Gated' } },
    btn_pause: { text: { zh: '暂停', en: 'Pause' } },
    btn_resume: { text: { zh: '继续同传', en: 'Resume' } },
    btn_stop: { text: { zh: '停止', en: 'Stop' } },
    btn_stop_confirm: { text: { zh: '确认停止?', en: 'Confirm Stop?' } },
    jitter_ready: { text: { zh: '平滑待命', en: 'Ready' } },
    jitter_streaming: { text: { zh: '连贯播报', en: 'Streaming' } },
    jitter_buffering: { text: { zh: '缓冲蓄水', en: 'Buffering' } },
    subs_clear: { text: { zh: '清屏', en: 'Clear' } },
    pt_idle: { text: { zh: '<img src=x onerror=alert(1)>', en: 'Hold Direct Mic' } },
    pt_active: { text: { zh: '原声直出中', en: 'Direct Mic On Air' } },
    pt_locked: { text: { zh: '原声直出已锁定', en: 'Direct Mic Locked' } },
    hotkey_label: { text: { zh: '快捷键:', en: 'Hotkey:' } },
    label_multi_voice: { text: { zh: '多音色', en: 'Multi-Voice' } },
    multi_voice_title: { text: { zh: '角色快切', en: 'Role Hotkeys' } },
    multi_voice_config: { text: { zh: '自定义', en: 'Edit' } },
  };
  let cmsLang = 'zh';
  const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  sandbox.window.UI_CMS = {
    getConfig: () => cmsDict,
    escapeHtml,
    renderIcon: (k) => (k ? `<span data-icon-key="${escapeHtml(k)}"></span>` : ''),
    t: (key, lang = cmsLang, fb = '') => cmsDict[key]?.text?.[lang] ?? cmsDict[key]?.text?.zh ?? fb,
    setDynamic: (el, keyOrRaw, isRaw = false) => {
      sandboxMetrics.setDynamicCalls.push({ id: el?.id, keyOrRaw, isRaw });
      if (!el) return;
      if (isRaw) {
        el.setAttribute('data-ui-raw', '1');
        el.textContent = String(keyOrRaw ?? '');
      } else {
        el.removeAttribute('data-ui-raw');
        el.setAttribute('data-ui-dynamic', keyOrRaw);
        el.textContent = cmsDict[keyOrRaw]?.text?.[cmsLang] ?? keyOrRaw;
      }
    },
    apply: (dict, lang) => {
      cmsLang = lang;
      for (const el of Object.values(elements)) {
        if (el.getAttribute('data-ui-dynamic') && el.getAttribute('data-ui-raw') !== '1') {
          const k = el.getAttribute('data-ui-dynamic');
          el.textContent = cmsDict[k]?.text?.[lang] ?? k;
        }
      }
    },
  };
  sandbox.window.addEventListener = (ev, fn) => {
    if (!windowListeners.has(ev)) windowListeners.set(ev, []);
    windowListeners.get(ev).push(fn);
  };
  sandbox.window.dispatchEvent = (evName, evObj = {}) => {
    const ev = { preventDefault() {}, stopPropagation() {}, ...evObj };
    for (const fn of windowListeners.get(evName) || []) fn(ev);
  };

  const appCode = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox, { filename: 'public/app.js' });

  const emitMicFrame = ({
    gateState = 'open',
    rms = 0.25,
    peak = 0.3,
    clipped = false,
    samples = 1024,
    fillVal = 1000,
    preRollPcm = null,
    preRollSamples = 0,
    preRollFillVal = 4444,
  } = {}) => {
    if (!lastCapWorkletNode?.port?.onmessage) throw new Error('Capture AudioWorklet not initialized');
    const pcm = new Int16Array(samples);
    if (gateState !== 'closed') pcm.fill(fillVal);
    let preBuf = preRollPcm;
    let preCount = preRollPcm ? (preRollPcm.byteLength >> 1) : 0;
    if (!preBuf && preRollSamples > 0) {
      const preArr = new Int16Array(preRollSamples);
      preArr.fill(preRollFillVal);
      preBuf = preArr.buffer;
      preCount = preRollSamples;
    }
    const payload = {
      pcm: pcm.buffer,
      rms,
      level: rms,
      peak,
      clipped,
      gateOpen: gateState !== 'closed',
      gateState,
    };
    if (preBuf) {
      payload.preRollPcm = preBuf;
      payload.preRollSamples = preCount;
    }
    lastCapWorkletNode.port.onmessage({ data: payload });
  };

  const emitPlayTelemetry = (msg) => {
    if (!lastPlayWorkletNode?.port?.onmessage) throw new Error('Playback AudioWorklet not initialized');
    lastPlayWorkletNode.port.onmessage({ data: { type: 'telemetry', ...msg } });
  };

  const makeOutPcmB64 = (durationSec, sampleRate = 24000) => {
    const samples = Math.round(durationSec * sampleRate);
    const i16 = new Int16Array(samples);
    for (let i = 0; i < samples; i++) i16[i] = Math.round(Math.sin(i / 10) * 8000);
    return Buffer.from(i16.buffer).toString('base64');
  };

  return {
    sandbox,
    elements,
    metrics: sandboxMetrics,
    wsConfig,
    advanceTime,
    emitMicFrame,
    emitPlayTelemetry,
    makeOutPcmB64,
    getNowMs: () => nowMs,
    getLatestWs: () => sandboxMetrics.wsInstances[sandboxMetrics.wsInstances.length - 1],
    getPlayCtx: () => sandboxMetrics.audioContexts.find((c) => c.sampleRate === 24000 || c.audioWorklet.loadedModules.includes('playback-worklet.js')),
    getCapCtx: () => sandboxMetrics.audioContexts.find((c) => c.sampleRate === 16000 || c.audioWorklet.loadedModules.includes('capture-worklet.js')),
    getLocalStorageSnapshot: () => Object.fromEntries(storageMap.entries()),
  };
}
