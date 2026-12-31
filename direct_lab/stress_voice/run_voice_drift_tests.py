import asyncio
import base64
import json
import math
import os
import sys
import time
import wave
import numpy as np
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

API_KEY = os.environ.get("GEMINI_API_KEY", "")
PROXY = os.environ.get("UPSTREAM_PROXY", "").strip() or None
WS_URL = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

STIM_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stimuli")
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")
os.makedirs(OUT_DIR, exist_ok=True)

# ===================== DSP HELPERS (PURE NUMPY) =====================

def load_wav_16k(path: str) -> np.ndarray:
    with wave.open(path, "rb") as wf:
        assert wf.getframerate() == 16000
        raw = wf.readframes(wf.getnframes())
    return np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0

def save_wav_24k(path: str, pcm24: np.ndarray):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(24000)
        wf.writeframes(pcm24.astype(np.int16).tobytes())

def biquad_filter(x: np.ndarray, b0, b1, b2, a0, a1, a2) -> np.ndarray:
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0
    y = np.zeros_like(x)
    x1 = x2 = y1 = y2 = 0.0
    for i in range(len(x)):
        xi = float(x[i])
        yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        y[i] = yi
        x2, x1 = x1, xi
        y2, y1 = y1, yi
    return y

def highpass_biquad(x: np.ndarray, sr: int = 16000, fc: float = 100.0, q: float = 0.7071) -> np.ndarray:
    w0 = 2.0 * math.pi * fc / sr
    cosw = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * q)
    b0 = (1.0 + cosw) / 2.0
    b1 = -(1.0 + cosw)
    b2 = (1.0 + cosw) / 2.0
    a0 = 1.0 + alpha
    a1 = -2.0 * cosw
    a2 = 1.0 - alpha
    return biquad_filter(x, b0, b1, b2, a0, a1, a2)

def lowshelf_biquad(x: np.ndarray, sr: int = 16000, fc: float = 250.0, gain_db: float = 14.0, s: float = 1.0) -> np.ndarray:
    A = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * fc / sr
    cosw = math.cos(w0)
    sinw = math.sin(w0)
    alpha = (sinw / 2.0) * math.sqrt((A + 1.0 / A) * (1.0 / s - 1.0) + 2.0)
    sqA = 2.0 * math.sqrt(A) * alpha
    b0 = A * ((A + 1.0) - (A - 1.0) * cosw + sqA)
    b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cosw)
    b2 = A * ((A + 1.0) - (A - 1.0) * cosw - sqA)
    a0 = (A + 1.0) + (A - 1.0) * cosw + sqA
    a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cosw)
    a2 = (A + 1.0) + (A - 1.0) * cosw - sqA
    return biquad_filter(x, b0, b1, b2, a0, a1, a2)

def apply_proximity_effect(x: np.ndarray, sr: int = 16000) -> np.ndarray:
    """Cardioid close-mic at 2-3cm (+14dB bass boost <250Hz) followed by app.js 100Hz single-stage HPF."""
    boosted = lowshelf_biquad(x, sr, fc=250.0, gain_db=14.0)
    after_hp = highpass_biquad(boosted, sr, fc=100.0)
    return np.clip(after_hp, -1.0, 1.0)

def apply_close_mic_clipping_plosives(x: np.ndarray, sr: int = 16000) -> np.ndarray:
    """Proximity boost + 4x overdrive hard clipping at +-1.0 + low-freq plosive bursts (p/b pops)."""
    y = lowshelf_biquad(x, sr, fc=220.0, gain_db=12.0) * 4.0
    # Inject 4 realistic 60ms plosive air-blast pops (80-140Hz damped burst)
    rng = np.random.default_rng(42)
    t_pop = np.arange(int(0.06 * sr)) / sr
    pop = np.sin(2 * math.pi * 95 * t_pop) * np.exp(-t_pop * 45) * 1.4
    for frac in [0.05, 0.28, 0.55, 0.78]:
        idx = int(frac * len(y))
        if idx + len(pop) < len(y):
            y[idx:idx + len(pop)] += pop + rng.normal(0, 0.25, len(pop)) * np.exp(-t_pop * 40)
    y = highpass_biquad(y, sr, fc=100.0)
    return np.clip(y, -1.0, 1.0)

