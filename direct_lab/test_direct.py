import asyncio
import json
import os
import socket
import ssl
import sys
import time
import urllib.request
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 1. 清除环境变量中的代理设置，强制直连测试
for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)
os.environ["NO_PROXY"] = "*"
os.environ["no_proxy"] = "*"

API_KEY = os.environ.get("GEMINI_API_KEY", "")
UPSTREAM_PROXY = os.environ.get("UPSTREAM_PROXY", "").strip()
MODEL = os.environ.get("GEMINI_MODEL", "models/gemini-3.5-live-translate-preview")
WS_PATH = f"/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

SETUP_MSG = {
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
        "contextWindowCompression": {"triggerTokens": 0, "slidingWindow": {"targetTokens": 0}},
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
    }
}

def check_outbound_ip():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open("http://ip-api.com/json", timeout=5) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return f"{data.get('query')} ({data.get('country')} - {data.get('regionName')} - {data.get('isp')})"

async def test_ws_endpoint(name, ws_url, host_override=None, sni_hostname="generativelanguage.googleapis.com"):
    print(f"\n[{name}] 正在发起直连测试...")
    print(f"  -> 目标地址: {ws_url.split('?')[0]}?key=AIza***")
    t0 = time.perf_counter()
    try:
        ssl_ctx = ssl.create_default_context()
        kwargs = {
            "open_timeout": 5.0,
            "close_timeout": 2.0,
            "proxy": None,  # 显式禁用 websockets 16.0 的自动系统代理读取！
        }
        if host_override:
            # 尝试指定 IP 直连并自定义 SNI
            sock = socket.create_connection((host_override, 443), timeout=5.0)
            kwargs["sock"] = sock
            kwargs["server_hostname"] = sni_hostname

        async with websockets.connect(ws_url, ssl=ssl_ctx, **kwargs) as ws:
            t_conn = (time.perf_counter() - t0) * 1000
            print(f"  -> [TCP/TLS/WS 建连成功] 耗时: {t_conn:.1f} ms")
            await ws.send(json.dumps(SETUP_MSG))
            raw = await asyncio.wait_for(ws.recv(), timeout=6.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            t_total = (time.perf_counter() - t0) * 1000
            if "setupComplete" in msg:
                print(f"  -> ✅ [Gemini 3.5 Live 握手成功!] 总耗时: {t_total:.1f} ms | 返回: {msg}")
                return True, t_total, msg
            else:
                print(f"  -> ⚠️ [收到非预期响应] {msg}")
                return False, t_total, msg
    except Exception as e:
        t_err = (time.perf_counter() - t0) * 1000
        print(f"  -> ❌ [直连失败] 耗时: {t_err:.1f} ms | 错误类型: {type(e).__name__}: {e}")
        return False, t_err, str(e)

async def test_proxy_baseline():
    if not UPSTREAM_PROXY:
        print("\n[对比基准：未设置 UPSTREAM_PROXY 环境变量，跳过代理基准测试]")
        return False
    print(f"\n[对比基准：经由 UPSTREAM_PROXY ({UPSTREAM_PROXY}) 验证 Key 有效性]...")
    ws_url = f"wss://generativelanguage.googleapis.com{WS_PATH}"
    t0 = time.perf_counter()
    try:
        async with websockets.connect(
            ws_url,
            proxy=UPSTREAM_PROXY,
            open_timeout=8.0,
        ) as ws:
            await ws.send(json.dumps(SETUP_MSG))
            raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            t_total = (time.perf_counter() - t0) * 1000
            print(f"  -> ✅ [Key 有效 & 模型可用] 耗时: {t_total:.1f} ms | 响应: {msg}")
            return True
    except Exception as e:
        print(f"  -> ❌ [基准测试异常] {type(e).__name__}: {e}")
        return False

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("=" * 70)
    print("🔬 实验开始：无代理直连与边缘 IP TLS/WebSocket 连通性实测")
    print("=" * 70)
    ip_info = check_outbound_ip()
    print(f"📌 当前直连出口 IP: {ip_info}")

    # 测试 0: 验证 Key 本身状态
    await test_proxy_baseline()

    # 测试 1: 直连官方默认域名 generativelanguage.googleapis.com
    await test_ws_endpoint(
        "测试 1: 直连官方默认域名 (generativelanguage.googleapis.com)",
        f"wss://generativelanguage.googleapis.com{WS_PATH}"
    )

    # 测试 2: 测试 Google 边缘 Anycast IP 连通性与不同 SNI 握手表现
    candidate_ips = [
        ("Google 亚太/美西 Anycast IP (142.250.4.95)", "142.250.4.95"),
        ("Google Cloud 全球边缘 IP (172.253.118.95)", "172.253.118.95"),
        ("Google 区域边缘 IP (203.208.40.66)", "203.208.40.66"),
        ("Google Public DNS IP 443 (8.8.4.4)", "8.8.4.4"),
    ]
    for label, ip in candidate_ips:
        await test_ws_endpoint(
            f"测试 2: {label}",
            f"wss://generativelanguage.googleapis.com{WS_PATH}",
            host_override=ip,
            sni_hostname="generativelanguage.googleapis.com"
        )

        # 同时测试备用 SNI (dl.google.com) 的 TLS 握手表现
        await test_ws_endpoint(
            f"测试 3: {label} + 备用 SNI (dl.google.com)",
            f"wss://generativelanguage.googleapis.com{WS_PATH}",
            host_override=ip,
            sni_hostname="dl.google.com"
        )

if __name__ == "__main__":
    asyncio.run(main())
