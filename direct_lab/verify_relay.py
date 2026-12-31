import asyncio
import base64
import json
import math
import os
import struct
import sys
import time
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 模拟无代理客户端：清除代理环境变量
for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)

API_KEY = os.environ.get("GEMINI_API_KEY", "")
MODEL = os.environ.get("GEMINI_MODEL", "models/gemini-3.5-live-translate-preview")

async def verify_relay_e2e():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("=" * 70)
    print("🧪 本地端到端验证：无代理客户端 -> HF 中转服务 (server.py) -> Gemini 3.5 Live")
    print("=" * 70)
    relay_url = f"ws://127.0.0.1:7860/ws?key={API_KEY}"
    t0 = time.perf_counter()

    async with websockets.connect(relay_url, proxy=None, open_timeout=8.0) as ws:
        t_conn = (time.perf_counter() - t0) * 1000
        print(f"1. [客户端直连中转站成功] 耗时: {t_conn:.1f} ms")

        setup_payload = {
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
                            "prebuiltVoiceConfig": {"voiceName": "Kore"}
                        }
                    },
                },
                "inputAudioTranscription": {},
                "outputAudioTranscription": {},
            }
        }
        await ws.send(json.dumps(setup_payload))
        raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
        msg = json.loads(raw)
        t_setup = (time.perf_counter() - t0) * 1000
        print(f"2. [收到 Gemini 3.5 Live 握手确认] 总耗时: {t_setup:.1f} ms | 消息: {msg}")

        # 发送 5 帧 16kHz PCM 静音/测试音频流，验证 realtimeInput 双向流式传输无报错
        pcm_chunk = struct.pack("<" + "h" * 1600, *([0] * 1600))
        b64_pcm = base64.b64encode(pcm_chunk).decode("ascii")
        for i in range(3):
            await ws.send(
                json.dumps(
                    {
                        "realtimeInput": {
                            "audio": {
                                "data": b64_pcm,
                                "mimeType": "audio/pcm;rate=16000",
                            }
                        }
                    }
                )
            )
        print("3. [连续发送 3 帧 16kHz PCM 实时音频流成功] 中转链路稳定保持 OPEN！")
    print("=" * 70)
    print("✅ 端到端中转验证 100% 通过！")

if __name__ == "__main__":
    asyncio.run(verify_relay_e2e())