def apply_noise_gate_and_breath(x: np.ndarray, sr: int = 16000) -> np.ndarray:
    """Quiet speech + close-mic breath hiss + exact capture-worklet.js hard-zero noise gate chopping."""
    rng = np.random.default_rng(7)
    y = x * 0.35
    # Add breath noise before speech
    breath_len = int(0.45 * sr)
    breath = rng.normal(0, 0.04, breath_len)
    y = np.concatenate([breath, y])
    # Exact capture-worklet.js noise gate (chunkSize=1024, thresh=0.03, hold=4)
    chunk = 1024
    hold = 0
    out = y.copy()
    for i in range(0, len(out), chunk):
        seg = out[i:i + chunk]
        rms = math.sqrt(float(np.mean(seg ** 2)))
        if rms >= 0.03:
            hold = 4
        elif hold > 0:
            hold -= 1
        else:
            out[i:i + chunk] = 0.0
    return np.clip(out, -1.0, 1.0)

def apply_pitch_speed_shift(x: np.ndarray, factor: float = 1.28) -> np.ndarray:
    """Simulates tense/higher-pitched close-mic speaker voice."""
    n_out = int(len(x) / factor)
    xp = np.arange(len(x), dtype=np.float64)
    xi = np.linspace(0, len(x) - 1, n_out, dtype=np.float64)
    return np.clip(np.interp(xi, xp, x), -1.0, 1.0)

def float_to_int16(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, -1.0, 1.0)
    return (x * 32767.0).astype(np.int16)

# ===================== ACOUSTIC ANALYZER =====================

def compute_mel_profile(x: np.ndarray, sr: int = 24000, n_bands: int = 16) -> np.ndarray:
    n_fft = 1024
    hop = 512
    win = np.hanning(n_fft)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    def hz_to_mel(f): return 2595.0 * np.log10(1.0 + f / 700.0)
    def mel_to_hz(m): return 700.0 * (10.0 ** (m / 2595.0) - 1.0)
    mels = np.linspace(hz_to_mel(80), hz_to_mel(6500), n_bands + 2)
    edges = mel_to_hz(mels)
    fb = np.zeros((n_bands, len(freqs)))
    for b in range(n_bands):
        lo, mid, hi = edges[b], edges[b + 1], edges[b + 2]
        up = (freqs - lo) / max(mid - lo, 1e-6)
        dn = (hi - freqs) / max(hi - mid, 1e-6)
        fb[b] = np.maximum(0.0, np.minimum(up, dn))
    specs = []
    for start in range(0, len(x) - n_fft, hop):
        seg = x[start:start + n_fft]
        if np.sqrt(np.mean(seg ** 2)) < 0.015:
            continue
        pwr = np.abs(np.fft.rfft(seg * win)) ** 2
        specs.append(np.log1p(fb @ pwr))
    if not specs:
        return np.zeros(n_bands)
    return np.mean(specs, axis=0)

