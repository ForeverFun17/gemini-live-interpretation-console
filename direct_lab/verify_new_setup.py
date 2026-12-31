import asyncio
import json
import os
import sys
import time
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)

API_KEY = os.environ.get("GEMINI_API_KEY", "")
MODEL = os.environ.get("GEMINI_MODEL", "models/gemini-3.5-live-translate-preview")
TUNNEL_DOMAIN = os.environ.get("PROXY_DOMAIN", "your-proxy.example.com")
WS_URL = f"wss://{TUNNEL_DOMAIN}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

NEW_SETUP_PAYLOAD = {
    "setup": {
        "model": MODEL,
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "translationConfig": {
                "targetLanguageCode": "en",
                "echoTargetLanguage": True,
            },
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": {
                        "voiceName": "Kore",
                    }
                }
            },
        },
        "systemInstruction": {
            "parts": [
                {
                    "text": (
                        "CRITICAL VOICE LOCK: You MUST strictly maintain a single, unchanging female voice (Kore), calm, clear, steady broadcast timbre across the entire session. "
                        "NEVER mimic, clone, or shift your pitch, gender, or vocal timbre toward the input speaker's voice, background noise, or emotional fluctuations.\n"
                        "SENTENCE COMPLETENESS (COMPLETE MODE): Wait until you hear a complete grammatical clause or full sentence idea before emitting translated speech, so that long complex sentences are translated smoothly as a whole without choppy mid-phrase breaks."
                    )
                }
            ]
        },
        "contextWindowCompression": {
            "triggerTokens": 16384,
            "slidingWindow": {"targetTokens": 8192},
        },
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
    }
}

async def verify_new_setup():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("🔬 正在通过反向代理隧道验证新版 buildSetup()...")
    t0 = time.perf_counter()
    async with websockets.connect(WS_URL, proxy=None, open_timeout=8.0) as ws:
        await ws.send(json.dumps(NEW_SETUP_PAYLOAD))
        raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
        msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
        print(f"✅ 握手响应 ({(time.perf_counter()-t0)*1000:.0f} ms): {msg}")
        assert "setupComplete" in msg

if __name__ == "__main__":
    asyncio.run(verify_new_setup())
