import asyncio
import json
import os
import ssl
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import websockets

app = FastAPI(title="Gemini Live Direct Relay (HF Space)")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

GEMINI_WS_BASE = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)

# 可在 Hugging Face Space Settings -> Variables and secrets 中预设默认 Key 和访问密码
DEFAULT_GEMINI_KEY = os.environ.get("GEMINI_API_KEY", "")
ACCESS_CODE = os.environ.get("ACCESS_CODE", "")


@app.get("/")
@app.get("/health")
async def health():
    """供前端 checkNetwork() 健康检测使用"""
    return JSONResponse(
        {
            "ok": True,
            "service": "gemini-live-hf-relay",
            "hasDefaultKey": bool(DEFAULT_GEMINI_KEY),
            "requiresCode": bool(ACCESS_CODE),
        },
        headers={"Access-Control-Allow-Origin": "*"},
    )


@app.websocket("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent")
@app.websocket("/ws")
async def websocket_relay(client_ws: WebSocket):
    """
    零延迟全双工 WebSocket 透明中转桥：
    浏览器客户端 (wss://your-space.hf.space/ws?key=...)
       <===> Hugging Face Space 反向代理容器
       <===> Google Gemini Live API
    """
    await client_ws.accept()

    # 1. 获取 API Key（优先取 URL 参数中的 key，否则取 HF 环境变量预设的 DEFAULT_GEMINI_KEY）
    query_params = client_ws.query_params
    api_key = query_params.get("key") or DEFAULT_GEMINI_KEY
    code = query_params.get("code", "")

    if ACCESS_CODE and code != ACCESS_CODE and not query_params.get("key"):
        await client_ws.send_text(json.dumps({"error": "访问密码错误 (Invalid Access Code)"}))
        await client_ws.close(code=1008)
        return

    if not api_key:
        await client_ws.send_text(json.dumps({"error": "未提供 Gemini API Key"}))
        await client_ws.close(code=1008)
        return

    target_url = f"{GEMINI_WS_BASE}?key={api_key}"
    ssl_ctx = ssl.create_default_context()

    # 可选：本地调试时通过 UPSTREAM_PROXY 环境变量指定上游代理；云端部署时留空直连 Google
    upstream_proxy = os.environ.get("UPSTREAM_PROXY", None)

    try:
        connect_kwargs = {
            "ssl": ssl_ctx,
            "open_timeout": 10.0,
            "max_size": None,
            "ping_interval": 20,
            "ping_timeout": 20,
        }
        if upstream_proxy is not None:
            connect_kwargs["proxy"] = upstream_proxy

        async with websockets.connect(target_url, **connect_kwargs) as google_ws:

            async def client_to_google():
                try:
                    while True:
                        msg = await client_ws.receive()
                        if msg["type"] == "websocket.disconnect":
                            break
                        if "text" in msg and msg["text"] is not None:
                            await google_ws.send(msg["text"])
                        elif "bytes" in msg and msg["bytes"] is not None:
                            await google_ws.send(msg["bytes"])
                except WebSocketDisconnect:
                    pass
                except Exception:
                    pass

            async def google_to_client():
                try:
                    async for message in google_ws:
                        if isinstance(message, str):
                            await client_ws.send_text(message)
                        else:
                            await client_ws.send_bytes(message)
                except Exception:
                    pass

            tasks = [
                asyncio.create_task(client_to_google()),
                asyncio.create_task(google_to_client()),
            ]
            _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()

    except Exception as e:
        try:
            await client_ws.send_text(json.dumps({"error": f"中转连接 Google 失败: {str(e)}"}))
            await client_ws.close(code=1011)
        except Exception:
            pass
