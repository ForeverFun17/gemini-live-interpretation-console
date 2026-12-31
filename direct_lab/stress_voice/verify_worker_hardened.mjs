import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.resolve(__dirname, '../../public/_worker.js');
const workerMod = await import(pathToFileURL(workerPath).href);
const worker = workerMod.default;

function createMockKV(opts = {}) {
  const store = new Map();
  return {
    store,
    async get(k, type) {
      if (opts.throwOnGet) throw new Error('KV read failure');
      const v = store.get(k);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) {
      if (opts.throwOnPut) throw new Error('KV daily write limit exceeded (429)');
      store.set(k, v);
    },
  };
}

function makeEnv(kvOpts = {}, extra = {}) {
  return {
    TRANSLATE_KV: createMockKV(kvOpts),
    ASSETS: { fetch: async () => new Response('static asset', { status: 200 }) },
    ...extra,
  };
}

async function req(env, urlPath, method = 'GET', body = null, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== null) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!init.headers['content-type']) init.headers['content-type'] = 'application/json';
  }
  return worker.fetch(new Request(`https://app.pages.dev${urlPath}`, init), env);
}

async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

async function main() {
  console.log('=== Hardened public/_worker.js Comprehensive Verification ===');

  await test('T01: /api/config returns unified Gemini 4 Live Translate model, no dual-engine fields & hides proxy URLs', async () => {
    const env = makeEnv();
    await env.TRANSLATE_KV.put('settings', JSON.stringify({
      geminiApiKey: 'AIzaTestKey1234',
      accessCode: '',
      proxyRoutes: [{ id: 'sg', name: '新加坡主线', url: 'https://sg-secret.example.com', enabled: true }],
    }));
    const res = await req(env, '/api/config', 'GET');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.model, 'models/gemini-4-live-translate');
    assert.equal(data.translateModel, 'models/gemini-4-live-translate');
    assert.equal(data.defaultEngine, undefined);
    assert.equal(data.models, undefined);
    assert.equal(data.hfRelayUrl, undefined);
    assert.deepEqual(data.proxyRoutes, [{ id: 'sg', name: '新加坡主线' }]);
    assert.equal(data.openKeyBlocked, true);
    assert.equal(data.configured, true);
  });

  await test('T02: W01 - /api/key blocks anonymous key exfiltration (403) unless ALLOW_OPEN_KEY=1', async () => {
    const env = makeEnv();
    await env.TRANSLATE_KV.put('settings', JSON.stringify({ geminiApiKey: 'AIzaSecret9999', accessCode: '' }));
    const rBlocked = await req(env, '/api/key', 'POST', {}, { 'cf-connecting-ip': '1.1.1.1' });
    assert.equal(rBlocked.status, 403);
    const jBlocked = await rBlocked.json();
    assert.equal(jBlocked.key, undefined);
    assert.equal(jBlocked.requiresCode, true);

    const envOpen = makeEnv({}, { ALLOW_OPEN_KEY: '1' });
    await envOpen.TRANSLATE_KV.put('settings', JSON.stringify({ geminiApiKey: 'AIzaSecret9999', accessCode: '' }));
    const rOpen = await req(envOpen, '/api/key', 'POST', {}, { 'cf-connecting-ip': '1.1.1.2' });
    assert.equal(rOpen.status, 200);
    const jOpen = await rOpen.json();
    assert.equal(jOpen.key, 'AIzaSecret9999');
  });

  await test('T03: W02 - /api/key & /api/admin rate-limit after 10 failures (429 + Retry-After)', async () => {
    const env = makeEnv();
    await env.TRANSLATE_KV.put('settings', JSON.stringify({ geminiApiKey: 'AIzaSecret', accessCode: '8888' }));
    for (let i = 0; i < 10; i++) {
      const r = await req(env, '/api/key', 'POST', { code: '0000' }, { 'cf-connecting-ip': '2.2.2.2' });
      assert.equal(r.status, 401);
    }
    const r11 = await req(env, '/api/key', 'POST', { code: '8888' }, { 'cf-connecting-ip': '2.2.2.2' });
    assert.equal(r11.status, 429);
    assert.ok(Number(r11.headers.get('retry-after')) > 0);
    // Different IP is unaffected
    const rOther = await req(env, '/api/key', 'POST', { code: '8888' }, { 'cf-connecting-ip': '2.2.2.3' });
    assert.equal(rOther.status, 200);
  });

  await test('T04: W03 - PBKDF2-SHA256 (100k iter), legacy SHA-256 compat, and >=6 char enforced on change', async () => {
    const env = makeEnv();
    // Init with short pwd rejected
    const rShortInit = await req(env, '/api/admin', 'PUT', { newAdminPassword: '123' }, { 'cf-connecting-ip': '3.3.3.1' });
    assert.equal(rShortInit.status, 400);

    // Valid init stores PBKDF2-SHA256 record
    const rInit = await req(env, '/api/admin', 'PUT', { newAdminPassword: 'strongPassword123' }, { 'cf-connecting-ip': '3.3.3.1' });
    assert.equal(rInit.status, 200);
    const rec = JSON.parse(env.TRANSLATE_KV.store.get('admin'));
    assert.equal(rec.alg, 'pbkdf2-sha256');
    assert.equal(rec.iter, 100000);
    assert.equal(rec.salt.length, 32);

    // Subsequent password update with < 6 chars MUST be rejected
    const rShortChg = await req(env, '/api/admin', 'PUT', { newAdminPassword: 'a' }, { 'x-admin-password': 'strongPassword123', 'cf-connecting-ip': '3.3.3.1' });
    assert.equal(rShortChg.status, 400);

    // Old password still works
    const rGet = await req(env, '/api/admin', 'GET', null, { 'x-admin-password': 'strongPassword123', 'cf-connecting-ip': '3.3.3.1' });
    assert.equal(rGet.status, 200);

    // Legacy SHA-256 record compatibility
    const envLegacy = makeEnv();
    const legacySalt = 'legacy-salt-uuid';
    const legacyHash = await sha256Hex(`${legacySalt}:legacyPass88`);
    await envLegacy.TRANSLATE_KV.put('admin', JSON.stringify({ salt: legacySalt, hash: legacyHash }));
    const rLegacy = await req(envLegacy, '/api/admin', 'GET', null, { 'x-admin-password': 'legacyPass88', 'cf-connecting-ip': '3.3.3.2' });
    assert.equal(rLegacy.status, 200);
  });

  await test('T05: W04 - KV put() failure caught globally -> clean 503 JSON (no unhandled throw)', async () => {
    const env = makeEnv({ throwOnPut: true });
    const res = await req(env, '/api/admin', 'PUT', { newAdminPassword: 'password123', geminiApiKey: 'AIza123' }, { 'cf-connecting-ip': '4.4.4.4' });
    assert.equal(res.status, 503);
    assert.ok(res.headers.get('content-type').includes('application/json'));
    const data = await res.json();
    assert.ok(data.error.includes('KV'));
  });

  await test('T06: W05 - Concurrent PUT /api/admin serialized -> ZERO lost updates', async () => {
    const env = makeEnv();
    await req(env, '/api/admin', 'PUT', { newAdminPassword: 'password123', geminiApiKey: 'AIzaInit', accessCode: '1111' }, { 'cf-connecting-ip': '5.5.5.5' });
    const origGet = env.TRANSLATE_KV.get.bind(env.TRANSLATE_KV);
    env.TRANSLATE_KV.get = async (k, t) => {
      const val = await origGet(k, t);
      await new Promise((r) => setTimeout(r, 20));
      return val;
    };
    await Promise.all([
      req(env, '/api/admin', 'PUT', { hfRelayUrl: 'https://new-proxy.example.com' }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '5.5.5.5' }),
      req(env, '/api/admin', 'PUT', { accessCode: '9999' }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '5.5.5.5' }),
    ]);
    const finalSettings = JSON.parse(env.TRANSLATE_KV.store.get('settings'));
    assert.equal(finalSettings.hfRelayUrl, 'https://new-proxy.example.com');
    assert.equal(finalSettings.accessCode, '9999');
    assert.equal(finalSettings.geminiApiKey, 'AIzaInit');
  });

  await test('T07: W06 - /api/ui-config blocks XSS tags, >64KB payload, and invalid schema while allowing clean CMS', async () => {
    const env = makeEnv();
    await req(env, '/api/admin', 'PUT', { newAdminPassword: 'password123' }, { 'cf-connecting-ip': '6.6.6.6' });

    const rXss = await req(env, '/api/ui-config', 'PUT', {
      status_live: { text: { zh: '<img src=x onerror="alert(1)">' }, icon: 'none' },
    }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '6.6.6.6' });
    assert.equal(rXss.status, 400);

    const rScript = await req(env, '/api/ui-config', 'PUT', {
      status_live: { text: { zh: 'javascript:alert(1)' }, icon: 'none' },
    }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '6.6.6.6' });
    assert.equal(rScript.status, 400);

    // > 64KB payload rejected with 413
    const huge = {};
    for (let i = 0; i < 200; i++) huge[`key_${i}`] = { text: { zh: 'x'.repeat(400) }, icon: 'none' };
    const rHuge = await req(env, '/api/ui-config', 'PUT', huge, { 'x-admin-password': 'password123', 'cf-connecting-ip': '6.6.6.6' });
    assert.equal(rHuge.status, 413);

    // Clean payload accepted
    const rGood = await req(env, '/api/ui-config', 'PUT', {
      status_live: { text: { zh: '同传在线', en: 'On Air' }, icon: 'radio' },
      ph_code: { placeholder: { zh: '输入访问密码', en: 'Enter passcode' } },
    }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '6.6.6.6' });
    assert.equal(rGood.status, 200);
  });

  await test('T08: W07 - clearGeminiApiKey revokes key & PUT /api/admin returns latest masked snapshot', async () => {
    const env = makeEnv({}, { GEMINI_API_KEY: 'AIzaEnvFallbackKey' });
    const r1 = await req(env, '/api/admin', 'PUT', {
      newAdminPassword: 'password123',
      geminiApiKey: 'AIzaOldCompromisedKey',
      accessCode: '2026',
    }, { 'cf-connecting-ip': '7.7.7.7' });
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.geminiApiKeyMasked, 'AIza…dKey');
    assert.equal(j1.settings.hasGeminiApiKey, true);

    // Sending empty geminiApiKey preserves existing key (safe when updating other fields)
    const rKeep = await req(env, '/api/admin', 'PUT', { geminiApiKey: '', targetLanguage: 'ja' }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '7.7.7.7' });
    const jKeep = await rKeep.json();
    assert.equal(jKeep.geminiApiKeyMasked, 'AIza…dKey');
    assert.equal(jKeep.targetLanguage, 'ja');

    // Sending clearGeminiApiKey: true revokes key cleanly
    const rClear = await req(env, '/api/admin', 'PUT', { clearGeminiApiKey: true }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '7.7.7.7' });
    const jClear = await rClear.json();
    assert.equal(jClear.ok, true);
    assert.equal(jClear.geminiApiKeyMasked, '');
    assert.equal(jClear.settings.hasGeminiApiKey, false);

    // /api/key now returns 503 (no key configured)
    const rKey = await req(env, '/api/key', 'POST', { code: '2026' }, { 'cf-connecting-ip': '7.7.7.7' });
    assert.equal(rKey.status, 503);
  });

  await test('T09: /api/health & /api/probe-proxy SSRF protection', async () => {
    const env = makeEnv();
    const rHealth = await req(env, '/api/health', 'GET');
    assert.equal(rHealth.status, 200);
    assert.equal((await rHealth.json()).ok, true);

    for (const badUrl of ['http://127.0.0.1:7897', 'http://169.254.169.254/latest', 'http://192.168.1.1', 'http://localhost:8080']) {
      const rSsrf = await req(env, '/api/probe-proxy', 'POST', { url: badUrl });
      assert.equal(rSsrf.status, 400, `SSRF should block ${badUrl}`);
    }
  });

  await test('T10: Unified translateModel hot-config, prefix normalization, legacy KV migration, validation, reset & env fallback', async () => {
    const env = makeEnv();
    const hdrs = { 'x-admin-password': 'password123', 'cf-connecting-ip': '8.8.8.8' };

    // 1. Init admin & verify Gemini 4 Live Translate default (no legacy dual-engine fields)
    const rInit = await req(env, '/api/admin', 'PUT', { newAdminPassword: 'password123', accessCode: '2026' }, { 'cf-connecting-ip': '8.8.8.8' });
    assert.equal(rInit.status, 200);
    const jInit = await rInit.json();
    assert.equal(jInit.translateModel, 'models/gemini-4-live-translate');
    assert.equal(jInit.defaultModel, 'models/gemini-4-live-translate');
    assert.equal(jInit.fixedModel, undefined);
    assert.equal(jInit.ultraModel, undefined);
    assert.equal(jInit.defaultEngine, undefined);
    assert.equal(jInit.defaultModels, undefined);

    // 2. Update translateModel without models/ prefix -> auto-prepends models/ and reflects in /api/config
    const rUpd = await req(env, '/api/admin', 'PUT', {
      translateModel: 'gemini-3.5-live-translate-preview',
    }, hdrs);
    assert.equal(rUpd.status, 200);
    const jUpd = await rUpd.json();
    assert.equal(jUpd.translateModel, 'models/gemini-3.5-live-translate-preview');
    assert.equal(jUpd.settings.translateModel, 'models/gemini-3.5-live-translate-preview');

    const cfg1 = await (await req(env, '/api/config', 'GET')).json();
    assert.equal(cfg1.model, 'models/gemini-3.5-live-translate-preview');
    assert.equal(cfg1.translateModel, 'models/gemini-3.5-live-translate-preview');
    assert.equal(cfg1.defaultEngine, undefined);
    assert.equal(cfg1.models, undefined);

    // 3. Reject invalid / XSS / traversal / whitespace / control-char model IDs with 400 (must NOT corrupt KV)
    const badModels = [
      '<script>alert(1)</script>',
      'models/gemini..4',
      'models/bad model',
      'javascript:alert(1)',
      'models/foo"bar',
      'models/x\ny',
      'models/a',
      'models/onload=1',
      12345,
    ];
    for (const bad of badModels) {
      const rBad = await req(env, '/api/admin', 'PUT', { translateModel: bad }, hdrs);
      assert.equal(rBad.status, 400, `translateModel should reject ${JSON.stringify(bad)}`);
    }
    const cfgUnchanged = await (await req(env, '/api/config', 'GET')).json();
    assert.equal(cfgUnchanged.translateModel, 'models/gemini-3.5-live-translate-preview');

    // 4. Reset via empty string -> restores models/gemini-4-live-translate
    const rReset = await req(env, '/api/admin', 'PUT', { translateModel: '' }, hdrs);
    assert.equal(rReset.status, 200);
    const jReset = await rReset.json();
    assert.equal(jReset.translateModel, 'models/gemini-4-live-translate');
    const cfgReset = await (await req(env, '/api/config', 'GET')).json();
    assert.equal(cfgReset.model, 'models/gemini-4-live-translate');
    assert.equal(cfgReset.translateModel, 'models/gemini-4-live-translate');

    // 5. Legacy KV migration: old settings.ultraModel/fixedModel/defaultEngine migrates seamlessly and cleans up on PUT
    const envLegacyKv = makeEnv();
    await envLegacyKv.TRANSLATE_KV.put('settings', JSON.stringify({
      fixedModel: 'models/gemini-3.8-live',
      ultraModel: 'gemini-3.5-live-translate-preview',
      defaultEngine: 'fixed_voice',
      accessCode: '2026',
    }));
    const cfgLegacy = await (await req(envLegacyKv, '/api/config', 'GET')).json();
    assert.equal(cfgLegacy.model, 'models/gemini-3.5-live-translate-preview');
    assert.equal(cfgLegacy.translateModel, 'models/gemini-3.5-live-translate-preview');

    const rMigratedPut = await req(envLegacyKv, '/api/admin', 'PUT', {
      newAdminPassword: 'password123',
      targetLanguage: 'ja',
    }, { 'cf-connecting-ip': '8.8.8.9' });
    assert.equal(rMigratedPut.status, 200);
    const storedAfterPut = JSON.parse(envLegacyKv.TRANSLATE_KV.store.get('settings'));
    assert.equal(storedAfterPut.translateModel, 'models/gemini-3.5-live-translate-preview');
    assert.equal(storedAfterPut.fixedModel, undefined);
    assert.equal(storedAfterPut.ultraModel, undefined);
    assert.equal(storedAfterPut.defaultEngine, undefined);

    // Legacy request alias (ultraModel / model) still accepted when translateModel omitted
    const rAlias = await req(envLegacyKv, '/api/admin', 'PUT', {
      model: 'gemini-4-live-translate',
    }, { 'x-admin-password': 'password123', 'cf-connecting-ip': '8.8.8.9' });
    assert.equal(rAlias.status, 200);
    assert.equal((await rAlias.json()).translateModel, 'models/gemini-4-live-translate');

    // 6. Env fallback works (GEMINI_TRANSLATE_MODEL > GEMINI_ULTRA_MODEL > DEFAULT_TRANSLATE_MODEL)
    const envFallback1 = makeEnv({}, {
      GEMINI_TRANSLATE_MODEL: 'gemini-3.5-live-translate-preview',
      GEMINI_ULTRA_MODEL: 'models/gemini-legacy-ignored',
    });
    const cfgEnv1 = await (await req(envFallback1, '/api/config', 'GET')).json();
    assert.equal(cfgEnv1.model, 'models/gemini-3.5-live-translate-preview');
    assert.equal(cfgEnv1.translateModel, 'models/gemini-3.5-live-translate-preview');

    const envFallback2 = makeEnv({}, {
      GEMINI_ULTRA_MODEL: 'gemini-3.5-live-translate-preview',
    });
    const cfgEnv2 = await (await req(envFallback2, '/api/config', 'GET')).json();
    assert.equal(cfgEnv2.model, 'models/gemini-3.5-live-translate-preview');
    assert.equal(cfgEnv2.translateModel, 'models/gemini-3.5-live-translate-preview');
  });

  console.log(`\nALL ${passed} HARDENED WORKER VERIFICATION TESTS PASSED!`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
