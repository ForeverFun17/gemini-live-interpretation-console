import asyncio
import json
import os
import sys
import time
import urllib.request
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 模拟无代理直连客户端：清空代理环境变量
for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

async def run_test():
    print("=" * 72)
    print("🧪 仿真测试：无代理客户端 -> 本地模拟服务 (cf_pure_lab) 全流程")
    print("=" * 72)

    # 1. 验证前端 checkNetwork() 调用的 /api/ping 健康检测
    t0 = time.perf_counter()
    with opener.open("http://127.0.0.1:8788/api/ping", timeout=3) as r:
        ping_data = json.loads(r.read().decode("utf-8"))
    print(f"1. [/api/ping 健康检测] 耗时: {(time.perf_counter()-t0)*1000:.1f}ms | 返回: {ping_data}")
    assert ping_data["ok"] is True

    # 2. 验证前端 loadConfig() 调用的 /api/config
    with opener.open("http://127.0.0.1:8788/api/config", timeout=3) as r:
        cfg_data = json.loads(r.read().decode("utf-8"))
    print(f"2. [/api/config 配置读取] 返回: {cfg_data}")

    # 3. 验证前端在 relay 模式下连接 ws://127.0.0.1:8788/api/live (甚至无需前端暴露 API Key!)
    t1 = time.perf_counter()
    async with websockets.connect("ws://127.0.0.1:8788/api/live", proxy=None, open_timeout=8.0) as ws:
        setup_msg = {
            "setup": {
                "model": "models/gemini-3.5-live-translate-preview",
                "generationConfig": {
                    "responseModalities": ["AUDIO"],
                    "translationConfig": {
                        "targetLanguageCode": "en",
                        "echoTargetLanguage": True,
                    },
                },
                "inputAudioTranscription": {},
                "outputAudioTranscription": {},
            }
        }
        await ws.send(json.dumps(setup_msg))
        raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
        resp = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
        print(f"3. [/api/live WebSocket 握手] 耗时: {(time.perf_counter()-t1)*1000:.1f}ms | 返回: {resp}")
        assert "setupComplete" in resp

    print("=" * 72)
    print("✅ Cloudflare Pages 架构（/api/ping + /api/live 双向桥接）本地实测 100% 通过！")

if __name__ == "__main__":
    asyncio.run(run_test())
