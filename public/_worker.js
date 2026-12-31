// Cloudflare Pages Worker (生产加固版：KV 多线路反代管理 + 方式 A 隐藏反代链接 + 单一 Translate 模型热配置 + PBKDF2 鉴权 + 防爆破限流 + CMS XSS 防护)
// 路由:
//   /api/config       GET 公开配置 (含 translateModel、脱敏 proxyRoutes [{id,name}]、requiresCode；严禁返回任何反代 URL) / POST 校验访问码
//   /api/key          POST 校验访问码后下发 API Key 及启用反代线路 [{id,name,url}]；支持 { code, routesOnly: true } 仅拉取线路
//   /api/admin        GET/PUT 管理后台 (PBKDF2-SHA256 密码、多线路 proxyRoutes 增删改、translateModel 热配置、撤销密钥、返回最新脱敏快照)
//   /api/ui-config    GET/PUT 全局 UI 文案与图标 Headless CMS (<=64KB + 纯文本 Schema 校验防 XSS)
//   /api/health       GET 轻量服务端健康探活
//   /api/probe-proxy  POST 管理端反代节点单条/批量连通性探活 (防 SSRF)
//   其余              静态资源托管

const DEFAULT_TRANSLATE_MODEL = 'models/gemini-4-live-translate';
const VALID_MODEL_ID_RE = /^models\/[a-zA-Z0-9._-]{2,80}$/;
const INVALID_MODEL_CHARS_RE = /[<>\s'"`\\]|[\x00-\x1f\x7f]|javascript\s*:|\bon[a-z]+\s*=|\.\./i;

const PBKDF2_ITERATIONS = 100000;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 分钟窗口
const RATE_LIMIT_MAX_FAILS = 10;            // 5 分钟内最多 10 次失败
const MAX_UI_CONFIG_BYTES = 64 * 1024;      // 64 KB
const MAX_UI_CONFIG_KEYS = 250;
const MAX_TEXT_LEN = 500;
const MAX_PROXY_ROUTES = 12;
const MAX_ROUTE_NAME_LEN = 40;
const MAX_ROUTE_URL_LEN = 512;

const VALID_CMS_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_LANG_KEY_RE = /^[a-zA-Z]{2,5}(?:-[a-zA-Z0-9]{2,6})?$/;
const VALID_ICON_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const VALID_ROUTE_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DANGEROUS_TEXT_RE = /<|>|javascript\s*:|\bon[a-z]+\s*=|data\s*:\s*text\/html/i;

// 进程内轻量限流缓存（配合 KV 持久化做双层防爆破）
const memRateLimits = new Map();

// 进程内设置写队列（防止同一 Isolate 内并发 PUT /api/admin 产生读-改-写丢更新）
let settingsWriteChain = Promise.resolve();

function withSettingsLock(fn) {
  const run = settingsWriteChain.then(fn, fn);
  settingsWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

class WorkerHttpError extends Error {
  constructor(message, status = 500, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function safeEqual(a, b) {
  a = String(a ?? '');
  b = String(b ?? '');
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s ?? '')));
  return bytesToHex(new Uint8Array(d));
}

async function pbkdf2Hex(password, saltHex, iterations = PBKDF2_ITERATIONS) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const saltBytes = hexToBytes(saltHex);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(derived));
}

async function createAdminRecord(password) {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = bytesToHex(saltBytes);
  const hash = await pbkdf2Hex(password, salt, PBKDF2_ITERATIONS);
  return {
    alg: 'pbkdf2-sha256',
    iter: PBKDF2_ITERATIONS,
    salt,
    hash,
  };
}

async function verifyAdminRecord(rec, given) {
  if (!rec || !rec.hash || !rec.salt) return false;
  if (rec.alg === 'pbkdf2-sha256') {
    const iter = Number(rec.iter) > 0 ? Number(rec.iter) : PBKDF2_ITERATIONS;
    const derived = await pbkdf2Hex(given, rec.salt, iter);
    return safeEqual(derived, rec.hash);
  }
  // 兼容旧版 SHA-256(salt:password) 平滑迁移，无需重置管理密码
  const legacy = await sha256Hex(`${rec.salt}:${given}`);
  return safeEqual(legacy, rec.hash);
}

async function kvGet(env, key) {
  if (!env?.TRANSLATE_KV) return null;
  try {
    return await env.TRANSLATE_KV.get(key, 'json');
  } catch (_) {
    return null;
  }
}

