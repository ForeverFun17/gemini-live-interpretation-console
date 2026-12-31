import os
import socket
import ssl
import sys
import time
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 清除代理环境变量，直接测试目标域名连通性
for k in list(os.environ.keys()):
    if "proxy" in k.lower():
        os.environ.pop(k, None)

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def test_hf_space_direct():
    print("🔬 正在直连实测 *.hf.space 网关域名连通性...")
    # 可通过 HF_TEST_HOST 指定待测 Space 域名
    target_host = os.environ.get("HF_TEST_HOST", "your-space.hf.space")
    t0 = time.perf_counter()
    try:
        ips = socket.getaddrinfo(target_host, 443, socket.AF_INET, socket.SOCK_STREAM)
        resolved_ip = ips[0][4][0]
        t_dns = (time.perf_counter() - t0) * 1000
        print(f"  1. DNS 解析成功: {target_host} -> {resolved_ip} ({t_dns:.0f} ms)")

        t1 = time.perf_counter()
        sock = socket.create_connection((resolved_ip, 443), timeout=5.0)
        ctx = ssl.create_default_context()
        ssock = ctx.wrap_socket(sock, server_hostname=target_host)
        t_tls = (time.perf_counter() - t1) * 1000
        print(f"  2. TCP + TLS 443 加密握手成功! 耗时: {t_tls:.0f} ms | 协议: {ssock.version()}")
        ssock.close()
        print("  -> ✅ 结论: 当前网络环境可直接连入目标 *.hf.space 域名。")
    except Exception as e:
        print(f"  -> ❌ 失败: {type(e).__name__}: {e}")

if __name__ == "__main__":
    test_hf_space_direct()
