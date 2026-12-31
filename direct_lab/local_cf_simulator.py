import asyncio
import json
import os
import pathlib
import sys
import time
import urllib.request
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
import uvicorn
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

BASE_DIR = pathlib.Path(__file__).parent / "cf_pure_lab"
API_KEY = os.environ.get("GEMINI_API_KEY", "")
MODEL = os.environ.get("GEMINI_MODEL", "models/gemini-3.5-live-translate-preview")
GOOGLE_WS_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"

app = FastAPI()

@app.get("/api/ping")
async def api_ping():
    return {"ok": True, "colo": "CF-SIM-SJC (US-West)", "country": "US", "isRestrictedColo": False, "hasUsRelay": True, "ts": int(time.time() * 1000)}

@app.get("/api/config")
async def api_config():
    return {
        "model": MODEL,
        "targetLanguage": "en",
        "requiresCode": False,
        "configured": True,
        "kvBound": True,
        "colo": "CF-SIM-SJC",
    }

@app.post("/api/key")
async def api_key():
    return {"key": API_KEY}

@app.get("/api/ui-config")
async def api_ui_config():
    return {"custom": None}

@app.websocket("/api/live")
async def api_live(client_ws: WebSocket):
    await client_ws.accept()
    key = client_ws.query_params.get("key") or API_KEY
    if not key:
        await client_ws.send_text(json.dumps({"error": "未提供 GEMINI_API_KEY"}))
        await client_ws.close(1008)
        return
    target_url = f"{GOOGLE_WS_URL}?key={key}"
    # 可选：通过 CF_SIM_UPSTREAM_PROXY 指定上游代理；留空则直连上游
    upstream_proxy = os.environ.get("CF_SIM_UPSTREAM_PROXY", "").strip() or None
    try:
        async with websockets.connect(target_url, proxy=upstream_proxy, open_timeout=10.0, max_size=None) as google_ws:
            async def c2g():
                try:
                    while True:
                        msg = await client_ws.receive()
                        if msg["type"] == "websocket.disconnect":
                            break
                        if msg.get("text") is not None:
                            await google_ws.send(msg["text"])
                        elif msg.get("bytes") is not None:
                            await google_ws.send(msg["bytes"])
                except Exception:
                    pass

            async def g2c():
                try:
                    async for m in google_ws:
                        if isinstance(m, str):
                            await client_ws.send_text(m)
                        else:
                            await client_ws.send_bytes(m)
                except Exception:
                    pass

            t1 = asyncio.create_task(c2g())
            t2 = asyncio.create_task(g2c())
            _, pending = await asyncio.wait([t1, t2], return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
    except Exception as e:
        try:
            await client_ws.send_text(json.dumps({"error": str(e)}))
            await client_ws.close(1011)
        except Exception:
            pass

app.mount("/", StaticFiles(directory=str(BASE_DIR), html=True), name="static")

if __name__ == "__main__":
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    uvicorn.run(app, host="127.0.0.1", port=8788, log_level="warning")