async function kvPut(env, key, value, options) {
  if (!env?.TRANSLATE_KV) {
    throw new WorkerHttpError('尚未绑定 KV 命名空间 (TRANSLATE_KV)。', 503);
  }
  try {
    if (options) {
      await env.TRANSLATE_KV.put(key, JSON.stringify(value), options);
    } else {
      await env.TRANSLATE_KV.put(key, JSON.stringify(value));
    }
  } catch (err) {
    const detail = err?.message || 'KV write error';
    throw new WorkerHttpError(`KV 存储写入失败（可能触发每日配额或网络抖动）：${detail}`, 503);
  }
}

// ---------- 防爆破限流 (内存 + KV 最佳努力双层滑窗) ----------
function getClientIp(request) {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

async function getRateLimitKey(scope, ip) {
  const ipHash = (await sha256Hex(`${scope}:${ip}`)).slice(0, 24);
  return `rl:${scope}:${ipHash}`;
}

async function checkRateLimit(request, env, scope) {
  const ip = getClientIp(request);
  const key = await getRateLimitKey(scope, ip);
  const now = Date.now();

  let rec = memRateLimits.get(key);
  if (rec && now >= rec.resetAt) {
    memRateLimits.delete(key);
    rec = null;
  }

  if (!rec && env?.TRANSLATE_KV) {
    const kvRec = await kvGet(env, key);
    if (kvRec && typeof kvRec.count === 'number' && typeof kvRec.resetAt === 'number' && now < kvRec.resetAt) {
      rec = kvRec;
      memRateLimits.set(key, rec);
    }
  }

  if (rec && rec.count >= RATE_LIMIT_MAX_FAILS && now < rec.resetAt) {
    const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
    return { blocked: true, retryAfterSec, key };
  }
  return { blocked: false, retryAfterSec: 0, key };
}

async function recordAuthFailure(env, rlKey) {
  const now = Date.now();
  let rec = memRateLimits.get(rlKey);
  if (!rec || now >= rec.resetAt) {
    rec = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
  }
  rec.count += 1;
  if (memRateLimits.size > 1000) {
    for (const [k, v] of memRateLimits) {
      if (now >= v.resetAt) memRateLimits.delete(k);
    }
  }
  memRateLimits.set(rlKey, rec);

  // KV 持久化为 best-effort：即使 KV 写配额耗尽，也不影响内存限流与正常错误响应
  if (env?.TRANSLATE_KV) {
    try {
      const ttl = Math.max(60, Math.ceil((rec.resetAt - now) / 1000));
      await env.TRANSLATE_KV.put(rlKey, JSON.stringify(rec), { expirationTtl: ttl });
    } catch (_) {}
  }
}

function clearAuthFailure(rlKey) {
  memRateLimits.delete(rlKey);
}

// ---------- SSRF 防护与多线路代理清洗校验 ----------
function isBlockedIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
    if (h.startsWith('::ffff:')) {
      const mapped = h.slice(7);
      if (isBlockedIpv4(mapped)) return true;
    }
  }
  if (isBlockedIpv4(h)) return true;
  return false;
}

function normalizeProxyRouteUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: '反代线路地址必须为字符串' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: '反代线路地址不能为空' };
  }
  if (trimmed.length > MAX_ROUTE_URL_LEN) {
    return { ok: false, error: `反代线路地址超出最大长度 (${MAX_ROUTE_URL_LEN})` };
  }
  if (/[<>\s]/.test(trimmed)) {
    return { ok: false, error: '反代线路地址包含非法字符或空格' };
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_) {
    return { ok: false, error: `反代地址 URL 格式无效: ${trimmed.slice(0, 48)}` };
  }

  const allowedProtocols = new Set(['https:', 'http:', 'wss:', 'ws:']);
  if (!allowedProtocols.has(parsed.protocol)) {
    return { ok: false, error: `反代地址仅支持 http/https/ws/wss 协议: ${parsed.protocol}` };
  }
  if (!parsed.hostname || isBlockedHost(parsed.hostname)) {
    return { ok: false, error: '不允许配置内网、回环或链路本地地址' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '反代地址不允许包含内嵌凭据' };
  }

  const normalized = candidate.replace(/\/+$/, '');
  return { ok: true, url: normalized };
}

function sanitizeRouteId(rawId, index, usedIds) {
  let id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!VALID_ROUTE_ID_RE.test(id) || FORBIDDEN_KEYS.has(id)) {
    id = `route_${index + 1}`;
  }
  if (usedIds.has(id)) {
    let suffix = index + 1;
    let candidate = `${id.slice(0, 26)}_${suffix}`;
    while (usedIds.has(candidate)) {
      suffix += 1;
      candidate = `${id.slice(0, 26)}_${suffix}`;
    }
    id = candidate;
  }
  usedIds.add(id);
  return id;
}

