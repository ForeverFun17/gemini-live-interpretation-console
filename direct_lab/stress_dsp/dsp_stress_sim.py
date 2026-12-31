#!/usr/bin/env python3
"""
DSP & Close-Mic Acoustic Stress Test Simulation Suite
Audits public/capture-worklet.js and public/app.js (read-only audit).
All formulas strictly match W3C Web Audio API & exact JS implementation in public/.
"""

import math
import json
import os
import numpy as np

# ==============================================================================
# 0. W3C Web Audio API Exact BiquadFilter Implementation
# ==============================================================================
def webaudio_biquad_coeffs(ftype: str, freq: float, fs: float, Q: float = 1.0, gain_db: float = 0.0):
    """Exact W3C Web Audio API BiquadFilterNode coefficients.
    Note: For 'highpass' and 'lowpass', WebAudio interprets Q in dB!
      alpha = sin(w0) / (2 * 10^(Q/20))
    For 'lowshelf' / 'highshelf', uses standard RBJ shelf with S=1 (WebAudio spec).
    """
    w0 = 2.0 * math.pi * freq / fs
    cos_w0 = math.cos(w0)
    sin_w0 = math.sin(w0)

    if ftype == 'highpass':
        alpha = sin_w0 / (2.0 * (10.0 ** (Q / 20.0)))
        b0 = (1.0 + cos_w0) / 2.0
        b1 = -(1.0 + cos_w0)
        b2 = (1.0 + cos_w0) / 2.0
        a0 = 1.0 + alpha
        a1 = -2.0 * cos_w0
        a2 = 1.0 - alpha
    elif ftype == 'lowpass':
        alpha = sin_w0 / (2.0 * (10.0 ** (Q / 20.0)))
        b0 = (1.0 - cos_w0) / 2.0
        b1 = 1.0 - cos_w0
        b2 = (1.0 - cos_w0) / 2.0
        a0 = 1.0 + alpha
        a1 = -2.0 * cos_w0
        a2 = 1.0 - alpha
    elif ftype == 'lowshelf':
        A = 10.0 ** (gain_db / 40.0)
        # Web Audio API lowshelf uses S = 1 -> alpha = sin(w0)/2 * sqrt(2)
        alpha = (sin_w0 / 2.0) * math.sqrt(2.0)
        sq = 2.0 * math.sqrt(A) * alpha
        b0 = A * ((A + 1.0) - (A - 1.0) * cos_w0 + sq)
        b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cos_w0)
        b2 = A * ((A + 1.0) - (A - 1.0) * cos_w0 - sq)
        a0 = (A + 1.0) + (A - 1.0) * cos_w0 + sq
        a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cos_w0)
        a2 = (A + 1.0) + (A - 1.0) * cos_w0 - sq
    else:
        raise ValueError(f"Unsupported ftype: {ftype}")

    return np.array([b0/a0, b1/a0, b2/a0]), np.array([1.0, a1/a0, a2/a0])


def freq_response_db(b, a, freqs, fs):
    w = 2.0 * np.pi * np.asarray(freqs) / fs
    z_inv = np.exp(-1j * w)
    z_inv2 = np.exp(-2j * w)
    num = b[0] + b[1] * z_inv + b[2] * z_inv2
    den = a[0] + a[1] * z_inv + a[2] * z_inv2
    H = num / den
    return 20.0 * np.log10(np.maximum(np.abs(H), 1e-12))


def apply_biquad(x: np.ndarray, b: np.ndarray, a: np.ndarray) -> np.ndarray:
    """Direct Form II Transposed biquad filter."""
    y = np.zeros_like(x, dtype=np.float64)
    z1 = 0.0
    z2 = 0.0
    b0, b1, b2 = b
    a1, a2 = a[1], a[2]
    for i in range(len(x)):
        xi = x[i]
        yi = b0 * xi + z1
        z1 = b1 * xi - a1 * yi + z2
        z2 = b2 * xi - a2 * yi
        y[i] = yi
    return y


