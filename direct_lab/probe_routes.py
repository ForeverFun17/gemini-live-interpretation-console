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

# 清除环境变量中的代理设置，强制直连探测
for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)
os.environ["NO_PROXY"] = "*"
os.environ["no_proxy"] = "*"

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

# 直连可达性候选池：
# 1. Google GFE 全球边缘 IP 段
# 2. Cloudflare Anycast 优选 IP 段
CANDIDATE_GOOGLE_HOSTS = [
    "dl.google.com",
    "fonts.googleapis.com",
    "translate.googleapis.com",
    "kh.google.com",
    "alt1-mtalk.google.com",
    "mtalk.google.com",
    "connectivitycheck.gstatic.com",
]

def resolve_direct_ips():
    ips = set(["142.250.4.95", "142.250.4.138", "142.250.4.100", "142.251.42.202", "172.217.160.74"])
    for h in CANDIDATE_GOOGLE_HOSTS:
        try:
            for res in socket.getaddrinfo(h, 443, socket.AF_INET, socket.SOCK_STREAM):
                ip = res[4][0]
                if not ip.startswith("127.") and not ip.startswith("198.18."):
                    ips.add(ip)
        except Exception:
            pass
    return sorted(ips)

async def probe_gfe_ip(ip, sni_choice):
    """测试该 IP 在指定 SNI 下能否完成 TCP + TLS + Gemini WebSocket 握手"""
    t0 = time.perf_counter()
    try:
        sock = socket.create_connection((ip, 443), timeout=2.5)
        t_tcp = (time.perf_counter() - t0) * 1000
    except Exception as e:
        return False, f"TCP 失败 ({e})"

    try:
        ssl_ctx = ssl.create_default_context()
        if sni_choice is None:
            # 测试无 SNI 或自定义验证
            ssl_ctx.check_hostname = False
            ssl_ctx.verify_mode = ssl.CERT_NONE
            server_hostname = ""
        elif sni_choice != "generativelanguage.googleapis.com":
            # 使用多域名证书上的其他常见域名测试 TLS SNI 握手
            ssl_ctx.check_hostname = False
            server_hostname = sni_choice
        else:
            server_hostname = sni_choice

        ws_url = f"wss://generativelanguage.googleapis.com{WS_PATH}"
        async with websockets.connect(
            ws_url,
            sock=sock,
            ssl=ssl_ctx,
            server_hostname=server_hostname,
            open_timeout=4.0,
            proxy=None,
        ) as ws:
            t_ws = (time.perf_counter() - t0) * 1000
            await ws.send(json.dumps(SETUP_MSG))
            raw = await asyncio.wait_for(ws.recv(), timeout=5.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            t_total = (time.perf_counter() - t0) * 1000
            if "setupComplete" in msg:
                return True, f"✅ 直连握手成功! TCP={t_tcp:.0f}ms, WS={t_ws:.0f}ms, Setup={t_total:.0f}ms | 响应={msg}"
            return False, f"⚠️ 收到其它响应: {msg}"
    except Exception as e:
        return False, f"TCP通({t_tcp:.0f}ms) 但 TLS/WS 失败 ({type(e).__name__}: {e})"

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("=" * 72)
    print("🚀 网络探测：直连测试 Google 边缘节点与 Gemini Live WebSocket 握手")
    print("=" * 72)
    ips = resolve_direct_ips()
    print(f"扫描到的候选 Google 边缘 IP 列表 ({len(ips)} 个): {ips}\n")

    sni_modes = [
        "generativelanguage.googleapis.com",
        "dl.google.com",
        "googleapis.com",
        None,  # Empty SNI
    ]

    success_routes = []
    for ip in ips:
        # 先测一次 TCP 443 是否通
        try:
            s = socket.create_connection((ip, 443), timeout=2.0)
            s.close()
            print(f"🟢 IP {ip:<16} -> TCP 443 端口可达，开始测试 TLS SNI 与 WebSocket 握手...")
        except Exception:
            print(f"⚪ IP {ip:<16} -> TCP 443 超时跳过")
            continue

        for sni in sni_modes:
            ok, detail = await probe_gfe_ip(ip, sni)
            sni_label = sni if sni is not None else "<空 SNI>"
            print(f"   ├─ SNI={sni_label:<34} => {detail}")
            if ok:
                success_routes.append((ip, sni_label, detail))

    print("\n" + "=" * 72)
    print(f"📊 探测汇总：共找到 {len(success_routes)} 条直连可用通道")
    for ip, sni, detail in success_routes:
        print(f"  ★ IP: {ip} | SNI: {sni} | {detail}")
    print("=" * 72)

if __name__ == "__main__":
    asyncio.run(main())
