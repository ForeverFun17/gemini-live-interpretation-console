import os
import socket
import ssl
import sys
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)

API_KEY = os.environ.get("GEMINI_API_KEY", "")
MODEL = os.environ.get("GEMINI_MODEL", "models/gemini-3.5-live-translate-preview")
CANDIDATE_IPS = [
    ip.strip()
    for ip in os.environ.get("PROBE_IPS", "192.0.2.1,198.51.100.1,203.0.113.1").split(",")
    if ip.strip()
]

def test_ip_detail(ip, sni="dl.google.com"):
    print(f"\n--- 探测 IP: {ip} (SNI={sni}) ---")
    sock = socket.create_connection((ip, 443), timeout=3.0)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ssock = ctx.wrap_socket(sock, server_hostname=sni)
    print("TLS 握手成功! 证书主题:", ssock.getpeercert(binary_form=False))
    req = (
        f"GET /v1beta/models?key={API_KEY} HTTP/1.1\r\n"
        f"Host: generativelanguage.googleapis.com\r\n"
        f"Connection: close\r\n\r\n"
    )
    ssock.sendall(req.encode("utf-8"))
    resp = ssock.recv(4096).decode("utf-8", errors="replace")
    print("HTTP 响应头:\n" + resp[:600])
    ssock.close()

def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    for ip in CANDIDATE_IPS:
        try:
            test_ip_detail(ip, "dl.google.com")
        except Exception as e:
            print(f"失败: {type(e).__name__}: {e}")

if __name__ == "__main__":
    main()