function validateAndSanitizeProxyRoutes(rawRoutes) {
  if (!Array.isArray(rawRoutes)) {
    return { ok: false, error: 'proxyRoutes 必须为数组' };
  }
  if (rawRoutes.length > MAX_PROXY_ROUTES) {
    return { ok: false, error: `反代线路数量超出上限（最多 ${MAX_PROXY_ROUTES} 条）` };
  }

  const usedIds = new Set();
  const routes = [];

  for (let i = 0; i < rawRoutes.length; i++) {
    const item = rawRoutes[i];
    if (!isPlainObject(item)) {
      return { ok: false, error: `第 ${i + 1} 条反代线路格式无效` };
    }

    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) {
      return { ok: false, error: `第 ${i + 1} 条反代线路名称不能为空` };
    }
    if (name.length > MAX_ROUTE_NAME_LEN) {
      return { ok: false, error: `第 ${i + 1} 条反代线路名称超出上限 (${MAX_ROUTE_NAME_LEN} 字)` };
    }
    if (DANGEROUS_TEXT_RE.test(name)) {
      return { ok: false, error: `第 ${i + 1} 条反代线路名称包含非法 HTML/脚本字符` };
    }

    const urlCheck = normalizeProxyRouteUrl(item.url);
    if (!urlCheck.ok) {
      return { ok: false, error: `第 ${i + 1} 条线路「${name}」：${urlCheck.error}` };
    }

    const id = sanitizeRouteId(item.id, i, usedIds);
    const enabled = item.enabled !== false;

    routes.push({
      id,
      name,
      url: urlCheck.url,
      enabled,
    });
  }

  return { ok: true, routes };
}

function getFirstEnabledRouteUrl(routes) {
  if (!Array.isArray(routes)) return '';
  const first = routes.find((r) => r && r.enabled && typeof r.url === 'string' && r.url.trim());
  return first ? first.url.trim() : '';
}

function resolveStoredProxyRoutes(rawSettings, env) {
  const s = isPlainObject(rawSettings) ? rawSettings : {};
  if (Array.isArray(s.proxyRoutes)) {
    const usedIds = new Set();
    const cleaned = [];
    for (let i = 0; i < s.proxyRoutes.length && cleaned.length < MAX_PROXY_ROUTES; i++) {
      const item = s.proxyRoutes[i];
      if (!isPlainObject(item)) continue;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const urlCheck = normalizeProxyRouteUrl(item.url);
      if (!name || name.length > MAX_ROUTE_NAME_LEN || DANGEROUS_TEXT_RE.test(name) || !urlCheck.ok) {
        continue;
      }
      cleaned.push({
        id: sanitizeRouteId(item.id, i, usedIds),
        name,
        url: urlCheck.url,
        enabled: item.enabled !== false,
      });
    }
    return cleaned;
  }

  // 向后兼容：若旧版 KV 或环境变量仅有 hfRelayUrl 而无 proxyRoutes，自动转换为默认单线路
  const legacyRaw = typeof s.hfRelayUrl === 'string' ? s.hfRelayUrl.trim() : String(env?.HF_RELAY_URL || '').trim();
  if (!legacyRaw) return [];
  const check = normalizeProxyRouteUrl(legacyRaw);
  if (!check.ok) return [];
  return [
    {
      id: 'default',
      name: '默认反代线路',
      url: check.url,
      enabled: true,
    },
  ];
}

