import asyncio
import json
import os
import subprocess
import sys
import time
import websockets

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

API_KEY = os.environ.get("GEMINI_API_KEY", "")
PROXY = os.environ.get("UPSTREAM_PROXY", "").strip() or None
WS_URL = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

NODE_EXTRACTOR = r"""
import { createAppSandbox } from './direct_lab/stress_fluency/harness.mjs';

async function captureSetup(engineMode, cadence, voice, lang, transcripts = true) {
  const sb = createAppSandbox({
    initialKey: 'AIzaTestKeyForExtraction',
    localStorage: {
      conn_mode: 'direct',
      preferred_engine_mode: engineMode,
      preferred_cadence: cadence,
      preferred_voice: voice,
      preferred_target_lang: lang,
    },
  });
  sb.elements.transcripts.checked = transcripts;
  sb.elements.targetLang.value = lang;
  sb.elements.voiceSelect.value = voice;
  await sb.advanceTime(25);
  const p = sb.elements.startBtn.onclick();
  await sb.advanceTime(30);
  await p;
  const ws = sb.getLatestWs();
  ws._serverOpen();
  await sb.advanceTime(10);
  const raw = ws.sentMessages[0].data;
  sb.destroy?.();
  return JSON.parse(raw);
}

const cases = [
  ['fixed_voice_balanced_Kore_en', 'fixed_voice', 'balanced', 'Kore', 'en', true],
  ['fixed_voice_instant_Charon_ja', 'fixed_voice', 'instant', 'Charon', 'ja', true],
  ['fixed_voice_complete_auto_zhCN', 'fixed_voice', 'complete', 'auto', 'zh-CN', false],
  ['ultra_low_latency_balanced_en', 'ultra_low_latency', 'balanced', 'Kore', 'en', true],
  ['ultra_low_latency_instant_zhCN', 'ultra_low_latency', 'instant', 'Charon', 'zh-CN', false],
];

const out = {};
for (const [label, eng, cad, voice, lang, tr] of cases) {
  out[label] = await captureSetup(eng, cad, voice, lang, tr);
}
console.log(JSON.stringify(out));
"""

async def verify_live_handshake(label: str, payload: dict) -> bool:
    t0 = time.perf_counter()
    try:
        async with websockets.connect(WS_URL, proxy=PROXY, open_timeout=10.0) as ws:
            await ws.send(json.dumps(payload))
            raw = await asyncio.wait_for(ws.recv(), timeout=8.0)
            msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
            ok = "setupComplete" in msg
            ms = (time.perf_counter() - t0) * 1000
            model = payload["setup"]["model"]
            print(f"  [{'PASS' if ok else 'FAIL'}] {label:34s} | model={model:38s} | {ms:4.0f}ms -> {msg}")
            return ok
    except websockets.exceptions.ConnectionClosed as e:
        print(f"  [CLOSED] {label} -> code={e.code}, reason={e.reason!r}")
        return False
    except Exception as e:
        print(f"  [ERR] {label} -> {type(e).__name__}: {e}")
        return False

async def main():
    if not API_KEY:
        print("请先设置环境变量 GEMINI_API_KEY 后再运行此脚本。")
        sys.exit(1)
    print("=== 1. Extracting Verbatim setup JSONs directly from public/app.js ===")
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", NODE_EXTRACTOR],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    payloads = json.loads(proc.stdout.strip())
    for label, p in payloads.items():
        s = p["setup"]
        gc = s["generationConfig"]
        print(f"  Extracted {label}: model={s['model']}, keys={list(s.keys())}, genCfgKeys={list(gc.keys())}")
        if "ultra_low_latency" in label:
            assert "speechConfig" not in gc, f"BUG: speechConfig leaked into ultra_low_latency!"
            assert gc["translationConfig"]["echoTargetLanguage"] is False, "BUG: echoTargetLanguage not False!"
        else:
            assert "translationConfig" not in gc, "BUG: translationConfig leaked into fixed_voice!"
            assert gc["speechConfig"]["voiceConfig"]["prebuiltVoiceConfig"]["voiceName"] != "auto", "BUG: 'auto' leaked as voiceName!"
            assert "automaticActivityDetection" in s["realtimeInputConfig"], "BUG: missing AAD!"
        assert "sessionResumption" in s, "BUG: missing sessionResumption!"

    print("\n=== 2. Live Gemini WebSocket Handshake Verification ===")
    all_ok = True
    for label, p in payloads.items():
        ok = await verify_live_handshake(label, p)
        all_ok = all_ok and ok

    if not all_ok:
        sys.exit(1)
    print("\nALL 5 LIVE HANDSHAKES FROM REAL public/app.js PASSED WITH ZERO 1007 ERRORS!")

if __name__ == "__main__":
    asyncio.run(main())