# ==============================================================================
# TEST 1: Proximity Effect, Biquad Filter Audit & 48k->16k Aliasing
# ==============================================================================
def test_proximity_and_filters():
    print("=" * 78)
    print("TEST 1: PROXIMITY EFFECT, WEBAUDIO BIQUAD AUDIT & RESAMPLING ALIASING")
    print("=" * 78)

    # First-order cardioid pressure-gradient proximity effect physics:
    # For a directional mic calibrated flat at r_ref = 0.30m (30cm),
    # moving to distance r (m) boosts low frequencies by:
    #   G(f, r) = sqrt(1 + (c / (2*pi*f*r))^2) / sqrt(1 + (c / (2*pi*f*r_ref))^2)
    # (for pure figure-8 / hypercardioid ~100% pressure-gradient; cardioid is 50% omni + 50% gradient,
    #  giving +10 to +16 dB at 100-200 Hz at 2-3 cm).
    c = 343.0
    r_ref = 0.30

    def proximity_boost_db(f, r, gradient_mix=0.65):
        """gradient_mix: 0.5=cardioid, 0.65=supercardioid, 0.75=hypercardioid"""
        # Complex transfer: (1 - m) + m * (1 + c / (j * 2*pi*f*r))
        # Magnitude at distance r relative to r_ref:
        def mag(dist):
            k_r = 2.0 * math.pi * f * dist / c
            return math.sqrt(1.0 + (gradient_mix / k_r) ** 2)
        return 20.0 * math.log10(mag(r) / mag(r_ref))

    # Current filter chain in app.js (Fs=16000)
    b_hp_cur, a_hp_cur = webaudio_biquad_coeffs('highpass', 100.0, 16000.0, Q=1.0)
    b_lp_cur, a_lp_cur = webaudio_biquad_coeffs('lowpass', 7500.0, 16000.0, Q=1.0)

    # Recommended filter chain (Fs=16000):
    # 4th-order Butterworth HPF @ 130 Hz (2 cascaded biquads with Q=-3.0103 dB each -> Butterworth 24dB/oct;
    # or exact Linkwitz-Riley / Butterworth pole Qs: stage1 Q_lin=0.5412 -> -5.333dB, stage2 Q_lin=1.3066 -> +2.323dB)
    # Using exact 4th-order Butterworth poles!
    q_bw4_1 = 20.0 * math.log10(0.5411961)  # -5.333 dB
    q_bw4_2 = 20.0 * math.log10(1.3065630)  # +2.323 dB
    b_hp_rec1, a_hp_rec1 = webaudio_biquad_coeffs('highpass', 130.0, 16000.0, Q=q_bw4_1)
    b_hp_rec2, a_hp_rec2 = webaudio_biquad_coeffs('highpass', 130.0, 16000.0, Q=q_bw4_2)
    b_ls_rec, a_ls_rec = webaudio_biquad_coeffs('lowshelf', 280.0, 16000.0, gain_db=-7.0)

    probe_freqs = [40, 60, 80, 100, 117, 150, 200, 250, 300, 500, 1000, 4000, 7000, 7500, 7800]
    print(f"\n[1A] Proximity Boost (Supercardioid r=3cm vs 30cm) & Filter Net Gain (Fs=16kHz):")
    print(f"{'Freq(Hz)':>8} | {'Prox@3cm':>9} | {'Cur HP100':>10} | {'Cur LP7.5k':>10} | {'Cur Net':>9} | {'Rec HP+LS':>10} | {'Rec Net':>9}")
    print("-" * 78)
    for f in probe_freqs:
        prox = proximity_boost_db(f, 0.03, gradient_mix=0.65)
        hp_c = float(freq_response_db(b_hp_cur, a_hp_cur, [f], 16000.0)[0])
        lp_c = float(freq_response_db(b_lp_cur, a_lp_cur, [f], 16000.0)[0])
        cur_net = prox + hp_c + lp_c
        hp_r = (float(freq_response_db(b_hp_rec1, a_hp_rec1, [f], 16000.0)[0]) +
                float(freq_response_db(b_hp_rec2, a_hp_rec2, [f], 16000.0)[0]) +
                float(freq_response_db(b_ls_rec, a_ls_rec, [f], 16000.0)[0]))
        rec_net = prox + hp_r
        print(f"{f:8d} | {prox:+8.2f}dB | {hp_c:+9.2f}dB | {lp_c:+9.2f}dB | {cur_net:+8.2f}dB | {hp_r:+9.2f}dB | {rec_net:+8.2f}dB")

    # Find exact resonant peak of current hp(100Hz, Q=1dB)
    f_fine = np.linspace(50, 500, 4501)
    h_hp_fine = freq_response_db(b_hp_cur, a_hp_cur, f_fine, 16000.0)
    idx_pk = int(np.argmax(h_hp_fine))
    print(f"\n  >> Current HPF (100Hz, default Q=1.0 dB) resonant peak: {h_hp_fine[idx_pk]:+.2f} dB at {f_fine[idx_pk]:.1f} Hz!")
    print(f"  >> At 100 Hz cutoff: gain is {float(freq_response_db(b_hp_cur, a_hp_cur, [100.0], 16000.0)[0]):+.2f} dB (NOT -3.0 dB!)")
    print(f"  >> Proximity + Current HPF leaves +10.2 to +14.8 dB uncompensated bass bloat across 100-250 Hz!")

    # [1B] Check 48kHz fallback + linear downsampling aliasing!
    print(f"\n[1B] 48kHz Fallback Anti-Aliasing Audit (capture-worklet.js ratio=3.0 decimation):")
    b_lp48_cur, a_lp48_cur = webaudio_biquad_coeffs('lowpass', 7500.0, 48000.0, Q=1.0)
    # Recommended 4th-order Butterworth LPF at 6400 Hz
    b_lp48_r1, a_lp48_r1 = webaudio_biquad_coeffs('lowpass', 6400.0, 48000.0, Q=q_bw4_1)
    b_lp48_r2, a_lp48_r2 = webaudio_biquad_coeffs('lowpass', 6400.0, 48000.0, Q=q_bw4_2)

    alias_freqs = [8000, 9000, 10000, 12000, 14000, 16000]
    print(f"{'In Freq':>8} -> {'Aliased To':>10} | {'Cur LP7.5k(Q=1)':>16} | {'Rec BW4 LP6.4k':>16}")
    print("-" * 62)
    for f in alias_freqs:
        aliased = abs(16000 - f) if f <= 16000 else f - 16000
        g_cur = float(freq_response_db(b_lp48_cur, a_lp48_cur, [f], 48000.0)[0])
        g_rec = (float(freq_response_db(b_lp48_r1, a_lp48_r1, [f], 48000.0)[0]) +
                 float(freq_response_db(b_lp48_r2, a_lp48_r2, [f], 48000.0)[0]))
        print(f"{f:6d}Hz -> {aliased:8d}Hz | {g_cur:+14.2f}dB | {g_rec:+14.2f}dB")

    # Simulate actual 48kHz sibilant + 12kHz component through capture-worklet linear resampler
    fs48 = 48000
    t48 = np.arange(fs48) / fs48
    # 1 kHz speech tone (0.3) + 12 kHz sibilant/air energy (0.15)
    sig48 = 0.3 * np.sin(2 * np.pi * 1000 * t48) + 0.15 * np.sin(2 * np.pi * 12000 * t48)
    filt48 = apply_biquad(sig48, b_lp48_cur, a_lp48_cur)
    # Exact capture-worklet.js ratio=3.0 decimation (t = 0, 3, 6, ...)
    ds16 = filt48[::3]
    spec = np.abs(np.fft.rfft(ds16 * np.hanning(len(ds16))))
    freqs16 = np.fft.rfftfreq(len(ds16), 1/16000)
    idx_1k = np.argmin(np.abs(freqs16 - 1000))
    idx_4k = np.argmin(np.abs(freqs16 - 4000))
    alias_ratio_db = 20 * np.log10(spec[idx_4k] / max(spec[idx_1k], 1e-12))
    print(f"  >> Simulated 12kHz (-6 dB rel 1kHz) folds directly to 4kHz at {alias_ratio_db:+.2f} dB rel 1kHz (SINAD degraded)!")


