// 独立 Cloudflare Worker (带 Durable Object 北美西部 wnam 节点调度)
// 部署在 Cloudflare Dashboard -> Workers & Pages -> Create Worker
// 作用：通过 Durable Object 将出站 WebSocket 连接调度至北美西部(wnam)区域节点，
// 优化上游连接路径并降低跨区域路由差异导致的 1007 异常。

const GOOGLE_WS_HTTPS_URL =
  'https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

async function bridgeToGoogle(request, apiKey) {
  const targetUrl = `${GOOGLE_WS_HTTPS_URL}?key=${encodeURIComponent(apiKey)}`;
  const upstreamResp = await fetch(targetUrl, {
    headers: {
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
  });

  const googleWs = upstreamResp.webSocket;
  if (!googleWs) {
    const txt = await upstreamResp.text().catch(() => '');
    return new Response(`Upstream error (${upstreamResp.status}): ${txt}`, { status: 502 });
  }

  googleWs.accept();
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  server.addEventListener('message', (ev) => {
    try { googleWs.send(ev.data); } catch (_) {}
  });
  googleWs.addEventListener('message', (ev) => {
    try { server.send(ev.data); } catch (_) {}
  });
  server.addEventListener('close', (ev) => {
    try { googleWs.close(ev.code || 1000, ev.reason || ''); } catch (_) {}
  });
  googleWs.addEventListener('close', (ev) => {
    try { server.close(ev.code || 1000, ev.reason || ''); } catch (_) {}
  });

  return new Response(null, { status: 101, webSocket: client });
}

export class UsWestRelayDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async fetch(request) {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') || this.env.GEMINI_API_KEY || '';
    return bridgeToGoogle(request, key);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ping') {
      return new Response(JSON.stringify({ ok: true, edgeColo: request.cf?.colo }), {
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Gemini US-West DO Relay Ready', { status: 200 });
    }
    if (env.US_RELAY_DO) {
      const id = env.US_RELAY_DO.idFromName('us-west-pool');
      const stub = env.US_RELAY_DO.get(id, { locationHint: 'wnam' });
      return stub.fetch(request);
    }
    const key = url.searchParams.get('key') || env.GEMINI_API_KEY || '';
    return bridgeToGoogle(request, key);
  },
};
