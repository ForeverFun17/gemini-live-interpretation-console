import asyncio
import base64
import json
import os
import sys
import wave
import httpx
import numpy as np
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

API_KEY = os.environ.get("GEMINI_API_KEY", "")
PROXY = os.environ.get("UPSTREAM_PROXY", "").strip() or None
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stimuli")
os.makedirs(OUT_DIR, exist_ok=True)

SENTENCES = [
    ("s1", "各位朋友大家好，欢迎来到今天的现场国际会议，我们将共同探讨人工智能与声学工程的未来发展。"),
    ("s2", "请大家保持安静，现在进入主题演讲环节，演讲者将分享关于跨语言实时同声传译系统的最新实践经验。"),
    ("s3", "在嘈杂的会议厅环境中，指向性麦克风贴近嘴部说话会产生明显的低频增强效应和爆破音削波失真。"),
    ("s4", "希望今天的分享能够给各位带来启发，让我们以热烈的掌声欢迎下一位嘉宾上台发言。"),
]

def resample_24k_to_16k(pcm24: np.ndarray) -> np.ndarray:
    # Simple linear resample 24000 -> 16000 (ratio 1.5)
    n_out = int(len(pcm24) * 16000 / 24000)
    xp = np.arange(len(pcm24), dtype=np.float64)
    x = np.linspace(0, len(pcm24) - 1, n_out, dtype=np.float64)
    out = np.interp(x, xp, pcm24.astype(np.float64))
    return np.clip(out, -32768, 32767).astype(np.int16)

def estimate_f0_hz(pcm: np.ndarray, sr: int = 16000) -> dict:
    """Autocorrelation pitch tracker returning median F0, IQR, and spectral centroid."""
    x = pcm.astype(np.float64) / 32768.0
    frame_len = int(0.040 * sr)  # 40ms
    hop = int(0.015 * sr)        # 15ms
    min_lag = int(sr / 360)      # 360 Hz max
    max_lag = int(sr / 65)       # 65 Hz min
    f0s = []
    centroids = []
    freqs = np.fft.rfftfreq(frame_len, d=1.0 / sr)
    win = np.hanning(frame_len)
    for start in range(0, len(x) - frame_len, hop):
        seg = x[start:start + frame_len]
        rms = np.sqrt(np.mean(seg ** 2))
        if rms < 0.015:
            continue
        seg_w = (seg - np.mean(seg)) * win
        # Spectral centroid
        mag = np.abs(np.fft.rfft(seg_w))
        mag_sum = np.sum(mag)
        if mag_sum > 1e-9:
            centroids.append(float(np.sum(freqs * mag) / mag_sum))
        # Normalized autocorrelation for F0
        ac = np.correlate(seg_w, seg_w, mode="full")[frame_len - 1:]
        if ac[0] <= 1e-9:
            continue
        ac /= ac[0]
        region = ac[min_lag:max_lag]
        if len(region) == 0:
            continue
        peak_idx = int(np.argmax(region))
        peak_val = float(region[peak_idx])
        if peak_val > 0.45:
            f0 = sr / (min_lag + peak_idx)
            f0s.append(f0)
    if not f0s:
        return {"f0_median": 0.0, "f0_iqr": 0.0, "f0_p10": 0.0, "f0_p90": 0.0, "centroid_hz": 0.0, "voiced_frames": 0}
    arr = np.array(f0s)
    return {
        "f0_median": round(float(np.median(arr)), 1),
        "f0_iqr": round(float(np.percentile(arr, 75) - np.percentile(arr, 25)), 1),
        "f0_p10": round(float(np.percentile(arr, 10)), 1),
        "f0_p90": round(float(np.percentile(arr, 90)), 1),
        "centroid_hz": round(float(np.median(centroids)) if centroids else 0.0, 1),
        "voiced_frames": len(f0s),
    }

async def synthesize_tts(client: httpx.AsyncClient, text: str, voice_name: str, out_wav: str):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key={API_KEY}"
    payload = {
        "contents": [{"parts": [{"text": f"用清晰、稳定、自然的普通话朗读以下句子：{text}"}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": {"voiceName": voice_name}
                }
            }
        }
    }
    r = await client.post(url, json=payload)
    r.raise_for_status()
    data = r.json()
    b64 = data["candidates"][0]["content"]["parts"][0]["inlineData"]["data"]
    raw24 = np.frombuffer(base64.b64decode(b64), dtype=np.int16)
    pcm16 = resample_24k_to_16k(raw24)
    with wave.open(out_wav, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm16.tobytes())
    stats = estimate_f0_hz(pcm16, 16000)
    print(f"  Generated {os.path.basename(out_wav)}: dur={len(pcm16)/16000:.2f}s, {stats}")

async def probe_invalid_voice_across_models():
    print("\n=== Probing NONEXISTENT_VOICE_999 across Live Models ===")
    ws_url = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"
    models = [
        "models/gemini-3.5-live-translate-preview",
        "models/gemini-3.1-flash-live-preview",
        "models/gemini-2.5-flash-native-audio-latest",
        "models/gemini-3.8-live",
    ]
    for m in models:
        gen_cfg = {
            "responseModalities": ["AUDIO"],
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "NONEXISTENT_VOICE_999"}}},
        }
        if "translate" in m:
            gen_cfg["translationConfig"] = {"targetLanguageCode": "en", "echoTargetLanguage": True}
        payload = {"setup": {"model": m, "generationConfig": gen_cfg}}
        try:
            async with websockets.connect(ws_url, proxy=PROXY, open_timeout=10.0) as ws:
                await ws.send(json.dumps(payload))
                raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
                msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
                print(f"  [ACCEPTED INVALID VOICE] {m} -> {msg}")
        except websockets.exceptions.ConnectionClosed as e:
            print(f"  [REJECTED INVALID VOICE] {m} -> code={e.code}, reason={e.reason!r}")
        except Exception as e:
            print(f"  [ERR] {m} -> {type(e).__name__}: {e}")

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    await probe_invalid_voice_across_models()
    print("\n=== Generating Realistic Chinese Male (Charon) & Female (Kore) Stimuli ===")
    async with httpx.AsyncClient(proxy=PROXY, timeout=45.0) as client:
        for sid, text in SENTENCES:
            m_path = os.path.join(OUT_DIR, f"male_{sid}.wav")
            if not os.path.exists(m_path):
                await synthesize_tts(client, text, "Charon", m_path)
            f_path = os.path.join(OUT_DIR, f"female_{sid}.wav")
            if not os.path.exists(f_path):
                await synthesize_tts(client, text, "Kore", f_path)

if __name__ == "__main__":
    asyncio.run(main())
