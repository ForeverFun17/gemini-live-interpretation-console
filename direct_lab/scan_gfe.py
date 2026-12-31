import asyncio
import json
import os
import socket
import ssl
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
        },
    }
}

# 收集 Google GFE Anycast 边缘节点 IP 列表
GOOGLE_GLOBAL_IPS = [
    "142.250.4.95",
    "142.250.196.106",
    "142.250.198.42",
    "142.250.204.46",
    "142.250.66.106",
    "142.250.76.106",
    "142.251.33.106",
    "142.251.40.106",
    "142.251.43.10",
    "142.251.16.106",
    "172.217.163.42",
    "172.217.175.106",
    "172.217.24.106",
    "172.217.31.170",
    "172.253.115.95",
    "172.253.122.95",
    "216.58.200.42",
    "216.58.220.106",
    "203.208.40.98",
    "203.208.41.66",
    "203.208.43.66",
    "203.208.50.66",
]

# 用于 TLS SNI 兼容性探测的常见 Google 域名列表
CLEAN_SNIS = [
    "gstatic.com",
    "www.gstatic.com",
    "fonts.gstatic.com",
    "csi.gstatic.com",
    "www.recaptcha.net",
    "developers.google.cn",
    "services.googleapis.cn",
    "googleapis.cn",
    "dl.google.com",
]

async def check_tcp(ip):
    t0 = time.perf_counter()
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(ip, 443), timeout=1.8)
        writer.close()
        await writer.wait_closed()
        return True, (time.perf_counter() - t0) * 1000
    except Exception:
        return False, 0

async def test_sni_ws(ip, sni):
    t0 = time.perf_counter()
    try:
        sock = socket.create_connection((ip, 443), timeout=2.5)
        ssl_ctx = ssl.create_default_context()
        ssl_ctx.check_hostname = False
        ssl_ctx.verify_mode = ssl.CERT_NONE
        ws_url = f"wss://generativelanguage.googleapis.com{WS_PATH}"
        async with websockets.connect(
            ws_url,
            sock=sock,
            ssl=ssl_ctx,
            server_hostname=sni,
            open_timeout=3.5,
            proxy=None,
        ) as ws:
            await ws.send(json.dumps(SETUP_MSG))
            raw = await asyncio.wait_for(ws.recv(), timeout=4.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            return True, f"✅ 成功! 耗时={(time.perf_counter()-t0)*1000:.0f}ms | {msg}"
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("正在并发扫描国际 GFE 节点 TCP 443 连通性 (纯直连)...")
    tasks = [check_tcp(ip) for ip in GOOGLE_GLOBAL_IPS]
    results = await asyncio.gather(*tasks)
    alive_ips = [(ip, ms) for ip, (ok, ms) in zip(GOOGLE_GLOBAL_IPS, results) if ok]
    print(f"TCP 443 可达的国际 GFE 节点: {alive_ips}\n")

    for ip, ms in alive_ips:
        print(f"=== 测试可达节点 {ip} (TCP={ms:.0f}ms) ===")
        for sni in CLEAN_SNIS:
            ok, info = await test_sni_ws(ip, sni)
            print(f"  SNI={sni:<26} -> {info}")
            if ok:
                print(f"🎉 找到完美直连通道: IP={ip}, SNI={sni}")
                break

if __name__ == "__main__":
    asyncio.run(main())