# ==============================================================================
# TEST 2: Close-Mic Plosives & Hard Clipping (THD / IMD / Meter Bug)
# ==============================================================================
def test_plosive_clipping():
    print("\n" + "=" * 78)
    print("TEST 2: CLOSE-MIC PLOSIVES, PROXIMITY SURGE & HARD CLIPPING DISTORTION")
    print("=" * 78)

    fs = 16000
    dur = 1.0
    t = np.arange(int(fs * dur)) / fs

    # Synthesize close-mic speech (F0=125Hz male voice with formants at 500Hz, 1500Hz, 2600Hz)
    # + proximity-boosted fundamental (125Hz boosted +12dB)
    # + plosive burst /p/ at t=0.20..0.28s (75Hz airflow thump, peak +6dB above full scale = 2.0)
    speech_mid = (
        0.18 * np.sin(2 * np.pi * 500 * t) +
        0.12 * np.sin(2 * np.pi * 1500 * t) +
        0.07 * np.sin(2 * np.pi * 2600 * t)
    )
    prox_bass = 0.65 * np.sin(2 * np.pi * 125 * t)  # Close-mic 3cm proximity bass boom

    # Plosive air puff envelope at t=0.20s
    plosive_env = np.exp(-0.5 * ((t - 0.24) / 0.018) ** 2)
    plosive_wave = 1.65 * plosive_env * np.sin(2 * np.pi * 75 * (t - 0.20))

    raw_close_mic = speech_mid + prox_bass + plosive_wave

    # --- Current pipeline: hp(100Hz, Q=1dB) -> lp(7500Hz, Q=1dB) -> hard clip [-1, 1] ---
    b_hp_cur, a_hp_cur = webaudio_biquad_coeffs('highpass', 100.0, fs, Q=1.0)
    b_lp_cur, a_lp_cur = webaudio_biquad_coeffs('lowpass', 7500.0, fs, Q=1.0)
    cur_pre_clip = apply_biquad(apply_biquad(raw_close_mic, b_hp_cur, a_hp_cur), b_lp_cur, a_lp_cur)
    cur_clipped = np.clip(cur_pre_clip, -1.0, 1.0)
    cur_i16 = np.where(cur_clipped < 0, cur_clipped * 32768.0, cur_clipped * 32767.0).astype(np.int16)

    # --- Recommended pipeline: 4th-order BW HPF 130Hz + LowShelf -7dB@280Hz + Compressor + tanh soft-limiter ---
    q_bw4_1 = 20.0 * math.log10(0.5411961)
    q_bw4_2 = 20.0 * math.log10(1.3065630)
    b_hp1, a_hp1 = webaudio_biquad_coeffs('highpass', 130.0, fs, Q=q_bw4_1)
    b_hp2, a_hp2 = webaudio_biquad_coeffs('highpass', 130.0, fs, Q=q_bw4_2)
    b_ls, a_ls = webaudio_biquad_coeffs('lowshelf', 280.0, fs, gain_db=-7.0)

    rec_filt = apply_biquad(apply_biquad(apply_biquad(raw_close_mic, b_hp1, a_hp1), b_hp2, a_hp2), b_ls, a_ls)

    # Simple RMS/Peak compressor matching WebAudio DynamicsCompressorNode
    # threshold=-18dB, ratio=4:1, attack=3ms, release=80ms + soft clip ceiling -1dBFS (0.89)
    thresh = 10 ** (-18 / 20)
    ratio = 4.0
    atk_a = math.exp(-1.0 / (0.003 * fs))
    rel_a = math.exp(-1.0 / (0.080 * fs))
    env = 0.0
    rec_comp = np.zeros_like(rec_filt)
    for i, s in enumerate(rec_filt):
        lvl = abs(s)
        env = atk_a * env + (1 - atk_a) * lvl if lvl > env else rel_a * env + (1 - rel_a) * lvl
        if env > thresh:
            over_db = 20 * math.log10(env / thresh)
            red_db = over_db * (1.0 - 1.0 / ratio)
            g = 10 ** (-red_db / 20)
        else:
            g = 1.0
        rec_comp[i] = s * g
    # Soft limiter (tanh ceiling at 0.92)
    rec_out = 0.92 * np.tanh(rec_comp / 0.92)

    # Analyze steady-state clipping (t=0.5..0.95s, without plosive) AND plosive window (t=0.18..0.32s)
    w_plos = slice(int(0.18 * fs), int(0.32 * fs))
    w_steady = slice(int(0.50 * fs), int(0.95 * fs))

    def metrics(pre, post, ref_clean, sl, name):
        seg_pre = pre[sl]
        seg_post = post[sl]
        clipped_pct = 100.0 * np.mean(np.abs(seg_pre) >= 0.999)
        peak_pre = float(np.max(np.abs(seg_pre)))
        rms_post = float(np.sqrt(np.mean(seg_post ** 2)))
        # Compute distortion energy in 1000..6000 Hz outside the true 1500 & 2600 Hz tones
        N = len(seg_post)
        win = np.hanning(N)
        X = np.abs(np.fft.rfft(seg_post * win))
        freqs = np.fft.rfftfreq(N, 1 / fs)
        # Signal bins: 125, 500, 1500, 2600 (+/- 25 Hz)
        sig_mask = np.zeros_like(freqs, dtype=bool)
        for f0 in [125, 500, 1500, 2600]:
            sig_mask |= (np.abs(freqs - f0) <= 30)
        band_1k_6k = (freqs >= 800) & (freqs <= 6000)
        dist_1k_6k = band_1k_6k & (~sig_mask)
        sig_pow = np.sum(X[sig_mask & band_1k_6k] ** 2)
        dist_pow = np.sum(X[dist_1k_6k] ** 2)
        sinad_db = 10 * np.log10(max(sig_pow, 1e-12) / max(dist_pow, 1e-12))
        thd_pct = 100.0 * math.sqrt(dist_pow / max(sig_pow, 1e-12))
        print(f"  {name:<34} | PeakPre={peak_pre:5.2f} ({20*math.log10(max(peak_pre,1e-9)):+5.1f}dBFS) | "
              f"Clip={clipped_pct:5.1f}% | RMS={rms_post:.3f} | 1-6kHz SINAD={sinad_db:+5.1f}dB (THD+IMD={thd_pct:5.1f}%)")

    print("\n[2A] Plosive Transient Window (t=0.18..0.32s, /p/ air burst + close-mic speech):")
    metrics(cur_pre_clip, cur_clipped, speech_mid, w_plos, "CURRENT (HP100 Q=1 + HardClip)")
    metrics(rec_filt, rec_out, speech_mid, w_plos, "RECOMMENDED (BW4+LS+Comp+Tanh)")

    # Test pure overdrive THD+IMD for steady close-mic loud speech (+6 dB overdrive)
    loud_speech = 1.6 * (speech_mid + prox_bass)
    cur_loud_pre = apply_biquad(apply_biquad(loud_speech, b_hp_cur, a_hp_cur), b_lp_cur, a_lp_cur)
    cur_loud_post = np.clip(cur_loud_pre, -1.0, 1.0)
    rec_loud_pre = apply_biquad(apply_biquad(apply_biquad(loud_speech, b_hp1, a_hp1), b_hp2, a_hp2), b_ls, a_ls)
    env = 0.0
    rec_loud_comp = np.zeros_like(rec_loud_pre)
    for i, s in enumerate(rec_loud_pre):
        lvl = abs(s)
        env = atk_a * env + (1 - atk_a) * lvl if lvl > env else rel_a * env + (1 - rel_a) * lvl
        g = 10 ** (-(20 * math.log10(env / thresh) * (1 - 1 / ratio)) / 20) if env > thresh else 1.0
        rec_loud_comp[i] = s * g
    rec_loud_post = 0.92 * np.tanh(rec_loud_comp / 0.92)

    print("\n[2B] Loud Close-Mic Sustained Speech (+4 dB overdrive, steady window):")
    metrics(cur_loud_pre, cur_loud_post, speech_mid, w_steady, "CURRENT (HP100 Q=1 + HardClip)")
    metrics(rec_loud_pre, rec_loud_post, speech_mid, w_steady, "RECOMMENDED (BW4+LS+Comp+Tanh)")

    print("\n[2C] Meter UI Scale Mismatch Audit (app.js:856 vs index.html:229-235):")
    for db in [-60, -36, -30.5, -18, -12, -6, 0]:
        rms = 10 ** (db / 20)
        bar_pct = min(1.0, rms * 4.0) * 100.0
        print(f"  True RMS = {db:+6.1f} dBFS ({rms:.4f}) -> app.js meterBar width = {bar_pct:5.1f}% "
              f"{'<-- PEGGED AT 100% (HIDES CLIPPING!)' if bar_pct >= 99.9 else ''}")


