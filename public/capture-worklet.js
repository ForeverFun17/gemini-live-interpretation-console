// 麦克风采集 AudioWorklet: 16kHz 单声道 Int16 PCM，每帧 1024 采样 (64ms)
// 内建双门限滞回 + 15ms 前瞻缓冲 + 智能能量截断 Pre-Roll 环形回溯(最长 320ms) + 平滑包络噪声门 + -62dBFS 舒适底噪
// 彻底消除硬切爆音、吞字头与 -∞ dBFS 纯零悬崖，并上报精准 RMS/Peak/Clipped/三态门限遥测与按需回溯 preRollPcm
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.isNative16k = Math.abs(this.ratio - 1) < 0.001;
    this.usePreFir = this.ratio >= 2.2; // 48kHz/44.1kHz 回退时额外叠加 [0.25, 0.5, 0.25] 抗混叠预滤波

    // 重采样状态
    this.pos = 0;
    this.prev = 0;
    this.firZ1 = 0;
    this.firZ2 = 0;

    // 1024 采样 (64ms @ 16kHz) 分帧与预分配缓冲
    this.chunkSize = 1024;
    this.out = new Int16Array(this.chunkSize);
    this.n = 0;
    this.sumSq = 0;
    this.chunkPeak = 0;
    this.chunkHadOpen = false;
    this.chunkHadHold = false;

    // 升级噪声门参数（基于 16kHz 采样域精确计算）
    this.gateEnabled = true;
    this.openThreshold = 0.03;         // 开门阈值（默认 3% ≈ -30.5 dBFS）
    this.hysteresisRatio = 0.55;       // 关门滞回比（close = 0.55 * open，约 5.2 dB 滞回）
    this.closeThreshold = this.openThreshold * this.hysteresisRatio;

    // 15ms 前瞻环形缓冲 (240 samples @ 16kHz) —— 保持零稳态延迟增量
    this.lookaheadLen = Math.round(0.015 * this.targetRate); // 240
    this.lookaheadBuf = new Float32Array(this.lookaheadLen);
    this.lookaheadIdx = 0;

    // 智能能量截断 Pre-Roll 未门控原始采样环形缓冲（1024 当前帧 + 最长 320ms = 5120 采样）
    this.preRollMaxSamples = 5120;     // 320ms @ 16kHz
    this.preRollMinSamples = 2048;     // 128ms @ 16kHz 保底回溯
    this.preRollWinSamples = 256;      // 16ms 微窗能量扫描
    this.preRollFadeSamples = 128;     // 8ms 半汉宁淡入防爆音
    this.preRollCap = 6144;            // 1024 + 5120
    this.preRollBuf = new Float32Array(this.preRollCap);
    this.preRollWrite = 0;
    this.preRollFilled = 0;
    this.closedSamples = 0;            // 仅在 gateState === 'closed' 时递增，上限 16000
    this.pendingPreRoll = null;        // Int16Array | null

    // 10ms 滑动 RMS 检测器 + 5ms Attack / 350ms Hold / 80ms Release 平滑包络
    this.rmsAlpha = 1 - Math.exp(-1 / (0.010 * this.targetRate));
    this.attackCoeff = 1 - Math.exp(-1 / (0.005 * this.targetRate));
    this.releaseCoeff = 1 - Math.exp(-1 / (0.080 * this.targetRate));
    this.holdSamplesTotal = Math.round(0.350 * this.targetRate); // 5600 samples (350ms)
    this.floorGain = 0.02;             // 关门保留 -34 dB 衰减，严禁硬归零

    // 噪声门运行时状态
    this.rmsSq = 0;
    this.gateState = 'closed';         // 'open' | 'hold' | 'closed'
    this.holdSamplesLeft = 0;
    this.currentGain = this.floorGain;

    // 确定性轻量化舒适底噪发生器（-62 dBFS ≈ 0.000794 RMS，带一阶低通柔化呈自然底噪）
    this.rngState = 0x13579bdf;
    this.noiseLp = 0;
    // 均匀分布 [-1,1] 经 1-pole LP (a=0.35) 后 RMS 约为 0.43，缩放 0.00185 -> 精确约 -62 dBFS
    this.comfortNoiseScale = 0.00185;

    this.port.onmessage = (e) => {
      const data = e.data || {};
      if (typeof data.gateEnabled === 'boolean') {
        this.gateEnabled = data.gateEnabled;
        if (!this.gateEnabled) {
          this.gateState = 'open';
          this.holdSamplesLeft = 0;
          this.closedSamples = 0;
          this.pendingPreRoll = null;
        }
      }
      if (typeof data.gateThreshold === 'number' && Number.isFinite(data.gateThreshold)) {
        const th = Math.max(0.001, Math.min(0.5, data.gateThreshold));
        this.openThreshold = th;
        this.closeThreshold = th * this.hysteresisRatio;
      }
      if (typeof data.hysteresisRatio === 'number' && data.hysteresisRatio > 0.1 && data.hysteresisRatio < 0.95) {
        this.hysteresisRatio = data.hysteresisRatio;
        this.closeThreshold = this.openThreshold * this.hysteresisRatio;
      }
    };
  }

  floatToInt16(v) {
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    return v < 0
      ? Math.max(-32768, Math.round(v * 32768))
      : Math.min(32767, Math.round(v * 32767));
  }

  // 无分配 xorshift32 伪随机数，返回 [-1, 1] 柔化底噪
  nextComfortNoise() {
    let x = this.rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    const white = ((x >>> 0) / 0x80000000) - 1.0; // [-1, 1)
    this.noiseLp += 0.35 * (white - this.noiseLp);
    return this.noiseLp * this.comfortNoiseScale;
  }

  // 静音段首次突破门阈（closed -> open 且 closedSamples >= 1024）时：
  //   步骤 A: 用未门控原始采样无缝回填当前 chunk 前半段 out[0 .. n - 1]
  //   步骤 B: 扫描 out[0] 之前最多 320ms 静默区，按 16ms 微窗定位首个 >= 0.20 * openThreshold 的起音窗（保底 128ms）
  //   步骤 C: 提取 K 个样本施加 8ms 半汉宁淡入，暂存 pendingPreRoll 随本帧一并上报
  triggerPreRollOnOpen() {
    const cap = this.preRollCap;
    const curN = this.n;
    const buf = this.preRollBuf;

    // 步骤 A：无缝修复当前帧前半段（零重复、消除 floorGain 压低断裂）
    if (curN > 0) {
      let backIdx = (this.preRollWrite - curN + cap) % cap;
      for (let j = 0; j < curN; j++) {
        this.out[j] = this.floatToInt16(buf[backIdx]);
        backIdx++;
        if (backIdx >= cap) backIdx = 0;
      }
    }

    // 步骤 B：扫描 out[0] 之前最多 5120 (320ms) 个未门控采样
    const maxClosedPrior = Math.max(0, this.closedSamples - curN);
    const maxFilledPrior = Math.max(0, this.preRollFilled - curN);
    const avail = Math.min(this.preRollMaxSamples, maxClosedPrior, maxFilledPrior);

    if (avail > 0) {
      const minK = Math.min(avail, this.preRollMinSamples); // 保底回溯 128ms
      const winLen = this.preRollWinSamples;                // 256 (16ms)
      const energyThresh = 0.20 * this.openThreshold;
      const energyThreshSq = energyThresh * energyThresh;

      const scanStartIdx = (this.preRollWrite - curN - avail + cap) % cap;
      let chosenK = minK;

      for (let off = 0; off + winLen <= avail; off += winLen) {
        let sumSq = 0;
        let idx = (scanStartIdx + off) % cap;
        for (let k = 0; k < winLen; k++) {
          const s = buf[idx];
          sumSq += s * s;
          idx++;
          if (idx >= cap) idx = 0;
        }
        if ((sumSq / winLen) >= energyThreshSq) {
          chosenK = Math.max(minK, avail - off);
          break;
        }
      }

      // 步骤 C：提取 chosenK 样本，对前 min(128, chosenK) 样本施加 8ms 半汉宁平滑渐入
      const preRoll = new Int16Array(chosenK);
      const fadeLen = Math.min(this.preRollFadeSamples, chosenK);
      let extractIdx = (this.preRollWrite - curN - chosenK + cap) % cap;

      for (let i = 0; i < chosenK; i++) {
        let s = buf[extractIdx];
        if (i < fadeLen) {
          s *= 0.5 * (1.0 - Math.cos((Math.PI * i) / fadeLen));
        }
        preRoll[i] = this.floatToInt16(s);
        extractIdx++;
        if (extractIdx >= cap) extractIdx = 0;
      }

      this.pendingPreRoll = preRoll;
    }

    // 回溯段与当前帧前半段已平滑进入全增益 1.0，同步拉起 currentGain 避免在 out[n] 处出现增益下陷
    this.currentGain = 1.0;
  }

  // 处理单个 16kHz 采样：更新遥测 -> 15ms 前瞻滞回门 -> 智能 Pre-Roll -> 平滑增益 -> Int16 量化
  pushSample16k(rawSample) {
    const absRaw = rawSample < 0 ? -rawSample : rawSample;
    if (absRaw > this.chunkPeak) this.chunkPeak = absRaw;

    // 限幅后的输入用于 RMS 与门限检测，避免上游超 1.0 瞬态导致异常包络
    const clampedIn = rawSample > 1 ? 1 : (rawSample < -1 ? -1 : rawSample);
    this.sumSq += clampedIn * clampedIn;

    // 10ms 滑动 RMS 检测（作用在未延迟的实时信号上，实现 15ms 前瞻预判！）
    this.rmsSq += this.rmsAlpha * (clampedIn * clampedIn - this.rmsSq);
    const env = Math.sqrt(this.rmsSq);

    // 取出 15ms 前瞻延迟后的采样，并将当前采样写入环形缓冲
    const delayed = this.lookaheadBuf[this.lookaheadIdx];
    this.lookaheadBuf[this.lookaheadIdx] = clampedIn;
    this.lookaheadIdx++;
    if (this.lookaheadIdx >= this.lookaheadLen) this.lookaheadIdx = 0;

    let outSample;
    if (!this.gateEnabled) {
      this.gateState = 'open';
      this.closedSamples = 0;
      this.pendingPreRoll = null;
      this.currentGain += this.attackCoeff * (1.0 - this.currentGain);
      this.chunkHadOpen = true;
      outSample = delayed;
    } else {
      // 双门限滞回状态机 ('closed' | 'open' | 'hold')
      if (this.gateState === 'closed') {
        if (env >= this.openThreshold) {
          if (this.closedSamples >= 1024) {
            this.triggerPreRollOnOpen();
          }
          this.gateState = 'open';
          this.holdSamplesLeft = this.holdSamplesTotal;
          this.closedSamples = 0;
        } else if (this.closedSamples < 16000) {
          this.closedSamples++;
        }
      } else {
        this.closedSamples = 0;
        if (env >= this.closeThreshold) {
          this.gateState = 'open';
          this.holdSamplesLeft = this.holdSamplesTotal;
        } else if (this.holdSamplesLeft > 0) {
          this.gateState = 'hold';
          this.holdSamplesLeft--;
        } else {
          this.gateState = 'closed';
          this.closedSamples = 1;
        }
      }

      if (this.gateState === 'open') {
        this.chunkHadOpen = true;
      } else if (this.gateState === 'hold') {
        this.chunkHadHold = true;
      }

      const targetGain = this.gateState === 'closed' ? this.floorGain : 1.0;
      const coeff = targetGain > this.currentGain ? this.attackCoeff : this.releaseCoeff;
      this.currentGain += coeff * (targetGain - this.currentGain);

      // 平滑衰减至 -34 dB 并混合 -62 dBFS 舒适底噪（绝不 hard zero）
      const cNoise = this.nextComfortNoise();
      outSample = delayed * this.currentGain + cNoise * (1.0 - this.currentGain);
    }

    // 写入未门控原始采样环形缓冲（供后续 closed -> open 回溯）
    this.preRollBuf[this.preRollWrite] = delayed;
    this.preRollWrite++;
    if (this.preRollWrite >= this.preRollCap) this.preRollWrite = 0;
    if (this.preRollFilled < this.preRollCap) this.preRollFilled++;

    // 保护性钳位并四舍五入转 Int16 PCM
    this.out[this.n++] = this.floatToInt16(outSample);

    if (this.n === this.chunkSize) {
      this.emitChunk();
    }
  }

  emitChunk() {
    const rms = Math.sqrt(this.sumSq / this.chunkSize);
    const peak = this.chunkPeak;
    const clipped = peak >= 0.985;

    let reportedState;
    if (!this.gateEnabled || this.chunkHadOpen) {
      reportedState = 'open';
    } else if (this.chunkHadHold) {
      reportedState = 'hold';
    } else {
      reportedState = 'closed';
    }
    const gateOpen = reportedState !== 'closed';

    const payload = {
      pcm: this.out.buffer,
      rms,
      level: rms, // 兼容旧消费端字段名
      peak,
      clipped,
      gateOpen,
      gateState: reportedState,
    };
    const transfer = [this.out.buffer];

    if (this.pendingPreRoll && this.pendingPreRoll.length > 0) {
      payload.preRollPcm = this.pendingPreRoll.buffer;
      payload.preRollSamples = this.pendingPreRoll.length;
      transfer.push(this.pendingPreRoll.buffer);
      this.pendingPreRoll = null;
    }

    this.port.postMessage(payload, transfer);

    this.out = new Int16Array(this.chunkSize);
    this.n = 0;
    this.sumSq = 0;
    this.chunkPeak = 0;
    this.chunkHadOpen = false;
    this.chunkHadHold = false;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const len = ch.length;

    // 16kHz 原生直通模式
    if (this.isNative16k) {
      for (let i = 0; i < len; i++) {
        this.pushSample16k(ch[i]);
      }
      return true;
    }

    // 非 16kHz（如 48kHz/44.1kHz 回退）：先检查原始峰值防漏报削波，再执行平滑预滤波 + 线性重采样
    let t = this.pos;
    if (this.usePreFir) {
      // 原位记录原始输入峰值，同时对输入做 [0.25, 0.5, 0.25] 轻量抗混叠预平滑
      // 注意：不修改 ch（只读输入缓冲），使用预分配小缓冲
      if (!this.firBuf || this.firBuf.length !== len) {
        this.firBuf = new Float32Array(len);
      }
      let z1 = this.firZ1;
      let z2 = this.firZ2;
      for (let i = 0; i < len; i++) {
        const s = ch[i];
        const absS = s < 0 ? -s : s;
        if (absS > this.chunkPeak) this.chunkPeak = absS;
        this.firBuf[i] = 0.25 * z2 + 0.5 * z1 + 0.25 * s;
        z2 = z1;
        z1 = s;
      }
      this.firZ1 = z1;
      this.firZ2 = z2;

      while (t < len - 1) {
        const i = Math.floor(t);
        const a = i < 0 ? this.prev : this.firBuf[i];
        const b = this.firBuf[i + 1];
        const v = a + (b - a) * (t - i);
        this.pushSample16k(v);
        t += this.ratio;
      }
      this.pos = t - len;
      this.prev = this.firBuf[len - 1];
    } else {
      for (let i = 0; i < len; i++) {
        const absS = ch[i] < 0 ? -ch[i] : ch[i];
        if (absS > this.chunkPeak) this.chunkPeak = absS;
      }
      while (t < len - 1) {
        const i = Math.floor(t);
        const a = i < 0 ? this.prev : ch[i];
        const b = ch[i + 1];
        const v = a + (b - a) * (t - i);
        this.pushSample16k(v);
        t += this.ratio;
      }
      this.pos = t - len;
      this.prev = ch[len - 1];
    }

    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
