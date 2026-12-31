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
from run_voice_drift_tests import load_wav_16k, float_to_int16, analyze_pcm

async def probe_setup(label, payload):
    try:
        t0 = time.perf_counter()
        async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0) as ws:
            await ws.send(json.dumps(payload))
            raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            print(f"  [PASS] {label} ({(time.perf_counter()-t0)*1000:.0f}ms) -> {msg}")
            return True
    except websockets.exceptions.ConnectionClosed as e:
        print(f"  [CLOSED] {label} -> code={e.code}, reason={e.reason!r}")
        return False
    except Exception as e:
        print(f"  [ERR] {label} -> {type(e).__name__}: {e}")
        return False

async def test_turn(label, payload, pcm16):
    print(f"\n--- Live Turn Test: {label} ---")
    pcm16 = pcm16[:int(4.5 * 16000)]  # 4.5s clean Chinese male sentence
    out_audio = bytearray()
    out_txt = []
    handles = []
    t_send_start = None
    t_send_end = None
    t_first_audio = None
    turn_complete = False
    last_audio = None

    try:
        async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0, max_size=16 * 1024 * 1024) as ws:
            await ws.send(json.dumps(payload))
            setup_resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=8.0))
            assert "setupComplete" in setup_resp, f"Bad setup: {setup_resp}"
            t_send_start = time.perf_counter()

            async def sender():
                nonlocal t_send_end
                for i in range(0, len(pcm16), 2048):  # 128ms chunks
                    b64 = base64.b64encode(pcm16[i:i+2048].tobytes()).decode("ascii")
                    await ws.send(json.dumps({"realtimeInput": {"audio": {"data": b64, "mimeType": "audio/pcm;rate=16000"}}}))
                    await asyncio.sleep(0.115)
                t_send_end = time.perf_counter()
                sil = base64.b64encode(np.zeros(1024, dtype=np.int16).tobytes()).decode("ascii")
                for _ in range(18):  # ~1.15s trailing silence
                    await ws.send(json.dumps({"realtimeInput": {"audio": {"data": sil, "mimeType": "audio/pcm;rate=16000"}}}))
                    await asyncio.sleep(0.064)

            async def receiver():
                nonlocal t_first_audio, last_audio, turn_complete
                while True:
                    now = time.perf_counter()
                    if t_send_end is not None:
                        if turn_complete:
                            break
                        if last_audio is not None and (now - last_audio) > 2.0:
                            break
                        if (now - t_send_end) > 6.5:
                            break
                    if (now - t_send_start) > 18.0:
                        break
                    try:
                        raw = await asyncio.wait_for(ws.recv(), timeout=0.4)
                    except asyncio.TimeoutError:
                        continue
                    except websockets.exceptions.ConnectionClosed as e:
                        print(f"  [CLOSED mid-turn] code={e.code} reason={e.reason!r}")
                        break
                    m = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
                    if "sessionResumptionUpdate" in m:
                        handles.append(m["sessionResumptionUpdate"])
                    sc = m.get("serverContent", {})
                    if sc.get("modelTurn"):
                        for p in sc["modelTurn"].get("parts", []):
                            d = p.get("inlineData", {}).get("data")
                            if d:
                                if t_first_audio is None:
                                    t_first_audio = time.perf_counter()
                                last_audio = time.perf_counter()
                                out_audio.extend(base64.b64decode(d))
                    if sc.get("outputTranscription", {}).get("text"):
                        out_txt.append(sc["outputTranscription"]["text"])
                    if sc.get("turnComplete"):
                        turn_complete = True

            await asyncio.gather(sender(), receiver())
            pcm24 = np.frombuffer(bytes(out_audio), dtype=np.int16) if out_audio else np.array([], dtype=np.int16)
            st = analyze_pcm(pcm24, 24000)
            ttfa_from_start = round(t_first_audio - t_send_start, 2) if t_first_audio else -1
            ttfa_after_eos = round(t_first_audio - t_send_end, 2) if (t_first_audio and t_send_end) else -1
            usable_handles = [h for h in handles if h.get("newHandle")]
            print(f"  RESULT: F0={st['f0_med']}Hz ({st['gender']}), dur={st['dur_s']}s, TTFA_start={ttfa_from_start}s, TTFA_after_EOS={ttfa_after_eos}s, tc={turn_complete}, handles={len(usable_handles)}")
            print(f"  OUT_TXT: {''.join(out_txt).strip()[:120]}")
            return usable_handles[-1]["newHandle"] if usable_handles else None
    except Exception as e:
        print(f"  [ERR] {type(e).__name__}: {e}")
        return None

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    m_s1 = float_to_int16(load_wav_16k(os.path.join(STIM_DIR, "male_s1.wav")))

    print("=== 1. Schema Handshake Probes for gemini-3.8-live & gemini-3.5-live-translate-preview ===")

    # Exact proposed fixed_voice setup (gemini-3.8-live)
    setup_38_vad = {
        "setup": {
            "model": "models/gemini-3.8-live",
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {
                        "prebuiltVoiceConfig": {"voiceName": "Kore"}
                    }
                },
            },
            "systemInstruction": {
                "parts": [{
                    "text": (
                        "You are a strict real-time simultaneous interpreter translating incoming speech into natural English. "
                        "ONLY output the translated speech. NEVER converse, answer questions, greet, or add commentary. "
                        "Maintain your assigned prebuilt voice consistently regardless of the input speaker's gender, pitch, or audio quality."
                    )
                }]
            },
            "realtimeInputConfig": {
                "automaticActivityDetection": {
                    "disabled": False,
                    "startOfSpeechSensitivity": "START_SENSITIVITY_HIGH",
                    "endOfSpeechSensitivity": "END_SENSITIVITY_HIGH",
                    "prefixPaddingMs": 120,
                    "silenceDurationMs": 350,
                }
            },
            "contextWindowCompression": {
                "triggerTokens": 16384,
                "slidingWindow": {"targetTokens": 8192},
            },
            "sessionResumption": {},
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
        }
    }
    await probe_setup("3.8-live FULL setup (AAD 350ms + sessionResumption + compression + Kore)", setup_38_vad)

    # Fallback check on gemini-3.1-flash-live-preview with same setup
    setup_31_vad = json.loads(json.dumps(setup_38_vad))
    setup_31_vad["setup"]["model"] = "models/gemini-3.1-flash-live-preview"
    await probe_setup("3.1-flash-live FULL setup (AAD 350ms + sessionResumption + compression + Kore)", setup_31_vad)

    # Exact proposed ultra_low_latency setup (gemini-3.5-live-translate-preview)
    setup_35_clean = {
        "setup": {
            "model": "models/gemini-3.5-live-translate-preview",
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "translationConfig": {
                    "targetLanguageCode": "en",
                    "echoTargetLanguage": False,
                },
            },
            "contextWindowCompression": {
                "triggerTokens": 16384,
                "slidingWindow": {"targetTokens": 8192},
            },
            "sessionResumption": {},
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
        }
    }
    await probe_setup("3.5-live-translate CLEAN setup (echo=False + sessionResumption + NO speechConfig)", setup_35_clean)

    # Test if 3.5-live-translate also accepts realtimeInputConfig or rejects it
    setup_35_aad = json.loads(json.dumps(setup_35_clean))
    setup_35_aad["setup"]["realtimeInputConfig"] = {
        "automaticActivityDetection": {
            "endOfSpeechSensitivity": "END_SENSITIVITY_HIGH",
            "silenceDurationMs": 350,
        }
    }
    await probe_setup("3.5-live-translate + realtimeInputConfig.automaticActivityDetection", setup_35_aad)

    # Live Turn + Resumption Handle Test on gemini-3.8-live with AAD 350ms
    h38 = await test_turn("3.8-live (Kore + AAD 350ms) <- Male Chinese 4.5s", setup_38_vad, m_s1)
    if h38:
        setup_38_resume = json.loads(json.dumps(setup_38_vad))
        setup_38_resume["setup"]["sessionResumption"] = {"handle": h38}
        await probe_setup("3.8-live RESUME with captured handle", setup_38_resume)

    # Live Turn + Resumption Handle Test on gemini-3.5-live-translate-preview
    h35 = await test_turn("3.5-live-translate (echo=False, no speechConfig) <- Male Chinese 4.5s", setup_35_clean, m_s1)
    if h35:
        setup_35_resume = json.loads(json.dumps(setup_35_clean))
        setup_35_resume["setup"]["sessionResumption"] = {"handle": h35}
        await probe_setup("3.5-live-translate RESUME with captured handle", setup_35_resume)

if __name__ == "__main__":
    asyncio.run(main())
