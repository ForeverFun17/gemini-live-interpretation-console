import asyncio
import json
import os
import sys
import httpx
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

API_KEY = os.environ.get("GEMINI_API_KEY", "")
PROXY = os.environ.get("UPSTREAM_PROXY", "").strip() or None
DIRECT_WS = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

async def list_models():
    print("=== 1. Listing Gemini Live / Audio / Translate Models ===")
    async with httpx.AsyncClient(proxy=PROXY, timeout=15.0) as client:
        r = await client.get(f"https://generativelanguage.googleapis.com/v1beta/models?key={API_KEY}&pageSize=100")
        data = r.json()
        models = data.get("models", [])
        print(f"Total models returned: {len(models)}")
        for m in models:
            name = m.get("name", "")
            methods = m.get("supportedGenerationMethods", [])
            if "bidiGenerateContent" in methods or "live" in name.lower() or "audio" in name.lower() or "tts" in name.lower() or "translate" in name.lower():
                print(f"  - {name} | methods={methods} | desc={m.get('description', '')[:100]}")

async def test_setup(label, payload):
    try:
        async with websockets.connect(DIRECT_WS, proxy=PROXY, open_timeout=10.0) as ws:
            await ws.send(json.dumps(payload))
            raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            print(f"  [PASS] {label} -> {msg}")
    except websockets.exceptions.ConnectionClosed as e:
        print(f"  [CLOSED] {label} -> code={e.code}, reason={e.reason!r}")
    except Exception as e:
        print(f"  [ERR] {label} -> {type(e).__name__}: {e}")

async def probe_schemas():
    print("\n=== 2. Schema Validation Probes on gemini-3.5-live-translate-preview ===")
    model = "models/gemini-3.5-live-translate-preview"

    # Case A: Current app.js setup (translationConfig inside generationConfig, Kore)
    await test_setup("A: app.js exact setup (Kore, translationConfig in generationConfig)", {
        "setup": {
            "model": model,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "translationConfig": {"targetLanguageCode": "en", "echoTargetLanguage": True},
                "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Kore"}}},
            },
            "systemInstruction": {"parts": [{"text": "Speak only as Kore."}]},
            "contextWindowCompression": {"triggerTokens": 16384, "slidingWindow": {"targetTokens": 8192}},
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
        }
    })

    # Case B: INVALID voiceName in generationConfig.speechConfig
    await test_setup("B: INVALID voiceName='NONEXISTENT_VOICE_999' in generationConfig.speechConfig", {
        "setup": {
            "model": model,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "translationConfig": {"targetLanguageCode": "en", "echoTargetLanguage": True},
                "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "NONEXISTENT_VOICE_999"}}},
            },
        }
    })

    # Case C: translationConfig at top-level setup (not inside generationConfig)
    await test_setup("C: translationConfig at top-level setup", {
        "setup": {
            "model": model,
            "generationConfig": {"responseModalities": ["AUDIO"]},
            "translationConfig": {"targetLanguageCode": "en", "echoTargetLanguage": False},
        }
    })

    # Case D: INVALID field in translationConfig inside generationConfig
    await test_setup("D: INVALID field in generationConfig.translationConfig", {
        "setup": {
            "model": model,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "translationConfig": {"targetLanguageCode": "en", "bogusField": True},
            },
        }
    })

    # Case E: INVALID field at top-level setup
    await test_setup("E: INVALID speechConfig at top-level setup", {
        "setup": {
            "model": model,
            "generationConfig": {"responseModalities": ["AUDIO"]},
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Kore"}}},
        }
    })

    # Case F: echoTargetLanguage=False, no speechConfig, no systemInstruction
    await test_setup("F: minimal translationConfig (echoTargetLanguage=False, no speechConfig)", {
        "setup": {
            "model": model,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "translationConfig": {"targetLanguageCode": "en", "echoTargetLanguage": False},
            },
        }
    })

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    await list_models()
    await probe_schemas()

if __name__ == "__main__":
    asyncio.run(main())
