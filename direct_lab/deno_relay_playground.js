// Deno Deploy WebSocket 反向代理脚本（单文件部署）
// 使用方法：
// 1. 打开 https://dash.deno.com/ 登录 -> 点击 "New Playground"
// 2. 将本文件全部代码复制粘贴进去，点击右上角 "Save & Deploy"
// 3. 复制生成的节点地址（如 https://your-relay.example.com），填入同传控台「代理地址」即可使用。

const GEMINI_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

Deno.serve((req) => {
  const url = new URL(req.url);

  // 1. 供前端 checkNetwork() 连通性检测
  if (url.pathname === "/" || url.pathname === "/health") {
    return new Response(
      JSON.stringify({ ok: true, service: "deno-gemini-live-relay" }),
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      }
    );
  }

  // 2. WebSocket 双向透明转发桥
  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const key = url.searchParams.get("key") || Deno.env.get("GEMINI_API_KEY") || "";
    const { socket: clientWs, response } = Deno.upgradeWebSocket(req);

    if (!key) {
      clientWs.onopen = () => {
        clientWs.send(JSON.stringify({ error: "未提供 Gemini API Key" }));
        clientWs.close(1008, "Missing key");
      };
      return response;
    }

    const pending = [];
    let googleWs = null;
    let googleOpen = false;

    clientWs.onmessage = (ev) => {
      if (googleOpen && googleWs?.readyState === WebSocket.OPEN) {
        googleWs.send(ev.data);
      } else {
        pending.push(ev.data);
      }
    };

    clientWs.onclose = () => {
      try { googleWs?.close(); } catch (_) {}
    };

    googleWs = new WebSocket(`${GEMINI_WS_BASE}?key=${encodeURIComponent(key)}`);
    googleWs.binaryType = "arraybuffer";

    googleWs.onopen = () => {
      googleOpen = true;
      while (pending.length > 0) {
        googleWs.send(pending.shift());
      }
    };

    googleWs.onmessage = (ev) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(ev.data);
      }
    };

    googleWs.onerror = () => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ error: "Deno 代理连接 Google 异常" }));
      }
    };

    googleWs.onclose = (ev) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        if (ev.code !== 1000) {
          clientWs.send(JSON.stringify({ error: `Google 断开 (${ev.code}: ${ev.reason || ""})` }));
        }
        clientWs.close(ev.code || 1000, ev.reason || "");
      }
    };

    return response;
  }

  return new Response("Not Found", { status: 404 });
});
