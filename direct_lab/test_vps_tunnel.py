import asyncio
import json
import os
import sys
import time
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 清除代理环境变量，直接测试反向代理隧道连通性
for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)

API_KEY = os.environ.get("GEMINI_API_KEY", "")
MODEL = os.environ.get("GEMINI_MODEL", "models/gemini-3.5-live-translate-preview")
TUNNEL_DOMAIN = os.environ.get("PROXY_DOMAIN", "your-proxy.example.com")
WS_URL = f"wss://{TUNNEL_DOMAIN}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("=" * 72)
    print("🚀 正在直连测试反向代理隧道 WebSocket 连通性...")
    print(f"目标 WebSocket: {WS_URL.split('?')[0]}?key=AIza***")
    print("=" * 72)
    t0 = time.perf_counter()
    try:
        async with websockets.connect(WS_URL, proxy=None, open_timeout=8.0) as ws:
            t_conn = (time.perf_counter() - t0) * 1000
            print(f"1. [TCP + TLS + WSS 握手直连成功!] 耗时: {t_conn:.1f} ms")

            setup_payload = {
                "setup": {
                    "model": MODEL,
                    "generationConfig": {
                        "responseModalities": ["AUDIO"],
                        "translationConfig": {
                            "targetLanguageCode": "en",
                            "echoTargetLanguage": True,
                        },
                    },
                }
            }
            await ws.send(json.dumps(setup_payload))
            raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
            t_total = (time.perf_counter() - t0) * 1000
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            print(f"2. [收到 Google Gemini 3.5 Live 握手确认!] 总耗时: {t_total:.1f} ms | 返回: {msg}")
            if "setupComplete" in msg:
                print("=" * 72)
                print("🎉 反向代理隧道 TLS + WebSocket 转发握手验证通过！")
                print("=" * 72)
    except Exception as e:
        print(f"❌ 失败: {type(e).__name__}: {e}")

if __name__ == "__main__":
    asyncio.run(main())