// ---------- 动态 Translate 模型 ID 校验规范化 ----------
function normalizeModelIdInput(raw) {
  if (raw === undefined) {
    return { ok: true, mode: 'keep', value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: '模型 ID 必须为字符串' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, mode: 'clear', value: '' };
  }
  if (INVALID_MODEL_CHARS_RE.test(trimmed)) {
    return { ok: false, error: '模型 ID 包含非法字符、空白或危险片段' };
  }
  const normalized = trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`;
  if (!VALID_MODEL_ID_RE.test(normalized)) {
    return { ok: false, error: '模型 ID 格式无效（需形如 models/gemini-4-live-translate）' };
  }
  return { ok: true, mode: 'set', value: normalized };
}

function resolveStoredTranslateModel(s, env) {
  const candidates = [
    s?.translateModel,
    s?.ultraModel,
    env?.GEMINI_TRANSLATE_MODEL,
    env?.GEMINI_ULTRA_MODEL,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      const check = normalizeModelIdInput(raw);
      if (check.ok && check.mode === 'set') return check.value;
    }
  }
  return DEFAULT_TRANSLATE_MODEL;
}

// ---------- 配置读取与脱敏格式化 ----------
function isOpenKeyAllowed(env) {
  return String(env?.ALLOW_OPEN_KEY || '').trim() === '1';
}

function maskApiKey(k) {
  if (!k || typeof k !== 'string') return '';
  if (k.length <= 8) return `${k.slice(0, 2)}…${k.slice(-2)}`;
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

async function getSettings(env) {
  const s = (await kvGet(env, 'settings')) || {};
  const geminiApiKey = s.geminiApiKeyCleared
    ? ''
    : (s.geminiApiKey || env?.GEMINI_API_KEY || '');
  const proxyRoutes = resolveStoredProxyRoutes(s, env);
  const hfRelayUrl = getFirstEnabledRouteUrl(proxyRoutes);
  const translateModel = resolveStoredTranslateModel(s, env);

  return {
    geminiApiKey,
    accessCode: typeof s.accessCode === 'string' ? s.accessCode : env?.ACCESS_CODE || '',
    targetLanguage: s.targetLanguage || env?.TARGET_LANGUAGE || 'en',
    translateModel,
    proxyRoutes,
    hfRelayUrl,
  };
}

function formatMaskedAdminSettings(s, env) {
  const k = s.geminiApiKey || '';
  const routes = Array.isArray(s.proxyRoutes) ? s.proxyRoutes : [];
  return {
    geminiApiKeyMasked: maskApiKey(k),
    hasGeminiApiKey: !!k,
    accessCode: s.accessCode || '',
    targetLanguage: s.targetLanguage || 'en',
    translateModel: s.translateModel || DEFAULT_TRANSLATE_MODEL,
    defaultModel: DEFAULT_TRANSLATE_MODEL,
    proxyRoutes: routes,
    hfRelayUrl: getFirstEnabledRouteUrl(routes),
    openKeyBlocked: Boolean(k && !s.accessCode && !isOpenKeyAllowed(env)),
  };
}

// ---------- /api/config (方式 A：绝对禁止暴露任何反代 URL 或 hfRelayUrl) ----------
async function handleConfig(request, env) {
  const s = await getSettings(env);
  const configured = !!s.geminiApiKey;
  const openKeyBlocked = Boolean(configured && !s.accessCode && !isOpenKeyAllowed(env));

  if (request.method === 'POST') {
    const rl = await checkRateLimit(request, env, 'key');
    if (rl.blocked) {
      return json(
        { ok: false, configured, error: '验证尝试过于频繁，请 5 分钟后再试', retryAfterSec: rl.retryAfterSec },
        429,
        { 'retry-after': String(rl.retryAfterSec) }
      );
    }
    const body = await request.json().catch(() => ({}));
    const ok = !s.accessCode || safeEqual(body?.code, s.accessCode);
    if (!ok) {
      await recordAuthFailure(env, rl.key);
      return json({ ok: false, configured, error: '访问码错误' }, 401);
    }
    clearAuthFailure(rl.key);
    return json({ ok: true, configured }, 200);
  }

  if (request.method !== 'GET') return json({ error: 'Method Not Allowed' }, 405);

  const publicProxyRoutes = s.proxyRoutes
    .filter((r) => r.enabled)
    .map(({ id, name }) => ({ id, name }));

  return json({
    model: s.translateModel,
    translateModel: s.translateModel,
    targetLanguage: s.targetLanguage,
    proxyRoutes: publicProxyRoutes,
    requiresCode: !!s.accessCode,
    openKeyBlocked,
    configured,
    kvBound: !!env?.TRANSLATE_KV,
  });
}

// ---------- /api/key (校验访问码后下发 Key 与启用反代线路；支持 routesOnly 模式) ----------
async function handleKey(request, env) {
  if (request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);

  const rl = await checkRateLimit(request, env, 'key');
  if (rl.blocked) {
    return json(
      { error: '访问码验证尝试次数过多，请 5 分钟后再试', retryAfterSec: rl.retryAfterSec, requiresCode: true },
      429,
      { 'retry-after': String(rl.retryAfterSec) }
    );
  }

  const s = await getSettings(env);
  const body = await request.json().catch(() => ({}));
  const enabledRoutesWithUrl = s.proxyRoutes
    .filter((r) => r.enabled)
    .map(({ id, name, url }) => ({ id, name, url }));

  // routesOnly 模式：译员自填自定义 API Key 时，仅通过访问码拉取后台托管的反代线路
  if (body?.routesOnly === true) {
    if (s.accessCode && !safeEqual(body?.code, s.accessCode)) {
      await recordAuthFailure(env, rl.key);
      return json({ error: '访问码错误', requiresCode: true }, 401);
    }
    clearAuthFailure(rl.key);
    return json({
      proxyRoutes: enabledRoutesWithUrl,
      requiresCode: !!s.accessCode,
    });
  }

  if (!s.geminiApiKey) {
    return json(
      { error: '服务端尚未在管理后台配置 API Key', requiresCode: !!s.accessCode },
      503
    );
  }

  // 安全加固：服务端配置了 Key 但未设置访问码时，默认拒绝匿名下发明文 Key（防公开部署被一键盗 Key）
  if (!s.accessCode && !isOpenKeyAllowed(env)) {
    return json(
      {
        error: '服务端尚未设置前台访问码，为防密钥泄露已拒绝匿名下发。请先在管理后台设置前台访问码，或由前端直接填写自定义 Key。',
        requiresCode: true,
        openKeyBlocked: true,
      },
      403
    );
  }

  if (s.accessCode && !safeEqual(body?.code, s.accessCode)) {
    await recordAuthFailure(env, rl.key);
    return json({ error: '访问码错误', requiresCode: true }, 401);
  }

  clearAuthFailure(rl.key);
  return json({
    key: s.geminiApiKey,
    proxyRoutes: enabledRoutesWithUrl,
    requiresCode: !!s.accessCode,
  });
}

// ---------- /api/admin ----------
async function adminAuth(request, env) {
  const given = request.headers.get('x-admin-password') || '';
  if (env?.ADMIN_PASSWORD) {
    return safeEqual(given, env.ADMIN_PASSWORD) ? 'ok' : 'bad';
  }
  const rec = await kvGet(env, 'admin');
  if (!rec?.hash) return 'uninit';
  return (await verifyAdminRecord(rec, given)) ? 'ok' : 'bad';
}

async function handleAdmin(request, env) {
  if (!env?.TRANSLATE_KV) {
    return json(
      { error: '尚未绑定 KV。请在 Pages 项目「设置 → 绑定」添加 KV 命名空间，变量名填 TRANSLATE_KV。' },
      503
    );
  }

  if (request.method !== 'GET' && request.method !== 'PUT') {
    return json({ error: 'Method Not Allowed' }, 405);
  }

  const rl = await checkRateLimit(request, env, 'admin');
  if (rl.blocked) {
    return json(
      { error: '管理密码尝试次数过多，请 5 分钟后再试', retryAfterSec: rl.retryAfterSec },
      429,
      { 'retry-after': String(rl.retryAfterSec) }
    );
  }

  const auth = await adminAuth(request, env);

  if (request.method === 'GET') {
    if (auth === 'uninit') return json({ needsSetup: true });
    if (auth === 'bad') {
      // 仅当客户端实际提交了密码时记录失败，避免页面初始化空头探活触发限流
      if (request.headers.get('x-admin-password')) {
        await recordAuthFailure(env, rl.key);
      }
      return json({ error: '管理密码错误' }, 401);
    }
    clearAuthFailure(rl.key);
    const s = await getSettings(env);
    return json(formatMaskedAdminSettings(s, env));
  }

  // PUT /api/admin
  if (auth === 'bad') {
    await recordAuthFailure(env, rl.key);
    return json({ error: '管理密码错误' }, 401);
  }
  clearAuthFailure(rl.key);

  const body = await request.json().catch(() => null);
  if (!isPlainObject(body)) {
    return json({ error: '无效的 JSON 请求体' }, 400);
  }

  // 1. 前置校验密码策略（首次初始化与后续改密均强制 6~128 位）
  const hasNewPwd = body.newAdminPassword !== undefined && body.newAdminPassword !== null && body.newAdminPassword !== '';
  if (auth === 'uninit') {
    if (typeof body.newAdminPassword !== 'string' || body.newAdminPassword.length < 6 || body.newAdminPassword.length > 128) {
      return json({ error: '首次初始化请设置 6~128 位的管理密码' }, 400);
    }
  } else if (hasNewPwd) {
    if (typeof body.newAdminPassword !== 'string' || body.newAdminPassword.length < 6 || body.newAdminPassword.length > 128) {
      return json({ error: '新管理密码长度必须为 6~128 位' }, 400);
    }
  }

  // 2. 前置校验多线路配置、兼容单条 hfRelayUrl 以及单一 Translate 模型配置（校验不通过直接 400，避免部分写入）
  let validatedRoutes = null;
  let validatedLegacyUrl = null;
  if (body.proxyRoutes !== undefined) {
    const check = validateAndSanitizeProxyRoutes(body.proxyRoutes);
    if (!check.ok) {
      return json({ error: check.error }, 400);
    }
    validatedRoutes = check.routes;
  } else if (typeof body.hfRelayUrl === 'string') {
    const trimmedLegacy = body.hfRelayUrl.trim();
    if (trimmedLegacy) {
      const urlCheck = normalizeProxyRouteUrl(trimmedLegacy);
      if (!urlCheck.ok) {
        return json({ error: urlCheck.error }, 400);
      }
      validatedLegacyUrl = urlCheck.url;
    } else {
      validatedLegacyUrl = '';
    }
  }

  const rawModelInput = body.translateModel !== undefined
    ? body.translateModel
    : (body.ultraModel !== undefined ? body.ultraModel : body.model);
  const translateModelCheck = normalizeModelIdInput(rawModelInput);
  if (!translateModelCheck.ok) {
    return json({ error: `同传模型配置无效：${translateModelCheck.error}` }, 400);
  }

  if (hasNewPwd && !env.ADMIN_PASSWORD) {
    const adminRec = await createAdminRecord(body.newAdminPassword);
    await kvPut(env, 'admin', adminRec);
  }

  const savedSettings = await withSettingsLock(async () => {
    const current = (await kvGet(env, 'settings')) || {};
    const next = { ...current };

    if (body.clearGeminiApiKey === true) {
      next.geminiApiKey = '';
      next.geminiApiKeyCleared = true;
    } else if (typeof body.geminiApiKey === 'string' && body.geminiApiKey.trim()) {
      next.geminiApiKey = body.geminiApiKey.trim();
      next.geminiApiKeyCleared = false;
    }

    if (typeof body.accessCode === 'string') {
      next.accessCode = body.accessCode.trim();
    }
    if (typeof body.targetLanguage === 'string' && body.targetLanguage.trim()) {
      next.targetLanguage = body.targetLanguage.trim();
    }

    if (translateModelCheck.mode === 'set') {
      next.translateModel = translateModelCheck.value;
    } else if (translateModelCheck.mode === 'clear') {
      delete next.translateModel;
    } else if (next.translateModel === undefined && typeof next.ultraModel === 'string' && next.ultraModel.trim()) {
      const migrated = normalizeModelIdInput(next.ultraModel);
      if (migrated.ok && migrated.mode === 'set') {
        next.translateModel = migrated.value;
      }
    }
    // 清理旧版双引擎冗余字段
    delete next.fixedModel;
    delete next.ultraModel;
    delete next.defaultEngine;

    if (validatedRoutes !== null) {
      next.proxyRoutes = validatedRoutes;
      next.hfRelayUrl = getFirstEnabledRouteUrl(validatedRoutes);
    } else if (validatedLegacyUrl !== null) {
      next.hfRelayUrl = validatedLegacyUrl;
      if (validatedLegacyUrl) {
        next.proxyRoutes = [
          {
            id: 'default',
            name: '默认反代线路',
            url: validatedLegacyUrl,
            enabled: true,
          },
        ];
      } else {
        next.proxyRoutes = [];
      }
    }

    await kvPut(env, 'settings', next);
    const resolvedRoutes = resolveStoredProxyRoutes(next, env);
    return {
      geminiApiKey: next.geminiApiKeyCleared ? '' : (next.geminiApiKey || env.GEMINI_API_KEY || ''),
      accessCode: typeof next.accessCode === 'string' ? next.accessCode : env.ACCESS_CODE || '',
      targetLanguage: next.targetLanguage || env.TARGET_LANGUAGE || 'en',
      translateModel: resolveStoredTranslateModel(next, env),
      proxyRoutes: resolvedRoutes,
      hfRelayUrl: getFirstEnabledRouteUrl(resolvedRoutes),
    };
  });

  const masked = formatMaskedAdminSettings(savedSettings, env);
  return json({
    ok: true,
    ...masked,
    settings: masked,
  });
}

// ---------- /api/ui-config (Headless CMS + 严格 Schema & XSS 过滤) ----------
function validateAndSanitizeUiConfig(body) {
  if (!isPlainObject(body)) {
    return { ok: false, error: '无效的 JSON 配置对象' };
  }
  const entries = Object.entries(body);
  if (entries.length > MAX_UI_CONFIG_KEYS) {
    return { ok: false, error: `UI 配置键数量超出上限 (${MAX_UI_CONFIG_KEYS})` };
  }

  const sanitized = {};
  for (const [k, item] of entries) {
    if (!VALID_CMS_KEY_RE.test(k) || FORBIDDEN_KEYS.has(k)) {
      return { ok: false, error: `非法的 CMS 配置键名: ${k.slice(0, 32)}` };
    }
    if (!isPlainObject(item)) {
      return { ok: false, error: `配置项 "${k}" 必须为对象` };
    }

    const cleanItem = {};
    for (const [field, val] of Object.entries(item)) {
      if (field === 'icon') {
        if (typeof val !== 'string' || !VALID_ICON_RE.test(val.trim())) {
          return { ok: false, error: `配置项 "${k}.icon" 必须是合法的图标标识` };
        }
        cleanItem.icon = val.trim();
      } else if (field === 'text' || field === 'placeholder' || field === 'hint') {
        if (!isPlainObject(val)) {
          return { ok: false, error: `配置项 "${k}.${field}" 必须为多语言映射对象` };
        }
        const cleanLangMap = {};
        for (const [lang, str] of Object.entries(val)) {
          if (!VALID_LANG_KEY_RE.test(lang) || FORBIDDEN_KEYS.has(lang)) {
            return { ok: false, error: `配置项 "${k}.${field}" 含非法语言键: ${lang}` };
          }
          if (typeof str !== 'string') {
            return { ok: false, error: `配置项 "${k}.${field}.${lang}" 必须为字符串` };
          }
          if (str.length > MAX_TEXT_LEN) {
            return { ok: false, error: `配置项 "${k}.${field}.${lang}" 超出最大长度 (${MAX_TEXT_LEN})` };
          }
          if (DANGEROUS_TEXT_RE.test(str)) {
            return { ok: false, error: `配置项 "${k}.${field}.${lang}" 包含非法 HTML/脚本标签，已拦截` };
          }
          cleanLangMap[lang] = str;
        }
        cleanItem[field] = cleanLangMap;
      } else {
        return { ok: false, error: `配置项 "${k}" 包含不支持的字段: ${field}` };
      }
    }
    sanitized[k] = cleanItem;
  }

  return { ok: true, sanitized };
}

async function handleUiConfig(request, env) {
  if (request.method === 'GET') {
    const custom = (await kvGet(env, 'ui_config')) || null;
    return json({ custom });
  }

  if (request.method === 'PUT') {
    if (!env?.TRANSLATE_KV) {
      return json({ error: '尚未绑定 KV，无法持久化存储 UI 配置。' }, 503);
    }
    const rl = await checkRateLimit(request, env, 'admin');
    if (rl.blocked) {
      return json(
        { error: '管理密码尝试次数过多，请 5 分钟后再试', retryAfterSec: rl.retryAfterSec },
        429,
        { 'retry-after': String(rl.retryAfterSec) }
      );
    }

    const auth = await adminAuth(request, env);
    if (auth === 'bad') {
      await recordAuthFailure(env, rl.key);
      return json({ error: '管理密码错误，无权修改 UI 配置' }, 401);
    }
    if (auth === 'uninit') {
      return json({ error: '尚未初始化管理密码，请先在管理后台设置' }, 400);
    }
    clearAuthFailure(rl.key);

    const rawText = await request.text().catch(() => '');
    const byteLen = new TextEncoder().encode(rawText).byteLength;
    if (byteLen === 0) {
      return json({ error: '请求体不能为空' }, 400);
    }
    if (byteLen > MAX_UI_CONFIG_BYTES) {
      return json({ error: `UI 配置体积超限（最大 ${MAX_UI_CONFIG_BYTES / 1024} KB）` }, 413);
    }

    let body = null;
    try {
      body = JSON.parse(rawText);
    } catch (_) {
      return json({ error: '无效的 JSON 配置' }, 400);
    }

    const check = validateAndSanitizeUiConfig(body);
    if (!check.ok) {
      return json({ error: check.error }, 400);
    }

    await kvPut(env, 'ui_config', check.sanitized);
    return json({ ok: true, message: 'UI 配置已成功保存到 KV', custom: check.sanitized });
  }

  return json({ error: 'Method Not Allowed' }, 405);
}

// ---------- /api/health & /api/probe-proxy (管理端单条/批量反代连通性探活，防 SSRF) ----------
async function probeSingleProxyUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { valid: false, ok: false, status: 0, rttMs: 0, targetUrl: '', error: '请提供反代服务器地址' };
  }

  let normalized = trimmed
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://')
    .replace(/\/ws(\/.*)?$/i, '');
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) {
    normalized = `https://${normalized}`;
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch (_) {
    return { valid: false, ok: false, status: 0, rttMs: 0, targetUrl: '', error: '反代地址 URL 格式无效' };
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || isBlockedHost(parsed.hostname)) {
    return { valid: false, ok: false, status: 0, rttMs: 0, targetUrl: '', error: '不允许探测内网或非法协议地址' };
  }

  const targetUrl = `${parsed.origin}/`;
  const t0 = Date.now();
  try {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(4500),
    });
    const rttMs = Date.now() - t0;
    const reachable = resp.status >= 200 && resp.status < 500;
    return {
      valid: true,
      ok: reachable,
      status: resp.status,
      rttMs,
      targetUrl,
      error: reachable ? '' : `反代节点返回异常状态码 HTTP ${resp.status}`,
    };
  } catch (err) {
    return {
      valid: true,
      ok: false,
      status: 0,
      rttMs: Date.now() - t0,
      targetUrl,
      error: err?.message || '连接反代节点超时或不可达',
    };
  }
}