def cosine_sim(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na < 1e-9 or nb < 1e-9:
        return 0.0
    return round(float(np.dot(a, b) / (na * nb)), 4)

def analyze_pcm(pcm: np.ndarray, sr: int = 24000) -> dict:
    if len(pcm) < int(0.1 * sr):
        return {"dur_s": 0.0, "f0_med": 0.0, "f0_std": 0.0, "f0_h1": 0.0, "f0_h2": 0.0,
                "centroid": 0.0, "low_high_db": 0.0, "gender": "EMPTY", "mel": np.zeros(16)}
    x = pcm.astype(np.float64) / 32768.0
    frame_len = int(0.040 * sr)
    hop = int(0.015 * sr)
    min_lag = int(sr / 360)
    max_lag = int(sr / 65)
    freqs = np.fft.rfftfreq(frame_len, d=1.0 / sr)
    win = np.hanning(frame_len)
    f0s = []
    centroids = []
    low_e = []
    high_e = []
    low_mask = (freqs >= 80) & (freqs <= 400)
    high_mask = (freqs >= 1000) & (freqs <= 4500)
    for start in range(0, len(x) - frame_len, hop):
        seg = x[start:start + frame_len]
        rms = math.sqrt(float(np.mean(seg ** 2)))
        if rms < 0.015:
            continue
        seg_w = (seg - np.mean(seg)) * win
        mag = np.abs(np.fft.rfft(seg_w))
        ms = float(np.sum(mag))
        if ms > 1e-9:
            centroids.append(float(np.sum(freqs * mag) / ms))
            pwr = mag ** 2
            low_e.append(float(np.sum(pwr[low_mask])))
            high_e.append(float(np.sum(pwr[high_mask])))
        ac = np.correlate(seg_w, seg_w, mode="full")[frame_len - 1:]
        if ac[0] <= 1e-9:
            continue
        ac /= ac[0]
        reg = ac[min_lag:max_lag]
        if len(reg) == 0:
            continue
        pidx = int(np.argmax(reg))
        if reg[pidx] > 0.45:
            f0s.append(sr / (min_lag + pidx))
    if not f0s:
        return {"dur_s": round(len(pcm) / sr, 2), "f0_med": 0.0, "f0_std": 0.0, "f0_h1": 0.0, "f0_h2": 0.0,
                "centroid": 0.0, "low_high_db": 0.0, "gender": "UNVOICED", "mel": compute_mel_profile(x, sr)}
    arr = np.array(f0s)
    med = float(np.median(arr))
    half = len(arr) // 2
    h1 = float(np.median(arr[:half])) if half > 0 else med
    h2 = float(np.median(arr[half:])) if half > 0 else med
    lh_db = 10.0 * math.log10((sum(low_e) + 1e-9) / (sum(high_e) + 1e-9)) if low_e else 0.0
    gender = "MALE" if med < 152 else ("FEMALE" if med > 178 else "MID/AMBIG")
    return {
        "dur_s": round(len(pcm) / sr, 2),
        "f0_med": round(med, 1),
        "f0_std": round(float(np.std(arr)), 1),
        "f0_p10": round(float(np.percentile(arr, 10)), 1),
        "f0_p90": round(float(np.percentile(arr, 90)), 1),
        "f0_h1": round(h1, 1),
        "f0_h2": round(h2, 1),
        "centroid": round(float(np.median(centroids)), 1) if centroids else 0.0,
        "low_high_db": round(lh_db, 1),
        "voiced_n": len(f0s),
        "gender": gender,
        "mel": compute_mel_profile(x, sr),
    }

# ===================== WEBSOCKET STREAMING RUNNER =====================

VOICE_PROFILE_DESC = {
    "Kore": "female voice (Kore), calm, clear, steady broadcast timbre",
    "Charon": "male voice (Charon), deep, resonant, authoritative baritone timbre",
    "Fenrir": "male voice (Fenrir), deep, firm, powerful bass-baritone timbre",
}

def build_app_js_setup(model: str, voice_name: str, echo_target: bool = True,
                       include_sys: bool = True, comp_trigger: int = 16384, comp_target: int = 8192,
                       is_translate_model: bool = True) -> dict:
    gen_cfg = {"responseModalities": ["AUDIO"]}
    if is_translate_model:
        gen_cfg["translationConfig"] = {
            "targetLanguageCode": "en",
            "echoTargetLanguage": echo_target,
        }
    if voice_name and voice_name != "auto":
        gen_cfg["speechConfig"] = {
            "voiceConfig": {
                "prebuiltVoiceConfig": {"voiceName": voice_name}
            }
        }
    setup = {
        "model": model,
        "generationConfig": gen_cfg,
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
    }
    if include_sys:
        if is_translate_model:
            parts = []
            if voice_name and voice_name != "auto":
                desc = VOICE_PROFILE_DESC.get(voice_name, f'prebuilt voice "{voice_name}"')
                parts.append(
                    f"CRITICAL VOICE LOCK: You MUST strictly maintain a single, unchanging {desc} across the entire session. "
                    f"NEVER mimic, clone, or shift your pitch, gender, or vocal timbre toward the input speaker's voice, background noise, or emotional fluctuations."
                )
            parts.append("CADENCE (BALANCED MODE): Translate by meaningful semantic clauses with natural, fluent pacing.")
            setup["systemInstruction"] = {"parts": [{"text": "\n".join(parts)}]}
        else:
            setup["systemInstruction"] = {
                "parts": [{
                    "text": (
                        "You are a strict real-time simultaneous interpreter translating spoken Chinese into natural English. "
                        "ONLY output the English translation of what the speaker says. "
                        "NEVER answer questions, never greet, never add commentary, and never converse. "
                        "Maintain your assigned prebuilt voice consistently regardless of the input speaker's gender, pitch, or audio quality."
                    )
                }]
            }
    if comp_trigger is not None:
        setup["contextWindowCompression"] = {
            "triggerTokens": comp_trigger,
            "slidingWindow": {"targetTokens": comp_target},
        }
    return {"setup": setup}

async def stream_turn(ws, pcm16: np.ndarray, inject_zero_tail: bool = True, realtime_factor: float = 0.70) -> dict:
    """Streams 16kHz Int16 PCM in 3072-sample (192ms) chunks + silence tail and collects model audio."""
    # Cap stimulus to 7.0s for crisp, repeatable multi-turn stress tests
    pcm16 = pcm16[:int(7.0 * 16000)]
    chunk_samples = 3072
    silence_chunk = np.zeros(1280, dtype=np.int16)
    out_audio = bytearray()
    in_txt = []
    out_txt = []
    t_send_start = time.perf_counter()
    t_first_audio = None
    last_audio_ts = None
    sender_done_ts = None
    turn_complete = False
    go_away = False
    resumption_updates = 0
    last_usage = None
    errors = []

    async def sender():
        nonlocal sender_done_ts
        for i in range(0, len(pcm16), chunk_samples):
            seg = pcm16[i:i + chunk_samples]
            b64 = base64.b64encode(seg.tobytes()).decode("ascii")
            await ws.send(json.dumps({
                "realtimeInput": {"audio": {"data": b64, "mimeType": "audio/pcm;rate=16000"}}
            }))
            await asyncio.sleep((len(seg) / 16000.0) * realtime_factor)
        tail_count = 16 if inject_zero_tail else 10
        for _ in range(tail_count):
            b64 = base64.b64encode(silence_chunk.tobytes()).decode("ascii")
            await ws.send(json.dumps({
                "realtimeInput": {"audio": {"data": b64, "mimeType": "audio/pcm;rate=16000"}}
            }))
            await asyncio.sleep(0.08 * realtime_factor)
        sender_done_ts = time.perf_counter()

    async def receiver():
        nonlocal t_first_audio, last_audio_ts, turn_complete, go_away, resumption_updates, last_usage
        while True:
            now = time.perf_counter()
            if sender_done_ts is not None:
                if last_audio_ts is not None and (now - last_audio_ts) > 2.2:
                    break
                if (now - sender_done_ts) > 5.5:
                    break
            if (now - t_send_start) > 22.0:
                break
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=0.6)
            except asyncio.TimeoutError:
                continue
            except websockets.exceptions.ConnectionClosed as e:
                errors.append(f"CLOSED:{e.code}:{e.reason}")
                break
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            if "error" in msg:
                errors.append(str(msg["error"]))
                break
            if "goAway" in msg:
                go_away = True
            if "sessionResumptionUpdate" in msg:
                resumption_updates += 1
            if "usageMetadata" in msg:
                last_usage = msg["usageMetadata"]
            sc = msg.get("serverContent")
            if not sc:
                continue
            mt = sc.get("modelTurn")
            if mt:
                for p in mt.get("parts", []):
                    inl = p.get("inlineData")
                    if inl and inl.get("data"):
                        now_a = time.perf_counter()
                        if t_first_audio is None:
                            t_first_audio = now_a - t_send_start
                        last_audio_ts = now_a
                        out_audio.extend(base64.b64decode(inl["data"]))
            if sc.get("inputTranscription", {}).get("text"):
                in_txt.append(sc["inputTranscription"]["text"])
            if sc.get("outputTranscription", {}).get("text"):
                out_txt.append(sc["outputTranscription"]["text"])
            if sc.get("turnComplete"):
                turn_complete = True
                if sender_done_ts is not None:
                    break

    sender_task = asyncio.create_task(sender())
    recv_task = asyncio.create_task(receiver())
    await sender_task
    await recv_task

    pcm24 = np.frombuffer(bytes(out_audio), dtype=np.int16) if out_audio else np.array([], dtype=np.int16)
    stats = analyze_pcm(pcm24, 24000)
    stats["ttfa_s"] = round(t_first_audio, 2) if t_first_audio is not None else -1.0
    stats["in_txt"] = "".join(in_txt).strip()
    stats["out_txt"] = "".join(out_txt).strip()
    stats["turn_complete"] = turn_complete
    stats["go_away"] = go_away
    stats["resumption_updates"] = resumption_updates
    stats["usage"] = last_usage
    stats["errors"] = errors
    return stats, pcm24