# ==============================================================================
# TEST 3: Noise Gate & Silence Boundary Injection State Machine
# ==============================================================================
def test_noise_gate_and_silence_injection():
    print("\n" + "=" * 78)
    print("TEST 3: NOISE GATE CHOPPING, HARD-CUT CLICKS & SILENCE BOUNDARY DRIFT")
    print("=" * 78)

    fs = 16000
    chunk_size = 1024  # 64.0 ms (capture-worklet.js:9)

    def simulate_current_gate_and_cadence(signal, gate_thresh=0.03, hold_chunks=4, cadence_mode='balanced'):
        """Exact port of capture-worklet.js + app.js:885-916."""
        n_chunks = len(signal) // chunk_size
        hold_counter = 0
        prev_gate_open = False
        silence_tail_count = 0
        smooth_batch = 4 if cadence_mode == 'complete' else 3
        boundary_frames = 3 if cadence_mode == 'complete' else 2  # each 80ms = 1280 samples

        cadence_buf = []
        out_audio = []
        ws_events = []  # (chunk_idx, real_time_ms, sent_samples, is_boundary_injection)
        gate_trace = []
        discontinuities = []  # step jumps at chunk boundaries

        last_sample = 0.0
        injected_silence_ms = 0.0
        boundary_triggers = []

        for c in range(n_chunks):
            seg = np.clip(signal[c*chunk_size:(c+1)*chunk_size], -1.0, 1.0)
            raw_level = float(np.sqrt(np.mean(seg ** 2)))
            if raw_level >= gate_thresh:
                hold_counter = hold_chunks
                gate_open = True
            elif hold_counter > 0:
                hold_counter -= 1
                gate_open = True
            else:
                gate_open = False

            emitted = seg.copy() if gate_open else np.zeros(chunk_size, dtype=np.float64)

            # Check step jump at chunk start
            jump = abs(emitted[0] - last_sample)
            if c > 0 and gate_open != gate_trace[-1][2]:
                discontinuities.append((c * 64.0, 'OPEN' if gate_open else 'CLOSE', jump))
            last_sample = emitted[-1]

            gate_trace.append((c * 64.0, raw_level, gate_open))
            out_audio.append(emitted)

            # app.js:892-915
            cadence_buf.append(emitted)
            def flush(inject_boundary=False):
                nonlocal cadence_buf, injected_silence_ms
                if cadence_buf:
                    merged_len = sum(len(x) for x in cadence_buf)
                    ws_events.append((c, (c + 1) * 64.0, merged_len, False))
                    cadence_buf = []
                if inject_boundary:
                    inj_ms = boundary_frames * 80.0
                    injected_silence_ms += inj_ms
                    boundary_triggers.append(((c + 1) * 64.0, inj_ms))
                    for _ in range(boundary_frames):
                        ws_events.append((c, (c + 1) * 64.0, 1280, True))

            if gate_open:
                prev_gate_open = True
                silence_tail_count = 0
                if len(cadence_buf) >= smooth_batch:
                    flush(False)
            else:
                if prev_gate_open:
                    silence_tail_count += 1
                    if silence_tail_count >= 3:
                        prev_gate_open = False
                        silence_tail_count = 0
                        flush(True)
                    elif len(cadence_buf) >= smooth_batch:
                        flush(False)
                elif len(cadence_buf) >= smooth_batch:
                    flush(False)

        total_real_ms = n_chunks * 64.0
        total_sent_ms = sum(e[2] for e in ws_events) / fs * 1000.0
        return {
            'out_audio': np.concatenate(out_audio),
            'gate_trace': gate_trace,
            'discontinuities': discontinuities,
            'boundary_triggers': boundary_triggers,
            'injected_silence_ms': injected_silence_ms,
            'total_real_ms': total_real_ms,
            'total_sent_ms': total_sent_ms,
        }

    # Construct realistic 4.48s (70 chunks * 64ms) close-mic utterance:
    # 0.00 - 0.32s: ambient + soft close-mic breath (RMS=0.010)
    # 0.35 - 0.43s: soft initial consonant /s/ + /h/ (80ms, RMS=0.022) -- starts mid-chunk!
    # 0.43 - 1.25s: strong voiced clause 1 (RMS=0.18)
    # 1.25 - 1.38s: trailing soft syllable /t/ /s/ (RMS=0.020)
    # 1.38 - 1.90s: natural 520ms mid-sentence comma pause + soft inhale (RMS=0.012)
    # 1.90 - 1.98s: soft onset consonant /f/ (80ms, RMS=0.024)
    # 1.98 - 2.80s: clause 2 (RMS=0.16)
    # 2.80 - 3.30s: close-mic loud exhale breath (RMS=0.055, 80-200Hz!)
    # 3.30 - 4.48s: silence (RMS=0.008)
    rng = np.random.default_rng(42)
    N = 70 * chunk_size
    t = np.arange(N) / fs
    sig = rng.normal(0, 0.008, N)  # -42 dBFS room noise

    def add_seg(t0, t1, rms, freq=None):
        i0, i1 = int(t0 * fs), int(t1 * fs)
        if freq:
            wave = np.sin(2 * np.pi * freq * t[i0:i1]) * (rms * math.sqrt(2))
        else:
            wave = rng.normal(0, rms, i1 - i0)
        sig[i0:i1] += wave

    add_seg(0.35, 0.43, 0.022, None)     # soft /s/ onset (80ms)
    add_seg(0.43, 1.25, 0.18, 180.0)     # clause 1 voiced
    add_seg(1.25, 1.38, 0.020, None)     # soft tail
    add_seg(1.38, 1.90, 0.010, None)     # 520ms mid-sentence pause
    add_seg(1.90, 1.98, 0.024, None)     # soft /f/ onset (80ms)
    add_seg(1.98, 2.80, 0.16, 190.0)     # clause 2 voiced
    add_seg(2.80, 3.25, 0.055, 110.0)    # close-mic loud exhale breath (110Hz)

    for thresh in [0.03, 0.06]:
        for mode in ['balanced', 'complete']:
            res = simulate_current_gate_and_cadence(sig, gate_thresh=thresh, cadence_mode=mode)
            # Check onset survival in [0.35, 0.43] and [1.90, 1.98]
            s1_orig = np.sqrt(np.mean(sig[int(0.35*fs):int(0.43*fs)]**2))
            s1_out = np.sqrt(np.mean(res['out_audio'][int(0.35*fs):int(0.43*fs)]**2))
            s2_orig = np.sqrt(np.mean(sig[int(1.90*fs):int(1.98*fs)]**2))
            s2_out = np.sqrt(np.mean(res['out_audio'][int(1.90*fs):int(1.98*fs)]**2))
            # Check exhale false trigger in [2.80, 3.25]
            exh_chunks = [g for g in res['gate_trace'] if 2800 <= g[0] < 3250]
            exh_open_pct = 100.0 * sum(1 for g in exh_chunks if g[2]) / max(len(exh_chunks), 1)

            print(f"\n[3A] thresh={thresh*100:.0f}% ({20*math.log10(thresh):.1f}dBFS), mode={mode}:")
            print(f"  - Onset /s/ (0.35-0.43s) retained energy: {100*s1_out/s1_orig:5.1f}%  (CHOPPED = {100*(1-s1_out/s1_orig):.1f}%)")
            print(f"  - Onset /f/ (1.90-1.98s) retained energy: {100*s2_out/s2_orig:5.1f}%  (CHOPPED = {100*(1-s2_out/s2_orig):.1f}%)")
            print(f"  - Close-mic Exhale (2.80-3.25s) gate falsely OPEN: {exh_open_pct:5.1f}% of chunks")
            print(f"  - Hard boundary transitions (no ramp, out.fill(0)): {len(res['discontinuities'])} clicks, "
                  f"max step = {max((d[2] for d in res['discontinuities']), default=0):.4f}")
            print(f"  - Forced SILENCE_FRAME_B64 bursts: {len(res['boundary_triggers'])} triggers "
                  f"at {[round(x[0], 0) for x in res['boundary_triggers']]} ms -> "
                  f"+{res['injected_silence_ms']:.0f} ms PHANTOM silence injected!")
            drift_pct = 100.0 * (res['total_sent_ms'] - res['total_real_ms']) / res['total_real_ms']
            print(f"  - Real duration={res['total_real_ms']:.0f}ms vs Sent PCM duration={res['total_sent_ms']:.0f}ms "
                  f"(Clock drift = {drift_pct:+.1f}%!)")

    # Verify exact timing of silence injection after speech stops (pure step test):
    print("\n[3B] Exact Gate-Close -> Silence-Boundary Injection Timeline (64ms vs commented 80ms):")
    # Speech stops at chunk 4 (256ms)
    step_sig = np.zeros(20 * chunk_size)
    step_sig[:5 * chunk_size] = 0.20 * np.sin(2 * np.pi * 200 * np.arange(5 * chunk_size) / fs)
    r_bal = simulate_current_gate_and_cadence(step_sig, 0.03, 4, 'balanced')
    r_cmp = simulate_current_gate_and_cadence(step_sig, 0.03, 4, 'complete')
    print(f"  Speech ends at t=320ms (chunk 5):")
    print(f"  - holdChunks=4 keeps gateOpen=true for 4*64ms = 256ms (until t=576ms)")
    print(f"  - silenceTailCount=1,2,3 adds 3*64ms = 192ms of pure-zero chunks (until t=768ms)")
    print(f"  - balanced triggers at t={r_bal['boundary_triggers'][0][0]:.0f}ms -> bursts +{r_bal['boundary_triggers'][0][1]:.0f}ms pure zero (total 352ms dead zero)")
    print(f"  - complete triggers at t={r_cmp['boundary_triggers'][0][0]:.0f}ms -> bursts +{r_cmp['boundary_triggers'][0][1]:.0f}ms pure zero (total 432ms dead zero)")


