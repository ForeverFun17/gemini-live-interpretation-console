import asyncio
import base64
import json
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

sys.path.insert(0, os.path.dirname(__file__))
from run_voice_drift_tests import load_wav_16k, float_to_int16, analyze_pcm, cosine_sim, apply_close_mic_clipping_plosives

async def stream_and_capture(ws, pcm16: np.ndarray):
    pcm16 = pcm16[:int(5.5 * 16000)]
    out_audio = bytearray()
    in_txt, out_txt = [], []
    handles = []
    t0 = time.perf_counter()
    last_audio = None
    sender_done = None

    async def sender():
        nonlocal sender_done
        for i in range(0, len(pcm16), 3072):
            b64 = base64.b64encode(pcm16[i:i+3072].tobytes()).decode("ascii")
            await ws.send(json.dumps({"realtimeInput": {"audio": {"data": b64, "mimeType": "audio/pcm;rate=16000"}}}))
            await asyncio.sleep(0.13)
        sil = base64.b64encode(np.zeros(1280, dtype=np.int16).tobytes()).decode("ascii")
        for _ in range(14):
            await ws.send(json.dumps({"realtimeInput": {"audio": {"data": sil, "mimeType": "audio/pcm;rate=16000"}}}))
            await asyncio.sleep(0.055)
        sender_done = time.perf_counter()

    async def receiver():
        nonlocal last_audio
        while True:
            now = time.perf_counter()
            if sender_done is not None:
                if last_audio is not None and now - last_audio > 2.0:
                    break
                if now - sender_done > 4.5:
                    break
            if now - t0 > 18.0:
                break
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=0.5)
            except asyncio.TimeoutError:
                continue
            except websockets.exceptions.ConnectionClosed:
                break
            m = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            if "sessionResumptionUpdate" in m:
                handles.append(m["sessionResumptionUpdate"])
            sc = m.get("serverContent", {})
            if sc.get("modelTurn"):
                for p in sc["modelTurn"].get("parts", []):
                    d = p.get("inlineData", {}).get("data")
                    if d:
                        last_audio = time.perf_counter()
                        out_audio.extend(base64.b64decode(d))
            if sc.get("inputTranscription", {}).get("text"):
                in_txt.append(sc["inputTranscription"]["text"])
            if sc.get("outputTranscription", {}).get("text"):
                out_txt.append(sc["outputTranscription"]["text"])

    await asyncio.gather(sender(), receiver())
    pcm24 = np.frombuffer(bytes(out_audio), dtype=np.int16) if out_audio else np.array([], dtype=np.int16)
    st = analyze_pcm(pcm24, 24000)
    st["in_txt"] = "".join(in_txt).strip()
    st["out_txt"] = "".join(out_txt).strip()
    st["handles"] = handles
    return st, pcm24

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    m_s1 = load_wav_16k(os.path.join(STIM_DIR, "male_s1.wav"))
    m_s2 = load_wav_16k(os.path.join(STIM_DIR, "male_s2.wav"))
    model = "models/gemini-3.5-live-translate-preview"

    print("=== EXP 5A: Noise/Breath + echoTargetLanguage=True vs False ===")
    # Pure close-mic breath + low rumble (no speech) + short English phrase? Let's test rumble+breath noise only first!
    rng = np.random.default_rng(99)
    t = np.arange(int(3.5 * 16000)) / 16000.0
    rumble_breath = np.sin(2 * np.pi * 110 * t) * 0.12 + rng.normal(0, 0.08, len(t))
    rumble_pcm = float_to_int16(rumble_breath)

    for echo_flag in [True, False]:
        setup = {
            "setup": {
                "model": model,
                "generationConfig": {
                    "responseModalities": ["AUDIO"],
                    "translationConfig": {"targetLanguageCode": "en", "echoTargetLanguage": echo_flag},
                    "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Kore"}}},
                },
                "inputAudioTranscription": {},
                "outputAudioTranscription": {},
            }
        }
        async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0) as ws:
            await ws.send(json.dumps(setup))
            await ws.recv()
            st, _ = await stream_and_capture(ws, rumble_pcm)
            print(f"  Rumble+Breath (echo={echo_flag}): out_dur={st['dur_s']}s, out_f0={st['f0_med']}Hz, out_txt={st['out_txt']!r}, in_txt={st['in_txt']!r}")

    print("\n=== EXP 5B: Reconnect WITHOUT vs WITH sessionResumption handle ===")
    setup_base = {
        "setup": {
            "model": model,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "translationConfig": {"targetLanguageCode": "en", "echoTargetLanguage": False},
                "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Kore"}}},
            },
            "sessionResumption": {},
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
        }
    }
    saved_handle = None
    t1_mel = None
    async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0) as ws:
        await ws.send(json.dumps(setup_base))
        raw = await ws.recv()
        print("  Session 1 setup resp:", raw[:120])
        st1, _ = await stream_and_capture(ws, float_to_int16(m_s1))
        t1_mel = st1["mel"]
        print(f"  Session 1 T1: F0={st1['f0_med']}Hz ({st1['gender']}), Cent={st1['centroid']}Hz, handles_count={len(st1['handles'])}")
        for h in reversed(st1["handles"]):
            if h.get("newHandle"):
                saved_handle = h["newHandle"]
                print(f"  Captured handle (resumable={h.get('resumable')}): {saved_handle[:32]}...")
                break

    # Reconnect WITHOUT handle (app.js current behavior)
    async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0) as ws:
        await ws.send(json.dumps(setup_base))
        await ws.recv()
        st2, _ = await stream_and_capture(ws, float_to_int16(m_s2))
        print(f"  Reconnect NO-HANDLE (app.js): F0={st2['f0_med']}Hz ({st2['gender']}), Cent={st2['centroid']}Hz, MelSim_vs_S1={cosine_sim(t1_mel, st2['mel'])}")

    # Reconnect WITH handle
    if saved_handle:
        setup_resume = json.loads(json.dumps(setup_base))
        setup_resume["setup"]["sessionResumption"] = {"handle": saved_handle}
        try:
            async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0) as ws:
                await ws.send(json.dumps(setup_resume))
                raw = await ws.recv()
                print("  Reconnect WITH-HANDLE setup resp:", raw[:120])
                st3, _ = await stream_and_capture(ws, float_to_int16(m_s2))
                print(f"  Reconnect WITH-HANDLE: F0={st3['f0_med']}Hz ({st3['gender']}), Cent={st3['centroid']}Hz, MelSim_vs_S1={cosine_sim(t1_mel, st3['mel'])}")
        except Exception as e:
            print(f"  Reconnect WITH-HANDLE failed: {type(e).__name__}: {e}")

if __name__ == "__main__":
    asyncio.run(main())