async function handleProbeProxy(request, env) {
  if (request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);

  const rl = await checkRateLimit(request, env, 'admin');
  if (rl.blocked) {
    return json(
      { error: '管理密码尝试次数过多，请 5 分钟后再试', retryAfterSec: rl.retryAfterSec },
      429,
      { 'retry-after': String(rl.retryAfterSec) }
    );
  }

  const auth = await adminAuth(request, env);
  if (auth === 'bad') {
    if (request.headers.get('x-admin-password')) {
      await recordAuthFailure(env, rl.key);
    }
    return json({ error: '管理密码错误，无权调用反代探活' }, 401);
  }
  clearAuthFailure(rl.key);

  const body = await request.json().catch(() => ({}));

  // 批量模式：支持 { routes: [{ id?, name?, url }] } 或 { urls: [url1, url2] }（最多 12 条）
  const batchInput = Array.isArray(body?.routes)
    ? body.routes
    : (Array.isArray(body?.urls) ? body.urls.map((u) => ({ url: u })) : null);

  if (batchInput !== null) {
    if (batchInput.length === 0) {
      return json({ ok: true, results: [] });
    }
    if (batchInput.length > MAX_PROXY_ROUTES) {
      return json({ ok: false, error: `单次批量探活最多支持 ${MAX_PROXY_ROUTES} 条线路` }, 400);
    }
    const results = await Promise.all(
      batchInput.map(async (item, idx) => {
        const rawUrl = isPlainObject(item) ? item.url : item;
        const r = await probeSingleProxyUrl(rawUrl);
        return {
          id: isPlainObject(item) && typeof item.id === 'string' ? item.id : `route_${idx + 1}`,
          name: isPlainObject(item) && typeof item.name === 'string' ? item.name : '',
          url: String(rawUrl || '').trim(),
          ok: r.ok,
          status: r.status,
          rttMs: r.rttMs,
          targetUrl: r.targetUrl,
          error: r.error,
        };
      })
    );
    return json({ ok: true, results });
  }

  // 单条模式：{ url }（100% 兼容旧调用）
  const r = await probeSingleProxyUrl(body?.url);
  if (!r.valid) {
    return json({ ok: false, error: r.error }, 400);
  }
  return json({
    ok: r.ok,
    status: r.status,
    rttMs: r.rttMs,
    targetUrl: r.targetUrl,
    error: r.error,
  });
}

export default {
  async fetch(request, env) {
    try {
      const { pathname } = new URL(request.url);
      switch (pathname) {
        case '/api/config':
          return await handleConfig(request, env);
        case '/api/key':
          return await handleKey(request, env);
        case '/api/admin':
          return await handleAdmin(request, env);
        case '/api/ui-config':
          return await handleUiConfig(request, env);
        case '/api/health':
          return json({ ok: true, kvBound: !!env?.TRANSLATE_KV, ts: Date.now() });
        case '/api/probe-proxy':
          return await handleProbeProxy(request, env);
      }
      if (!env?.ASSETS) {
        return json({ error: 'Not Found' }, 404);
      }
      return await env.ASSETS.fetch(request);
    } catch (err) {
      if (err instanceof WorkerHttpError) {
        return json({ error: err.message, ...err.extra }, err.status);
      }
      return json(
        { error: '服务端内部临时异常，请稍后重试', detail: err?.message || 'Internal Error' },
        500
      );
    }
  },
};
