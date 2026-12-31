// 译文播放 AudioWorklet: 24kHz 单声道单节点环形 FIFO 播放器
// 特性:
//   1. 单一硬件消费节点，彻底根治多 AudioBufferSourceNode 导致的双声叠音与节点间重采样毛刺
//   2. 分离“首句蓄水”与“句中续播”：播报中绝不因 <40ms 误触发二次全量蓄水；真欠载采用快速微缓冲
//   3. 两级保调追赶（零变调）：
//      - 一级优先静音压缩（RMS < -42 dBFS 压缩 50~67%）
//      - 二级轻量周期对齐 WSOLA 保调变速（W=30ms, Hs=15ms, 70~400Hz 基音周期精确搜索，平滑斜坡 1.00 ~ maxCatchupRate <= 1.35x）
//   4. 越界积压保护（> maxAllowedLag）与 flush/pause 均带 10~15ms 平滑淡出淡入，零爆音且 flush 后立刻到达的新包零丢失
//   5. 主备线路无缝接力：支持 push({ spliceCrossfade: true }) 12ms Hann 交叉淡化拼接 + 低水位即时边沿预警（<10ms）
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.inRate = 24000;                  // Gemini Live 输出固定为 24kHz PCM
    this.sr = sampleRate;                 // 实际 AudioContext 硬件采样率（通常 24000，兼容 48000 回退）
    this.resampleRatio = this.sr / this.inRate;
    this.needsUpsample = Math.abs(this.resampleRatio - 1) > 0.002;
    this.upPrev = 0;

    // 配置参数（可由主线程 { type: 'config' } 动态更新）
    this.targetJitterSec = 0.85;
    this.cadenceAllowanceSec = 1.0;
    this.maxCatchupRate = 1.35;           // 允许上限硬钳位在 1.35x 保真
    this.lowWatermarkSec = -1;            // <=0 表示自动取 targetJitterSec * 0.5

    // 切线无缝接力交叉淡化长度（12ms 尾头 Hann 混叠 / 不足时 8ms 头部渐入）
    this.spliceFadeLen = Math.round(0.012 * this.sr);     // 288 @ 24kHz
    this.spliceHeadFadeLen = Math.round(0.008 * this.sr); // 192 @ 24kHz

    // 输入环形 FIFO（容量 32 秒 @ sr，防止长句突发丢包）
    this.inCap = Math.round(32 * this.sr);
    this.inBuf = new Float32Array(this.inCap);
    this.inRead = 0;
    this.inWrite = 0;
    this.inAvail = 0;

    // 输出环形 FIFO（存放 WSOLA/COLA 合成后的无缝 PCM，容量 8192 采样）
    this.outCap = 8192;
    this.outBuf = new Float32Array(this.outCap);
    this.outRead = 0;
    this.outWrite = 0;
    this.outAvail = 0;

    // WSOLA 参数（30ms 窗长，15ms 合成步长，周期搜索范围 2.5ms~14.2ms 覆盖 70Hz~400Hz 人声基频）
    const halfWin = Math.round(0.015 * this.sr); // 360 @ 24kHz
    this.Hs = halfWin;
    this.W = halfWin * 2;                        // 720 @ 24kHz (30ms)
    this.minPitchSkip = Math.round(0.0025 * this.sr); // 60 @ 24kHz (400Hz)
    this.maxPitchSkip = Math.round(0.0142 * this.sr); // 341 @ 24kHz (70Hz)
    this.wsolaTriggerErr = Math.round(0.0045 * this.sr); // 累积超 4.5ms 触发一次精确周期跳跃

    // 严格满足 50% COLA (w[n] + w[n + Hs] === 1.0) 的周期 Hann 窗
    this.win = new Float32Array(this.W);
    for (let n = 0; n < this.W; n++) {
      const s = Math.sin((Math.PI * (n + 0.5)) / this.W);
      this.win[n] = s * s;
    }

    // WSOLA 帧间状态（零动态分配）
    this.olaActive = false;
    this.prevFrameTail = new Float32Array(this.Hs); // 上一帧后半段（原波形，用于 COLA 与自然续接模板）
    this.natTemplate = new Float32Array(this.Hs);
    this.candBuf = new Float32Array(this.W);
    this.timeErr = 0.0;                             // WSOLA 累积时间误差（采样数）

    // 静音压缩阈值 (-42 dBFS ≈ 0.007943)
    this.silenceRmsThresh = 0.007943;

    // flush 专用 15ms 独立淡出尾缓冲（使 flush 后立即到达的新音频绝不被误清空！）
    this.flushFadeLen = Math.round(0.015 * this.sr); // 360 @ 24kHz
    this.flushFadeBuf = new Float32Array(this.flushFadeLen);
    this.flushFadePos = 0;
    this.flushFadeRem = 0;

    // 播放状态机
    this.state = 'idle';                 // 'idle' | 'buffering' | 'playing'
    this.rebufferTargetSec = this.targetJitterSec;
    this.drainedForTurn = false;
    this.paused = false;

    // 淡入淡出包络（防爆音）
    this.envGain = 0.0;
    this.envTarget = 0.0;
    this.envStep = 0.0;
    this.fadeAction = 'none';            // 'none' | 'overflow_drop' | 'pause'
    this.lastOutSample = 0.0;

    // 追赶速率、低水位预警与遥测状态
    this.liveRate = 1.0;
    this.jumped = false;
    this.lowWatermarkArmed = false;       // 播放中曾高于低水位后置 true，避免短句启播误报
    this.lowWatermarkFired = false;       // 滞回防抖锁存，直至恢复 >= 1.25x 低水位或 flush/idle 复位
    this.lowWatermarkEvent = false;       // 单次边沿事件标志，上报 telemetry 后自动复位
    this.telemetrySamples = 0;
    this.telemetryInterval = Math.round(0.120 * this.sr); // 每 ~120ms 上报一次遥测
    this.lastReportedState = 'idle';

    this.port.onmessage = (e) => this.handleMessage(e.data);
  }

  getEffectiveLowWatermarkSec() {
    return this.lowWatermarkSec > 0 ? this.lowWatermarkSec : this.targetJitterSec * 0.5;
  }

  resetLowWatermarkState() {
    this.lowWatermarkArmed = false;
    this.lowWatermarkFired = false;
    this.lowWatermarkEvent = false;
  }

  updateLowWatermarkOnRefill() {
    if (this.state !== 'playing') return;
    const lw = this.getEffectiveLowWatermarkSec();
    const curBufSec = this.totalBufferedSamples() / this.sr;
    if (curBufSec >= lw) {
      this.lowWatermarkArmed = true;
      if (this.lowWatermarkFired && curBufSec >= lw * 1.25) {
        this.lowWatermarkFired = false;
      }
    }
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'push': {
        let samples = msg.samples;
        if (!samples) return;
        if (samples instanceof ArrayBuffer) {
          samples = new Float32Array(samples);
        } else if (samples instanceof Int16Array) {
          const f = new Float32Array(samples.length);
          for (let i = 0; i < samples.length; i++) f[i] = samples[i] / 32768;
          samples = f;
        }
        if (samples.length === 0) return;

        const isSplice = Boolean(msg.spliceCrossfade);
        this.pushInputSamples(samples, isSplice);

        // 只要新音频入队，立刻清除上一回合遗留的 drainedForTurn（防止多角色交接期间误触发尾帧早刷或回退满池蓄水）
        this.drainedForTurn = false;

        if (isSplice) {
          // 角色切换/备线接力首包复位低水位锁存，防止首包低余量误触发 lowWatermark 切流
          this.resetLowWatermarkState();
        }

        const spliceStartTarget = Math.max(
          0.04,
          Math.min(this.targetJitterSec, Math.max(0.28, this.targetJitterSec * 0.45))
        );

        if (this.state === 'idle') {
          this.state = 'buffering';
          this.rebufferTargetSec = isSplice ? spliceStartTarget : Math.max(0.02, this.targetJitterSec);
          this.checkBufferReady();
          this.postTelemetry(true);
        } else if (this.state === 'buffering') {
          if (isSplice) {
            this.rebufferTargetSec = Math.min(this.rebufferTargetSec, spliceStartTarget);
          }
          this.checkBufferReady();
        } else if (this.state === 'playing') {
          if (!isSplice) {
            this.updateLowWatermarkOnRefill();
          }
        }
        break;
      }
      case 'config': {
        if (typeof msg.targetJitterSec === 'number' && Number.isFinite(msg.targetJitterSec)) {
          this.targetJitterSec = Math.max(0.04, Math.min(4.0, msg.targetJitterSec));
          if (this.state === 'idle') {
            this.rebufferTargetSec = this.targetJitterSec;
          }
        }
        if (typeof msg.cadenceAllowanceSec === 'number' && Number.isFinite(msg.cadenceAllowanceSec)) {
          this.cadenceAllowanceSec = Math.max(0, Math.min(5.0, msg.cadenceAllowanceSec));
        }
        if (typeof msg.maxCatchupRate === 'number' && Number.isFinite(msg.maxCatchupRate)) {
          // 上限严格钳位在 1.35x 以内保障 WSOLA 音质自然
          this.maxCatchupRate = Math.max(1.0, Math.min(1.35, msg.maxCatchupRate));
        }
        if (typeof msg.lowWatermarkSec === 'number' && Number.isFinite(msg.lowWatermarkSec)) {
          this.lowWatermarkSec = msg.lowWatermarkSec > 0
            ? Math.max(0.02, Math.min(4.0, msg.lowWatermarkSec))
            : -1;
        }
        this.updateLowWatermarkOnRefill();
        break;
      }
      case 'drain': {
        // 收到 turnComplete 或停顿兜底：立即放行当前未满蓄水池的尾句音频
        this.drainedForTurn = true;
        if (this.state === 'buffering' && this.totalBufferedSamples() > 0 && !this.paused) {
          this.startPlaying(0.008);
        }
        break;
      }
      case 'flush': {
        // 一键跳至最新 / 停止 / 切语种 / interrupted：
        // 截取当前 15ms 音频到独立 flushFadeBuf 平滑淡出，同时立即清空主队列，避免与随后到达的新包竞争！
        if (this.state === 'playing' && this.envGain > 0.001 && !this.paused) {
          this.prepareFlushFadeTail();
        } else {
          this.flushFadeRem = 0;
        }
        this.clearAllBuffers();
        this.state = 'idle';
        this.drainedForTurn = false;
        this.fadeAction = 'none';
        this.envGain = 0.0;
        this.envTarget = 0.0;
        this.envStep = 0.0;
        this.liveRate = 1.0;
        this.resetLowWatermarkState();
        this.postTelemetry(true);
        break;
      }
      case 'pause': {
        const nextPaused = Boolean(msg.paused);
        if (nextPaused === this.paused) return;
        this.paused = nextPaused;
        if (this.paused) {
          if (this.state === 'playing' && this.envGain > 0.001) {
            this.startFade(0.0, 0.010, 'pause');
          } else {
            this.envGain = 0.0;
            this.envTarget = 0.0;
            this.envStep = 0.0;
          }
        } else {
          this.fadeAction = 'none';
          if (this.state === 'playing') {
            this.startFade(1.0, 0.010, 'none');
          } else if (this.state === 'buffering') {
            this.checkBufferReady();
          }
        }
        this.postTelemetry(true);
        break;
      }
    }
  }

  prepareFlushFadeTail() {
    const n = this.flushFadeLen;
    let filled = 0;
    const gStart = this.envGain;
    // 先取 outBuf 中待播放样本，不够再从 inBuf 补齐
    while (filled < n && this.outAvail > 0) {
      const fade = gStart * (1.0 - filled / n);
      this.flushFadeBuf[filled++] = this.outBuf[this.outRead] * fade;
      this.outRead++;
      if (this.outRead >= this.outCap) this.outRead = 0;
      this.outAvail--;
    }
    while (filled < n && this.inAvail > 0) {
      const fade = gStart * (1.0 - filled / n);
      this.flushFadeBuf[filled++] = this.inBuf[this.inRead] * fade;
      this.inRead++;
      if (this.inRead >= this.inCap) this.inRead = 0;
      this.inAvail--;
    }
    // 剩余用末样本平滑归零
    let last = filled > 0 ? this.flushFadeBuf[filled - 1] : this.lastOutSample;
    while (filled < n) {
      last *= 0.90;
      this.flushFadeBuf[filled++] = last;
    }
    this.flushFadePos = 0;
    this.flushFadeRem = n;
  }

  pushInputSamples(samples, spliceCrossfade = false) {
    let src = samples;
    if (this.needsUpsample) {
      // 线性重采样 24kHz -> 硬件采样率（如 48kHz），统一在 this.sr 域执行交叉淡化与入队
      const step = this.inRate / this.sr;
      const n = samples.length;
      const outEst = Math.ceil(n * this.resampleRatio) + 1;
      const resampled = new Float32Array(outEst);
      let pos = 0;
      let written = 0;
      while (pos < n) {
        const i = Math.floor(pos);
        const frac = pos - i;
        const a = i === 0 ? this.upPrev : samples[i - 1];
        const b = samples[i];
        resampled[written++] = a + (b - a) * frac;
        pos += step;
      }
      this.upPrev = samples[n - 1];
      src = resampled.subarray(0, written);
    }

    const len = src.length;
    if (len === 0) return;

    const cap = this.inCap;
    let startOffset = 0;
    let headFadeCount = 0;

    if (spliceCrossfade) {
      // 角色交接/备线接力：先裁除前一段队列末尾多余的数字死静音（保留 80ms 自然尾音与换气，绝不切字）
      this.trimTailSilenceForSplice();
      const fadeLen = this.spliceFadeLen; // 12ms @ this.sr
      if (this.inAvail >= fadeLen) {
        // 将 inBuf 尾部最后 effFade 样本与新传入前 effFade 样本做 Hann 交叉淡化（零相位爆音）
        const effFade = Math.min(fadeLen, len);
        let tailIdx = (this.inWrite - effFade + cap) % cap;
        for (let i = 0; i < effFade; i++) {
          const a = 0.5 * (1.0 - Math.cos((Math.PI * (i + 0.5)) / effFade));
          this.inBuf[tailIdx] = this.inBuf[tailIdx] * (1.0 - a) + src[i] * a;
          tailIdx++;
          if (tailIdx >= cap) tailIdx = 0;
        }
        startOffset = effFade;
      } else if (len >= fadeLen) {
        // 剩余缓冲不足 12ms 时对新流前 8ms 做 Hann 渐入，消除突变台阶
        headFadeCount = Math.min(this.spliceHeadFadeLen, len);
      }
    }

    const rem = len - startOffset;
    if (rem <= 0) return;

    const free = cap - this.inAvail;
    if (rem > free) {
      const drop = rem - free;
      this.inRead = (this.inRead + drop) % cap;
      this.inAvail -= drop;
    }

    let w = this.inWrite;
    for (let i = 0; i < rem; i++) {
      let s = src[startOffset + i];
      if (i < headFadeCount) {
        const a = 0.5 * (1.0 - Math.cos((Math.PI * (i + 0.5)) / headFadeCount));
        s *= a;
      }
      this.inBuf[w] = s;
      w++;
      if (w >= cap) w = 0;
    }
    this.inWrite = w;
    this.inAvail += rem;
  }

  // 接力瞬间裁除 inBuf 末尾超过 80ms 的纯数字死静音（<-46 dBFS），保留自然尾音、轻辅音与 12ms 淡化空间
  trimTailSilenceForSplice() {
    const fadeLen = this.spliceFadeLen;
    if (this.inAvail <= fadeLen) return;
    const winLen = Math.max(1, Math.round(0.010 * this.sr)); // 10ms 检测窗
    const keepPad = Math.max(fadeLen, Math.round(0.080 * this.sr)); // 保留 80ms 自然尾音与换气
    if (this.inAvail <= keepPad) return;

    const cap = this.inCap;
    let silentTail = 0;
    let checked = 0;
    while (checked + winLen <= this.inAvail) {
      let sumSq = 0;
      let peak = 0;
      let idx = (this.inWrite - checked - winLen + cap) % cap;
      for (let i = 0; i < winLen; i++) {
        const s = this.inBuf[idx];
        const a = s < 0 ? -s : s;
        if (a > peak) peak = a;
        sumSq += s * s;
        idx++;
        if (idx >= cap) idx = 0;
      }
      const rms = Math.sqrt(sumSq / winLen);
      // 严格仅裁除 <-46 dBFS 的数字死静音 (rms < 0.005 && peak < 0.015)，完整保护 /s/ /t/ /d/ /th/ 等极轻尾辅音
      if (!(rms < 0.005 && peak < 0.015)) {
        break;
      }
      silentTail += winLen;
      checked += winLen;
    }

    if (silentTail > keepPad) {
      const trim = Math.min(silentTail - keepPad, this.inAvail - fadeLen);
      if (trim > 0) {
        this.inWrite = (this.inWrite - trim + cap) % cap;
        this.inAvail -= trim;
      }
    }
  }

  clearAllBuffers() {
    this.inRead = 0;
    this.inWrite = 0;
    this.inAvail = 0;
    this.outRead = 0;
    this.outWrite = 0;
    this.outAvail = 0;
    this.olaActive = false;
    this.prevFrameTail.fill(0);
    this.natTemplate.fill(0);
    this.timeErr = 0.0;
  }

  totalBufferedSamples() {
    return this.inAvail + this.outAvail;
  }

  startFade(target, durSec, action) {
    this.envTarget = target;
    if (Math.abs(target - this.envGain) < 1e-6) {
      this.envGain = target;
      this.envStep = 0;
      this.fadeAction = 'none';
      if (action === 'overflow_drop') {
        this.executeOverflowDrop();
      }
      return;
    }
    this.fadeAction = action;
    const samples = Math.max(1, Math.round(durSec * this.sr));
    this.envStep = (target - this.envGain) / samples;
  }

  startPlaying(fadeInSec) {
    this.state = 'playing';
    this.fadeAction = 'none';
    const lw = this.getEffectiveLowWatermarkSec();
    const curBufSec = this.totalBufferedSamples() / this.sr;
    this.lowWatermarkArmed = curBufSec >= lw;
    this.lowWatermarkFired = false;
    this.lowWatermarkEvent = false;
    this.startFade(1.0, fadeInSec, 'none');
    this.postTelemetry(true);
  }

  checkBufferReady() {
    if (this.paused) return;
    const bufferedSec = this.totalBufferedSamples() / this.sr;
    if (bufferedSec >= this.rebufferTargetSec || (this.drainedForTurn && this.totalBufferedSamples() > 0)) {
      this.startPlaying(0.008);
    }
  }

  readInSlice(offset, dst, len) {
    const cap = this.inCap;
    let idx = (this.inRead + offset) % cap;
    for (let i = 0; i < len; i++) {
      dst[i] = this.inBuf[idx];
      idx++;
      if (idx >= cap) idx = 0;
    }
  }

  advanceIn(count) {
    const actual = count > this.inAvail ? this.inAvail : count;
    this.inRead = (this.inRead + actual) % this.inCap;
    this.inAvail -= actual;
  }

  calcInRms(offset, len) {
    const cap = this.inCap;
    let idx = (this.inRead + offset) % cap;
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const v = this.inBuf[idx];
      sumSq += v * v;
      idx++;
      if (idx >= cap) idx = 0;
    }
    return Math.sqrt(sumSq / len);
  }

  // WSOLA 精确基音周期互相关搜索（严格排除 0 偏移，覆盖 70~400Hz 基频，2 倍降采样提速）
  findBestPitchSkip(minSkip, maxSkip) {
    const Hs = this.Hs;
    const cap = this.inCap;
    const tpl = this.natTemplate;

    let tplEnergy = 1e-12;
    for (let j = 0; j < Hs; j += 2) {
      const v = tpl[j];
      tplEnergy += v * v;
    }

    let bestScore = -2.0;
    let bestSkip = minSkip;

    for (let cand = minSkip; cand <= maxSkip; cand += 2) {
      let dot = 0;
      let segEnergy = 1e-12;
      let idx = (this.inRead + cand) % cap;
      for (let j = 0; j < Hs; j += 2) {
        const s = this.inBuf[idx];
        dot += tpl[j] * s;
        segEnergy += s * s;
        idx += 2;
        if (idx >= cap) idx -= cap;
      }
      const score = dot / Math.sqrt(tplEnergy * segEnergy);
      if (score > bestScore) {
        bestScore = score;
        bestSkip = cand;
      }
    }
    // 局部 ±1 采样精搜
    let refinedSkip = bestSkip;
    let refinedScore = bestScore;
    for (let cand = Math.max(minSkip, bestSkip - 1); cand <= Math.min(maxSkip, bestSkip + 1); cand++) {
      if (cand === bestSkip) continue;
      let dot = 0;
      let segEnergy = 1e-12;
      let idx = (this.inRead + cand) % cap;
      for (let j = 0; j < Hs; j += 2) {
        const s = this.inBuf[idx];
        dot += tpl[j] * s;
        segEnergy += s * s;
        idx += 2;
        if (idx >= cap) idx -= cap;
      }
      const score = dot / Math.sqrt(tplEnergy * segEnergy);
      if (score > refinedScore) {
        refinedScore = score;
        refinedSkip = cand;
      }
    }
    return refinedSkip;
  }

  // 核心合成引擎：每次向 outBuf 推进 Hs (15ms) 样本
  // 1.0x 时严格 COLA Hann 窗实现 100% 无损直通；超额积压时优先静音压缩，其次基音周期锁定 WSOLA
  synthesizeOneHop() {
    const Hs = this.Hs;
    const W = this.W;
    const outCap = this.outCap;

    if (this.inAvail === 0) {
      if (this.olaActive) {
        for (let n = 0; n < Hs; n++) {
          this.outBuf[this.outWrite] = this.prevFrameTail[n] * this.win[n + Hs];
          this.outWrite++;
          if (this.outWrite >= outCap) this.outWrite = 0;
        }
        this.outAvail += Hs;
        this.olaActive = false;
        return true;
      }
      return false;
    }

    // 1. 计算安全基线水位与有效超额积压
    const bufferedSec = this.totalBufferedSamples() / this.sr;
    const safeBaseline = this.targetJitterSec + this.cadenceAllowanceSec;
    const excessLag = Math.max(0, bufferedSec - safeBaseline);
    const maxAllowedLag = Math.max(7.5, safeBaseline + 6.5);

    // 越界积压保护：15ms 淡出后丢弃旧缓冲头（绝不双声叠音！）
    if (bufferedSec > maxAllowedLag && this.maxCatchupRate > 1.0 && this.fadeAction === 'none') {
      this.startFade(0.0, 0.015, 'overflow_drop');
    }

    let targetSpeechRate = 1.0;
    if (this.maxCatchupRate > 1.001 && excessLag > 0.35) {
      const t = Math.min(1.0, (excessLag - 0.35) / 1.65);
      targetSpeechRate = 1.0 + t * (this.maxCatchupRate - 1.0);
    }

    // 平滑速率斜坡（每 15ms 帧最大变化 ±0.015，杜绝突兀变速）
    const maxDeltaRate = 0.015;
    if (targetSpeechRate > this.liveRate + maxDeltaRate) {
      this.liveRate += maxDeltaRate;
    } else if (targetSpeechRate < this.liveRate - maxDeltaRate) {
      this.liveRate -= maxDeltaRate;
    } else {
      this.liveRate = targetSpeechRate;
    }

    // 2. 尾段不足一窗时的平滑冲刷
    if (this.inAvail < W) {
      if (!this.drainedForTurn && this.outAvail >= 256) {
        return false;
      }
      const nCopy = this.inAvail;
      this.candBuf.fill(0);
      this.readInSlice(0, this.candBuf, nCopy);
      this.advanceIn(nCopy);

      if (!this.olaActive) {
        for (let n = 0; n < nCopy; n++) {
          this.outBuf[this.outWrite] = this.candBuf[n];
          this.outWrite++;
          if (this.outWrite >= outCap) this.outWrite = 0;
        }
        this.outAvail += nCopy;
      } else {
        const emitLen = Math.min(Hs, nCopy);
        for (let n = 0; n < emitLen; n++) {
          this.outBuf[this.outWrite] =
            this.prevFrameTail[n] * this.win[n + Hs] + this.candBuf[n] * this.win[n];
          this.outWrite++;
          if (this.outWrite >= outCap) this.outWrite = 0;
        }
        for (let n = emitLen; n < Hs; n++) {
          this.outBuf[this.outWrite] = this.prevFrameTail[n] * this.win[n + Hs];
          this.outWrite++;
          if (this.outWrite >= outCap) this.outWrite = 0;
        }
        this.outAvail += Hs;
        if (nCopy > Hs) {
          const extra = nCopy - Hs;
          for (let n = 0; n < extra; n++) {
            this.outBuf[this.outWrite] = this.candBuf[Hs + n];
            this.outWrite++;
            if (this.outWrite >= outCap) this.outWrite = 0;
          }
          this.outAvail += extra;
        }
        this.olaActive = false;
      }
      this.timeErr = 0.0;
      return true;
    }

    // 3. 首帧初始化（建立 COLA 状态）
    if (!this.olaActive) {
      this.readInSlice(0, this.candBuf, W);
      for (let n = 0; n < Hs; n++) {
        this.outBuf[this.outWrite] = this.candBuf[n];
        this.outWrite++;
        if (this.outWrite >= outCap) this.outWrite = 0;
        this.prevFrameTail[n] = this.candBuf[Hs + n];
        this.natTemplate[n] = this.candBuf[Hs + n];
      }
      this.outAvail += Hs;
      this.advanceIn(Hs); // 当前 inRead 正好指向 prevFrameTail 起点（自然续接点）
      this.olaActive = true;
      return true;
    }

    // 4. 一级追赶：静音段优先压缩（RMS < -42 dBFS 且 excessLag > 0.15s，压缩 50~67%）
    let chosenSkip = 0;
    let didSilenceCompress = false;
    if (this.maxCatchupRate > 1.001 && excessLag > 0.15) {
      const rms = this.calcInRms(0, W);
      if (rms < this.silenceRmsThresh) {
        // 压缩 50%~67%（跳过 1.0*Hs ~ 2.0*Hs 静音样本，保留 33%~50% 自然气口）
        const silSkip = Math.round(Hs * (excessLag > 1.0 ? 1.8 : 1.1));
        if (this.inAvail >= W + silSkip) {
          chosenSkip = silSkip;
          didSilenceCompress = true;
          // 静音压缩也帮消化累积时间误差
          this.timeErr = Math.max(0, this.timeErr - silSkip);
        }
      }
    }

    // 5. 二级追赶：基音周期对齐 WSOLA（严格保调、保共振峰）
    if (!didSilenceCompress) {
      if (this.liveRate <= 1.005) {
        this.timeErr = 0.0;
        chosenSkip = 0;
      } else {
        this.timeErr += Hs * (this.liveRate - 1.0);
        if (this.timeErr >= this.wsolaTriggerErr && this.inAvail >= W + this.minPitchSkip + 2) {
          const maxAvailSkip = Math.min(this.maxPitchSkip, this.inAvail - W);
          if (maxAvailSkip > this.minPitchSkip) {
            chosenSkip = this.findBestPitchSkip(this.minPitchSkip, maxAvailSkip);
            this.timeErr -= chosenSkip;
          }
        }
      }
    }

    // 6. 读取选定分析帧并执行严格 COLA Hann 重叠相加
    this.readInSlice(chosenSkip, this.candBuf, W);
    for (let n = 0; n < Hs; n++) {
      this.outBuf[this.outWrite] =
        this.prevFrameTail[n] * this.win[n + Hs] + this.candBuf[n] * this.win[n];
      this.outWrite++;
      if (this.outWrite >= outCap) this.outWrite = 0;
      this.prevFrameTail[n] = this.candBuf[Hs + n];
      this.natTemplate[n] = this.candBuf[Hs + n];
    }
    this.outAvail += Hs;

    // 推进 inRead 至本帧的自然续接点（chosenSkip + Hs）
    this.advanceIn(chosenSkip + Hs);
    return true;
  }

  executeOverflowDrop() {
    const keepSamples = Math.min(
      this.inAvail,
      Math.round(Math.min(0.35, this.targetJitterSec) * this.sr)
    );
    const drop = this.inAvail - keepSamples;
    if (drop > 0) {
      this.inRead = (this.inRead + drop) % this.inCap;
      this.inAvail -= drop;
    }
    this.outRead = 0;
    this.outWrite = 0;
    this.outAvail = 0;
    this.olaActive = false;
    this.prevFrameTail.fill(0);
    this.natTemplate.fill(0);
    this.timeErr = 0.0;
    this.liveRate = 1.0;
    this.jumped = true;
    this.resetLowWatermarkState();
    this.startFade(1.0, 0.008, 'none');
    this.postTelemetry(true);
  }

  postTelemetry(force = false) {
    const totalSamples = this.totalBufferedSamples();
    const bufferedSec = totalSamples / this.sr;
    const backlogSec = (this.inAvail / (this.sr * Math.max(1.0, this.liveRate))) + (this.outAvail / this.sr);

    let bufferPct = 0;
    if (this.state === 'playing') {
      bufferPct = 100;
    } else if (this.state === 'buffering') {
      bufferPct = Math.min(99, Math.round((bufferedSec / Math.max(0.05, this.rebufferTargetSec)) * 100));
    }

    const msg = {
      type: 'telemetry',
      backlogSec: Math.round(backlogSec * 1000) / 1000,
      bufferedSec: Math.round(bufferedSec * 1000) / 1000,
      state: this.state,
      bufferPct,
      liveRate: Math.round(this.liveRate * 1000) / 1000,
      jumped: this.jumped,
      lowWatermark: this.lowWatermarkEvent,
    };

    if (
      force ||
      this.jumped ||
      this.lowWatermarkEvent ||
      this.state !== this.lastReportedState ||
      this.telemetrySamples >= this.telemetryInterval
    ) {
      this.port.postMessage(msg);
      this.jumped = false;
      this.lowWatermarkEvent = false;
      this.lastReportedState = this.state;
      this.telemetrySamples = 0;
    }
  }

  process(inputs, outputs) {
    const outCh = outputs[0] && outputs[0][0];
    if (!outCh) return true;
    const len = outCh.length; // 通常 128 采样

    // 若有 flush 产生的 15ms 平滑淡出尾，优先输出（叠加在空闲/新蓄水期间，零爆音且不阻塞新包入队）
    const isMainSilenced =
      (this.paused && this.fadeAction === 'none') ||
      this.state === 'idle' ||
      this.state === 'buffering';

    if (isMainSilenced) {
      let last = this.lastOutSample;
      for (let i = 0; i < len; i++) {
        if (this.flushFadeRem > 0) {
          last = this.flushFadeBuf[this.flushFadePos++];
          this.flushFadeRem--;
        } else {
          last *= 0.88;
          if (last > -1e-6 && last < 1e-6) last = 0;
        }
        outCh[i] = last;
      }
      this.lastOutSample = last;
      this.telemetrySamples += len;
      if (this.telemetrySamples >= this.telemetryInterval) {
        this.postTelemetry(false);
      }
      return true;
    }

    // 确保 outBuf 有足够样本满足当前 128 采样量子
    while (this.outAvail < len + 128 && this.outCap - this.outAvail >= this.Hs) {
      if (!this.synthesizeOneHop()) break;
    }

    const outCap = this.outCap;
    let underran = false;

    for (let i = 0; i < len; i++) {
      // 推进淡入淡出包络
      if (this.envStep !== 0) {
        this.envGain += this.envStep;
        if (
          (this.envStep > 0 && this.envGain >= this.envTarget) ||
          (this.envStep < 0 && this.envGain <= this.envTarget)
        ) {
          this.envGain = this.envTarget;
          this.envStep = 0;

          if (this.fadeAction === 'overflow_drop') {
            this.fadeAction = 'none';
            this.executeOverflowDrop();
            while (this.outAvail < len - i + 128 && this.outCap - this.outAvail >= this.Hs) {
              if (!this.synthesizeOneHop()) break;
            }
          } else if (this.fadeAction === 'pause') {
            this.fadeAction = 'none';
            for (let k = i; k < len; k++) outCh[k] = 0;
            this.lastOutSample = 0;
            this.postTelemetry(true);
            return true;
          }
        }
      }

      let s;
      if (this.outAvail > 0) {
        s = this.outBuf[this.outRead] * this.envGain;
        this.outRead++;
        if (this.outRead >= outCap) this.outRead = 0;
        this.outAvail--;
      } else {
        s = this.lastOutSample * 0.88;
        if (s > -1e-6 && s < 1e-6) s = 0;
        underran = true;
      }

      // 若恰逢 flush 淡出尾尚未播完即收到极速新句，叠加残余淡出尾无缝衔接
      if (this.flushFadeRem > 0) {
        s += this.flushFadeBuf[this.flushFadePos++];
        this.flushFadeRem--;
      }

      outCh[i] = s;
      this.lastOutSample = s;
    }

    if (underran && this.inAvail === 0 && this.outAvail === 0 && !this.olaActive) {
      this.liveRate = 1.0;
      this.timeErr = 0.0;
      if (this.drainedForTurn) {
        this.state = 'idle';
        this.drainedForTurn = false;
        this.rebufferTargetSec = this.targetJitterSec;
        this.resetLowWatermarkState();
      } else {
        // 真正的句中欠载：启用快速微缓冲重启（min(0.20s, targetJitterSec * 0.35)），绝不二次重攒 0.85s！
        this.state = 'buffering';
        this.rebufferTargetSec = Math.min(0.20, Math.max(0.05, this.targetJitterSec * 0.35));
      }
      this.envGain = 0.0;
      this.envTarget = 0.0;
      this.envStep = 0.0;
      this.postTelemetry(true);
    } else {
      // 低水位即时边沿预警（playing 且未暂停）：首次跌破 lowWatermarkSec 立即上报 (<10ms)，滞回防抖不刷屏
      if (this.state === 'playing' && !this.paused) {
        const lw = this.getEffectiveLowWatermarkSec();
        const curBufSec = this.totalBufferedSamples() / this.sr;
        if (curBufSec >= lw) {
          this.lowWatermarkArmed = true;
          if (this.lowWatermarkFired && curBufSec >= lw * 1.25) {
            this.lowWatermarkFired = false;
          }
        } else if (this.lowWatermarkArmed && !this.lowWatermarkFired) {
          this.lowWatermarkFired = true;
          this.lowWatermarkEvent = true;
          this.postTelemetry(true);
          return true;
        }
      }

      this.telemetrySamples += len;
      if (this.telemetrySamples >= this.telemetryInterval) {
        this.postTelemetry(false);
      }
    }

    return true;
  }
}

registerProcessor('playback-processor', PlaybackProcessor);