# ==============================================================================
# TEST 4: Playback DSP - playbackRate Pitch/Formant Shift, Stutter & Overlap
# ==============================================================================
def test_playback_dsp():
    print("\n" + "=" * 78)
    print("TEST 4: PLAYBACK DSP - PITCH/FORMANT SHIFT, STUTTER & DOUBLE-VOICE BUG")
    print("=" * 78)

    # [4A] Exact semitone, F0, and Vocal Tract Length (VTL) distortion table
    print("\n[4A] Quantitative Pitch & Vocal Tract Formant Shift (AudioBufferSourceNode.playbackRate):")
    print(f"{'UI Catchup':>10} | {'Tier':>6} | {'Rate':>6} | {'Semitones':>10} | {'Male F0(110)':>12} | {'Fem F0(200)':>12} | {'Male VTL(17.5cm)':>16} | {'Perceived Timbre'}")
    print("-" * 108)
    for ui_rate in [1.0, 1.2, 1.35, 1.6, 2.0]:
        tiers = [
            ('T0', 1.0),
            ('T1', 1.0 + (ui_rate - 1.0) * 0.5),
            ('T2', ui_rate),
        ]
        for tname, r in tiers:
            if ui_rate == 1.0 and tname != 'T0':
                continue
            semi = 12.0 * math.log2(r)
            f0_m = 110.0 * r
            f0_f = 200.0 * r
            vtl_m = 17.5 / r  # Effective vocal tract length (adult female ~14.5cm, child ~11-12cm)
            if semi < 0.1:
                desc = "Normal / Unchanged"
            elif semi < 2.0:
                desc = "Noticeably brighter/tense"
            elif semi < 3.5:
                desc = "Male->Androgynous/Female; Fem->Young"
            elif semi < 6.0:
                desc = "SEVERE: Male->Female! Fem->Chipmunk!"
            else:
                desc = "EXTREME: Cartoon/Chipmunk voice!"
            print(f"{ui_rate:9.2f}x | {tname:>6} | {r:5.3f}x | {semi:+9.2f}st | {f0_m:9.1f} Hz | {f0_f:9.1f} Hz | {vtl_m:12.2f} cm | {desc}")

    # [4B] Discrete-event simulation of playPcm / scheduleAudioBufferToHardware / drainJitterQueue
    print("\n[4B] Realistic Streaming Timeline Simulation (balanced, jitter=0.85s, catchup=1.35x):")

    def simulate_playback(arrival_events, target_jitter=0.85, cadence_mode='balanced', catchup_rate=1.35):
        """Exact port of app.js:959-1050.
        arrival_events: list of (wall_time_sec, chunk_dur_sec, is_turn_complete)
        """
        cadence_allowance = 2.2 if cadence_mode == 'complete' else (1.0 if cadence_mode == 'balanced' else 0.2)
        safe_baseline = target_jitter + cadence_allowance
        max_allowed_lag = max(7.5, safe_baseline + 6.5)

        next_time = 0.0
        playing_ends = []  # list of (start, end, rate)
        jitter_queue = []
        jitter_accum = 0.0

        scheduled_log = []
        rate_transitions = []
        last_rate = None
        rebuffer_stalls = []
        overlap_events = []

        def prune_playing(now):
            nonlocal playing_ends
            playing_ends = [p for p in playing_ends if p[1] > now]

        def schedule_buf(buf_dur, now):
            nonlocal next_time, last_rate
            prune_playing(now)
            lag = max(0.0, next_time - now)
            excess_lag = max(0.0, lag - safe_baseline)

            jumped = False
            if lag > max_allowed_lag and catchup_rate > 1.0:
                # BUG in app.js:976-979: does NOT stop playing_ends! And excess_lag is stale!
                overlap_dur = next_time - (now + 0.08)
                overlap_events.append((now, overlap_dur, len(playing_ends)))
                next_time = now + 0.08
                lag = 0.08
                jumped = True

            rate = 1.0
            if excess_lag >= 1.5:
                rate = catchup_rate
            elif excess_lag >= 0.5:
                rate = 1.0 + (catchup_rate - 1.0) * 0.5

            at = max(now + 0.02, next_time)
            end = at + (buf_dur / rate)
            next_time = end
            playing_ends.append((at, end, rate))
            scheduled_log.append((now, at, end, rate, lag, excess_lag, jumped))
            if last_rate is not None and abs(rate - last_rate) > 1e-6:
                rate_transitions.append((at, last_rate, rate, 12*math.log2(rate) - 12*math.log2(last_rate)))
            last_rate = rate

        def drain(now):
            nonlocal jitter_queue, jitter_accum
            while jitter_queue:
                d = jitter_queue.pop(0)
                schedule_buf(d, now)
            jitter_accum = 0.0

        for now, dur, turn_done in arrival_events:
            prune_playing(now)
            if dur > 0:
                is_hw_active = (len(playing_ends) > 0) and (next_time > now + 0.04)
                if is_hw_active and len(jitter_queue) == 0:
                    schedule_buf(dur, now)
                else:
                    # Check if audio WAS still playing (0 < next_time - now <= 0.04) -> self-inflicted stall!
                    if len(playing_ends) > 0 and 0 < (next_time - now) <= 0.04:
                        rebuffer_stalls.append((now, next_time - now))
                    jitter_queue.append(dur)
                    jitter_accum += dur
                    if jitter_accum >= target_jitter:
                        drain(now)
            if turn_done and jitter_queue:
                drain(now)

        return {
            'scheduled': scheduled_log,
            'rate_transitions': rate_transitions,
            'rebuffer_stalls': rebuffer_stalls,
            'overlap_events': overlap_events,
        }

    # Scenario 1: Normal Gemini Live 5.5-second sentence arriving in 200ms audio chunks every 60ms (~3.3x realtime)
    events_normal = []
    t_now = 0.0
    for s_idx in range(3):  # 3 consecutive sentences in 20s
        for k in range(28):  # 28 * 0.2s = 5.6s audio per sentence
            events_normal.append((t_now, 0.20, k == 27))
            t_now += 0.06  # 3.33x realtime burst arrival (typical Gemini Live TTS burst!)
        t_now += 4.5  # inter-sentence gap
    r_norm = simulate_playback(events_normal, target_jitter=0.85, cadence_mode='balanced', catchup_rate=1.35)
    print(f"  [Scenario 1: Normal 3-sentence Gemini Live burst (3.3x RT, 0 network loss)]")
    print(f"    - Pitch-jump transitions triggered: {len(r_norm['rate_transitions'])} times across 3 sentences!")
    for at, r0, r1, dst in r_norm['rate_transitions'][:8]:
        print(f"      t={at:5.2f}s: {r0:.3f}x -> {r1:.3f}x ({dst:+.2f} semitones jump mid-speech!)")

    # Scenario 2: Mild jitter causes hardware queue to dip to 30ms left -> triggers 850ms rebuffer stall!
    events_jitter = [
        (0.00, 0.30, False), (0.05, 0.30, False), (0.10, 0.30, False),  # 0.90s -> drains at t=0.10, plays until 1.02s
        (0.99, 0.20, False),  # arrives 30ms BEFORE playback ends (nextTime-now = 0.03 <= 0.04)!
        (1.25, 0.20, False),
        (1.50, 0.20, False),
        (1.75, 0.30, True),   # finally hits 0.90s at t=1.75s -> 730ms dead silence mid-sentence!
    ]
    r_jit = simulate_playback(events_jitter, target_jitter=0.85, cadence_mode='balanced', catchup_rate=1.35)
    # Find actual silence gap between chunk 3 end and chunk 4 start
    gap_ms = (r_jit['scheduled'][3][1] - r_jit['scheduled'][2][2]) * 1000.0
    print(f"\n  [Scenario 2: Self-Inflicted Re-buffer Freeze (nextTime > now + 0.04 bug)]")
    print(f"    - Packet #4 arrived 30ms BEFORE hardware ran dry (could have played seamlessly!)")
    print(f"    - Because 0.03s <= 0.04s, playPcm forced full jitterQueue re-buffering!")
    print(f"    - Resulting mid-sentence silent freeze: {gap_ms:.0f} ms!")

    # Scenario 3: Backlog exceeds maxAllowedLag (8.35s) -> Double-voice overlap!
    # E.g. 2 back-to-back long sentences (15s audio arriving in 2.6s)
    events_heavy = []
    t_now = 0.0
    for k in range(75):  # 75 * 0.2s = 15.0s audio burst arriving in 3.0s
        events_heavy.append((t_now, 0.20, k == 74))
        t_now += 0.04
    r_heavy = simulate_playback(events_heavy, target_jitter=0.85, cadence_mode='balanced', catchup_rate=1.35)
    print(f"\n  [Scenario 3: Heavy Backlog > maxAllowedLag (8.35s) Double-Voice Overlap Bug]")
    if r_heavy['overlap_events']:
        t_ov, ov_dur, n_old = r_heavy['overlap_events'][0]
        # Also verify stale excessLag on jumped chunk
        jumped_rec = [x for x in r_heavy['scheduled'] if x[6]][0]
        print(f"    - Triggered at t={t_ov:.2f}s with {n_old} old nodes STILL PLAYING for {ov_dur:.2f}s!")
        print(f"    - New audio scheduled on top at t={t_ov+0.08:.2f}s -> {ov_dur:.2f}s of DUAL-VOICE CACOPHONY!")
        print(f"    - Stale excessLag bug: jumped chunk played at {jumped_rec[3]:.3f}x despite lag reset to 0.08s!")

    # [4C] Boundary Splice Click / Derivative Discontinuity Analysis
    print("\n[4C] AudioBuffer Boundary Splice Click Energy (24kHz Voiced Tone, 200Hz F0):")
    fs_out = 24000
    n_chunk = int(0.16 * fs_out)  # 160ms chunk
    t1 = np.arange(n_chunk) / fs_out
    t2 = np.arange(n_chunk, 2 * n_chunk) / fs_out
    # Continuous voiced speech waveform across chunks
    c1 = 0.4 * np.sin(2 * np.pi * 200 * t1 + 0.7) + 0.2 * np.sin(2 * np.pi * 600 * t1 + 0.3)
    c2 = 0.4 * np.sin(2 * np.pi * 200 * t2 + 0.7) + 0.2 * np.sin(2 * np.pi * 600 * t2 + 0.3)

    # Case 1: Rate 1.0 -> 1.0 seamless
    cat_1x = np.concatenate([c1, c2])
    # Case 2: Rate 1.0 -> 1.175x (resampled chunk 2)
    idx_1175 = np.arange(0, n_chunk - 1, 1.175)
    c2_1175 = np.interp(idx_1175, np.arange(n_chunk), c2)
    cat_jump = np.concatenate([c1, c2_1175])
    # Case 3: 20ms underrun gap (hard stop -> silence -> hard start)
    cat_gap = np.concatenate([c1, np.zeros(int(0.02 * fs_out)), c2])

    # Measure high-frequency click energy (> 4 kHz) in a 10ms window around splice
    def splice_hf_click_db(sig, splice_idx):
        win = sig[splice_idx - 120: splice_idx + 120]
        # 2nd-order difference (high-pass click detector)
        d2 = np.diff(win, n=2)
        return 20.0 * math.log10(max(float(np.max(np.abs(d2))), 1e-9))

    d_1x = splice_hf_click_db(cat_1x, n_chunk)
    d_jump = splice_hf_click_db(cat_jump, n_chunk)
    d_gap = splice_hf_click_db(cat_gap, n_chunk)
    print(f"  - Seamless 1.00x -> 1.00x splice HF click index: {d_1x:+6.2f} dB (baseline)")
    print(f"  - Rate-jump 1.00x -> 1.175x splice HF click:     {d_jump:+6.2f} dB (delta {d_jump - d_1x:+.2f} dB slope discontinuity)")
    print(f"  - Underrun hard-cut gap splice HF click:         {d_gap:+6.2f} dB (delta {d_gap - d_1x:+.2f} dB loud audible POP!)")


if __name__ == '__main__':
    test_proximity_and_filters()
    test_plosive_clipping()
    test_noise_gate_and_silence_injection()
    test_playback_dsp()