async def run_single_session(label: str, setup_payload: dict, turns: list, save_prefix: str = None):
    print(f"\n--- [{label}] ---")
    results = []
    try:
        async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=12.0, max_size=16 * 1024 * 1024) as ws:
            t0 = time.perf_counter()
            await ws.send(json.dumps(setup_payload))
            raw = await asyncio.wait_for(ws.recv(), timeout=10.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            if "setupComplete" not in msg:
                print(f"  [SETUP FAIL] {msg}")
                return results
            print(f"  Setup OK ({(time.perf_counter()-t0)*1000:.0f}ms)")
            t1_mel = None
            for idx, (t_name, pcm16) in enumerate(turns, 1):
                in_stats = analyze_pcm(pcm16, 16000)
                stats, pcm24 = await stream_turn(ws, pcm16)
                if idx == 1:
                    t1_mel = stats["mel"]
                sim = cosine_sim(t1_mel, stats["mel"]) if t1_mel is not None else 1.0
                if save_prefix and len(pcm24) > 0:
                    save_wav_24k(os.path.join(OUT_DIR, f"{save_prefix}_t{idx}_{t_name}.wav"), pcm24)
                row = {
                    "turn": idx, "name": t_name,
                    "in_f0": in_stats["f0_med"], "in_gender": in_stats["gender"],
                    "out_dur": stats["dur_s"], "out_f0": stats["f0_med"],
                    "out_f0_std": stats["f0_std"], "out_h1": stats["f0_h1"], "out_h2": stats["f0_h2"],
                    "out_centroid": stats["centroid"], "out_lh_db": stats["low_high_db"],
                    "out_gender": stats["gender"], "mel_sim_t1": sim,
                    "ttfa_s": stats["ttfa_s"], "out_txt": stats["out_txt"][:90],
                    "turn_complete": stats["turn_complete"],
                    "resumption_updates": stats["resumption_updates"],
                    "usage": stats["usage"],
                    "errors": stats["errors"],
                }
                results.append(row)
                tok = (stats["usage"] or {}).get("totalTokenCount", "-")
                print(
                    f"  T{idx} ({t_name:16s}) | IN F0={in_stats['f0_med']:5.1f}Hz ({in_stats['gender']:6s}) "
                    f"=> OUT F0={stats['f0_med']:5.1f}Hz [h1={stats['f0_h1']:5.1f}/h2={stats['f0_h2']:5.1f}, std={stats['f0_std']:4.1f}] "
                    f"({stats['gender']:9s}) | Cent={stats['centroid']:5.0f}Hz | MelSim={sim:.3f} | TTFA={stats['ttfa_s']:.2f}s | dur={stats['dur_s']:.2f}s | tc={stats['turn_complete']} | tok={tok}"
                )
                if stats["out_txt"]:
                    print(f"       OUT_TXT: {stats['out_txt'][:110]}")
                if stats["errors"]:
                    print(f"       ERRORS:  {stats['errors']}")
    except websockets.exceptions.ConnectionClosed as e:
        print(f"  [SESSION CLOSED] code={e.code}, reason={e.reason!r}")
    except Exception as e:
        print(f"  [SESSION ERR] {type(e).__name__}: {e}")
    return results

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    only = set(sys.argv[1].split(",")) if len(sys.argv) > 1 else {"1", "2", "3", "4"}
    tag = "_".join(sorted(only))
    # Load stimuli
    m_s1 = load_wav_16k(os.path.join(STIM_DIR, "male_s1.wav"))
    m_s2 = load_wav_16k(os.path.join(STIM_DIR, "male_s2.wav"))
    m_s3 = load_wav_16k(os.path.join(STIM_DIR, "male_s3.wav"))
    f_s1 = load_wav_16k(os.path.join(STIM_DIR, "female_s1.wav"))
    f_s2 = load_wav_16k(os.path.join(STIM_DIR, "female_s2.wav"))
    f_s3 = load_wav_16k(os.path.join(STIM_DIR, "female_s3.wav"))

    all_report = {}

    # =========================================================================
    # EXP 1: Does gemini-3.5-live-translate-preview IGNORE voiceName & VoiceLock?
    # =========================================================================
    m_model = "models/gemini-3.5-live-translate-preview"
    if "1" in only:
        print("\n" + "=" * 85)
        print("EXP 1: VOICE LOCK vs ZERO-SHOT VOICE CLONING MATRIX (gemini-3.5-live-translate-preview)")
        print("=" * 85)
        all_report["exp1_male_in_kore"] = await run_single_session(
            "1A: Male IN -> voiceName='Kore'(Female) + app.js VoiceLock + echo=True",
            build_app_js_setup(m_model, "Kore", echo_target=True, include_sys=True),
            [("male_clean_s1", float_to_int16(m_s1))], "exp1A"
        )
        all_report["exp1_male_in_charon"] = await run_single_session(
            "1B: Male IN -> voiceName='Charon'(Male) + app.js VoiceLock + echo=True",
            build_app_js_setup(m_model, "Charon", echo_target=True, include_sys=True),
            [("male_clean_s1", float_to_int16(m_s1))], "exp1B"
        )
        all_report["exp1_male_in_auto"] = await run_single_session(
            "1C: Male IN -> voiceName='auto'(No speechConfig, No SysInst) + echo=False",
            build_app_js_setup(m_model, "auto", echo_target=False, include_sys=False),
            [("male_clean_s1", float_to_int16(m_s1))], "exp1C"
        )
        all_report["exp1_female_in_charon"] = await run_single_session(
            "1D: Female IN -> voiceName='Charon'(Deep Male) + app.js VoiceLock + echo=True",
            build_app_js_setup(m_model, "Charon", echo_target=True, include_sys=True),
            [("female_clean_s1", float_to_int16(f_s1))], "exp1D"
        )
        all_report["exp1_female_in_kore"] = await run_single_session(
            "1E: Female IN -> voiceName='Kore'(Female) + app.js VoiceLock + echo=True",
            build_app_js_setup(m_model, "Kore", echo_target=True, include_sys=True),
            [("female_clean_s1", float_to_int16(f_s1))], "exp1E"
        )
        all_report["exp1_female_in_invalid"] = await run_single_session(
            "1F: Female IN -> voiceName='NONEXISTENT_VOICE_999' (runtime inference test)",
            build_app_js_setup(m_model, "NONEXISTENT_VOICE_999", echo_target=True, include_sys=False),
            [("female_clean_s1", float_to_int16(f_s1))], "exp1F"
        )

    # =========================================================================
    # EXP 2: Close-Mic Directional Microphone Acoustic Stress (Continuous Session)
    # =========================================================================
    if "2" in only:
        print("\n" + "=" * 85)
        print("EXP 2: CLOSE-MIC ACOUSTIC DISTORTIONS -> VOICE DRIFT (gemini-3.5-live-translate-preview)")
        print("=" * 85)

        close_mic_turns_male = [
            ("clean_baseline", float_to_int16(m_s1)),
            ("proximity_14dB", float_to_int16(apply_proximity_effect(m_s2))),
            ("clip4x_plosives", float_to_int16(apply_close_mic_clipping_plosives(m_s3))),
            ("quiet_gate_chop", float_to_int16(apply_noise_gate_and_breath(m_s1))),
            ("tense_highpitch", float_to_int16(apply_pitch_speed_shift(m_s2, 1.30))),
            ("clean_return", float_to_int16(m_s3)),
        ]
        all_report["exp2_male_closemic"] = await run_single_session(
            "2A: SAME Male Speaker w/ Close-Mic Stress (app.js exact setup: Kore + echo=True)",
            build_app_js_setup(m_model, "Kore", echo_target=True, include_sys=True),
            close_mic_turns_male, "exp2A"
        )

        close_mic_turns_female = [
            ("clean_baseline", float_to_int16(f_s1)),
            ("proximity_14dB", float_to_int16(apply_proximity_effect(f_s2))),
            ("clip4x_plosives", float_to_int16(apply_close_mic_clipping_plosives(f_s3))),
            ("quiet_gate_chop", float_to_int16(apply_noise_gate_and_breath(f_s1))),
            ("lower_pitch", float_to_int16(apply_pitch_speed_shift(f_s2, 0.78))),
            ("clean_return", float_to_int16(f_s3)),
        ]
        all_report["exp2_female_closemic"] = await run_single_session(
            "2B: SAME Female Speaker w/ Close-Mic Stress (app.js exact setup: Kore + echo=True)",
            build_app_js_setup(m_model, "Kore", echo_target=True, include_sys=True),
            close_mic_turns_female, "exp2B"
        )

    # =========================================================================
    # EXP 3: contextWindowCompression Aggressive Trigger + Speaker Switch
    # =========================================================================
    if "3" in only:
        print("\n" + "=" * 85)
        print("EXP 3: CONTEXT WINDOW COMPRESSION TRIGGER TEST (trigger=1500, target=500)")
        print("=" * 85)
        comp_turns = [
            ("male_t1", float_to_int16(m_s1)),
            ("male_t2", float_to_int16(m_s2)),
            ("male_t3", float_to_int16(m_s3)),
            ("male_t4", float_to_int16(m_s1)),
            ("male_t5_postcomp", float_to_int16(m_s2)),
        ]
        all_report["exp3_compression_low"] = await run_single_session(
            "3A: gemini-3.5-live-translate-preview w/ Aggressive Compression (1500/500)",
            build_app_js_setup(m_model, "Kore", echo_target=True, include_sys=True, comp_trigger=1500, comp_target=500),
            comp_turns, "exp3A"
        )
        all_report["exp3_no_compression"] = await run_single_session(
            "3B: gemini-3.5-live-translate-preview w/ NO Compression",
            build_app_js_setup(m_model, "Kore", echo_target=True, include_sys=True, comp_trigger=None, comp_target=None),
            comp_turns[:3], "exp3B"
        )

    # =========================================================================
    # EXP 4: ALTERNATIVE LIVE MODELS COMPARISON (TRUE VOICE LOCK BENCHMARK!)
    # =========================================================================
    if "4" in only:
        print("\n" + "=" * 85)
        print("EXP 4: ALTERNATIVE GEMINI LIVE MODELS VOICE-LOCK BENCHMARK")
        print("=" * 85)
        alt_turns_kore = [
            ("male_clean", float_to_int16(m_s1)),
            ("male_clip4x", float_to_int16(apply_close_mic_clipping_plosives(m_s3))),
            ("female_clean", float_to_int16(f_s2)),
        ]
        alt_turns_charon = [
            ("female_clean", float_to_int16(f_s1)),
            ("male_clip4x", float_to_int16(apply_close_mic_clipping_plosives(m_s3))),
        ]
        for alt_model, short in [
            ("models/gemini-3.1-flash-live-preview", "g31_flash_live"),
            ("models/gemini-2.5-flash-native-audio-latest", "g25_native_audio"),
            ("models/gemini-3.8-live", "g38_live"),
        ]:
            all_report[f"exp4_{short}_kore"] = await run_single_session(
                f"4-{short}: voiceName='Kore'(Female) <- Male Clean / Male Clipped / Female Clean",
                build_app_js_setup(alt_model, "Kore", include_sys=True, is_translate_model=False),
                alt_turns_kore, f"exp4_{short}_kore"
            )
            all_report[f"exp4_{short}_charon"] = await run_single_session(
                f"4-{short}: voiceName='Charon'(Male) <- Female Clean / Male Clipped",
                build_app_js_setup(alt_model, "Charon", include_sys=True, is_translate_model=False),
                alt_turns_charon, f"exp4_{short}_charon"
            )

    out_json = os.path.join(OUT_DIR, f"stress_report_{tag}.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(all_report, f, ensure_ascii=False, indent=2)
    print(f"\nSaved full JSON report to {out_json}")

if __name__ == "__main__":
    asyncio.run(main())
