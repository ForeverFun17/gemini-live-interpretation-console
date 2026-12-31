# Gemini Live 实时同声传译控台

零构建、单文件 `_worker.js` 部署的实时同声传译 Web 控制台，基于 **Google Gemini Live API**（默认 `models/gemini-4-live-translate`）构建，面向线上会议、多语直播与多人对话场景提供低延迟音频采集、声学防串音处理、多角色音色热切、多节点反向代理容灾与 Headless UI CMS 管理能力。

> **English Summary:** A zero-build, single-file Cloudflare Pages Worker (`_worker.js`) web console for real-time speech-to-speech simultaneous interpretation powered by Gemini Live (`models/gemini-4-live-translate`). Features 85 target languages (including Cantonese `yue`), 30 voices with a multi-role hot-session pool and parallel playback guide rails, browser-side AudioWorklet DSP (proximity EQ, hysteresis noise gate with pre-roll, WSOLA pitch-preserving catch-up), multi-route reverse-proxy latency probing with dual-line hot standby (proxy URLs gated behind access-code verification), and a built-in Headless UI CMS with KV-backed admin controls.

---

> [!WARNING]
> **安全提醒（部署前必读）**
>
> - 首次部署后请立即打开 `/admin.html` **设置强管理密码（6–128 位）并配置前台访问码**。
> - 服务端在配置了 API Key 但未设置访问码时，默认会拒绝匿名下发明文 Key（可通过管理后台补设访问码恢复；**切勿公开裸奔 API Key**）。
> - **切勿将真实 Gemini API Key、管理密码、访问码或私有反代节点地址提交到 Git 仓库**。
> - 详情与漏洞上报流程见 [SECURITY.md](SECURITY.md)。

---

## 核心功能

- **统一实时翻译引擎**：默认接入 `models/gemini-4-live-translate`，支持在管理后台直接调整模型 ID 并即时生效；上行 `16kHz / 16bit PCM`，下行 `24kHz / 16bit PCM`。
- **多语种支持**：内置 **85** 种目标语种（含粤语 `yue` 等），支持可选「目标语回传」透传原语音频。
- **30 种音色与多角色热池**：提供 **30** 种预置播报音色（另加 `auto` 跟随原声韵律）；开启「多音色」后支持 **2–6 个**可自定义角色快捷键槽位（默认 `Q / W / E / R`）、热连接保活池、平行播放导轨以及手动「新声延迟」滑块（`0.0s–3.0s`，步进 `0.1s`）。
- **专业声学采集与防串音链路（AudioWorklet DSP）**：
  - **近讲 EQ**：启用时应用 `130Hz` 四阶高通 + `280Hz`（`-6.5 dB`）低频搁架削减（关闭时保留 `100Hz` 四阶高通），后端串联动态压缩器与 2x 过采样软限幅；
  - **抗串音噪声门**：`15ms` 前瞻缓冲 + 双门限滞回（关门阈值 = `0.55 ×` 开门阈值）+ `5ms Attack / 350ms Hold / 80ms Release` 平滑包络 + `-34 dB` 衰减与 `-62 dBFS` 舒适底噪，避免硬切爆音；
  - **智能 Pre-Roll 前置回溯**：静音开门瞬间按 `16ms` 微窗回溯最长 `320ms`（保底 `128ms`）原始音频并施加 `8ms` 半汉宁淡入，防止句首吞字；
  - **原声直出透传**：支持按住透传原声（双击或长按 `5s` 锁定，热键可自定义，默认 `Space`）。
- **单节点环形 FIFO 播放与保调追赶**：单一 AudioWorklet 消费节点避免叠音；支持 `0.08s–2.40s` 多档防卡顿缓冲、静音段优先压缩与基音周期对齐 WSOLA 保调追赶（上限 `1.35x`）、`15ms` 平滑淡出清空与切线 `12ms` Hann 交叉淡化接力。
- **多反代线路测速与双线并行热备**：
  - 后台最多托管 **12** 条反向代理线路，支持自动测速择优与管理端 SSRF 防护探活（`/api/probe-proxy`）；
  - **线路地址保护**：公开接口 `/api/config` 仅返回线路标识与名称 `[{ id, name }]`，真实节点 URL 仅在通过访问码校验后由 `/api/key`（含 `routesOnly: true` 模式）在内存中下发，不写入 `localStorage`；
  - 可选开启「双线并行」热备，主路异常或持续高延迟时配合看门狗无缝切换至备线。
- **Headless UI CMS 与管理后台**：
  - `/admin.html` 支持 `PBKDF2-SHA256` 密码鉴权、内存 + KV 双层滑窗防爆破限流、密钥撤销与脱敏回显；
  - 支持 `?edit=1` 原位可视化文案与图标编辑（内置 SVG 图标库），云端 `/api/ui-config` 实施 `64KB` 上限与纯文本 Schema 校验防 XSS；
  - 底部提供实时健康度、RTT 统计（实时/均/低/高）、线路负载与上下行流量遥测，以及双语实时监听字幕台。
- **会议软件串联**：配合 VB-Cable / BlackHole 虚拟声卡即可无共享屏幕接入 Zoom、腾讯会议等线上会议（详见 [DEPLOY.md](DEPLOY.md)）。

---

## 系统架构

```mermaid
flowchart LR
    Mic["麦克风 / 系统内录"] --> PreDSP["AudioWorklet 采集链 (近讲EQ / 噪声门 / Pre-Roll 16kHz PCM)"]
    PreDSP --> Console["浏览器同传控台 (app.js + ui-cms.js)"]
    Console -- "GET /api/config (线路列表)" --> Worker["Cloudflare Pages (_worker.js)"]
    Console -- "POST /api/key (访问码校验)" --> Worker
    Worker <--> KV[("TRANSLATE_KV")]
    Console -. "直连路线 (可选)" .-> Gemini["Gemini Live API (models/gemini-4-live-translate)"]
    Console -- "反代 / 双线并行热备 (TLS 转发)" --> Proxy["用户自建反向代理节点"]
    Proxy --> Gemini
    Gemini -- "24kHz PCM + 双语字幕" --> Console
    Console --> PlayDSP["AudioWorklet 播放链 (FIFO / WSOLA 追赶 / 平行导轨)"]
    PlayDSP --> Out["监听耳机 / 虚拟声卡 (Zoom / 腾讯会议)"]
```

---

## 快速开始与部署

### 1. 打包部署产物

无需 `npm install` 或前端构建，仓库零运行时依赖：

```bash
npm run pack
# 等价于：python scripts/pack.py
```

产物位于 `dist/deploy.zip`（根目录直接包含 `public/` 下的 8 个文件与 `_worker.js`，并自动执行 `zipfile.testzip()` 完整性校验）。

### 2. 上传 Cloudflare Pages 与绑定 KV

完整步骤（含 `TRANSLATE_KV` 绑定、后台初始化、可选 Nginx/Caddy 反向代理配置、Zoom / 腾讯会议虚拟声卡串联）请参阅 **[DEPLOY.md](DEPLOY.md)**。

---

## 本地校验与测试

环境要求：Node.js 20+（CI 使用 Node.js 22）、Python 3.12+（仅使用标准库）。

```bash
# 1. JS 语法与脚本编译检查（含 admin.html 内联脚本与 scripts/pack.py）
npm run check

# 2. 运行全部 4 套自动化测试套件
npm test

# 3. 打包并校验 dist/deploy.zip
npm run pack
```

也可单独运行某一套测试：

```bash
npm run test:dsp         # AudioWorklet 采集/播放/WSOLA/Pre-Roll 验证
npm run test:regression  # 控台端到端回归测试
npm run test:multirole   # 多角色热池与平行导轨压力验证
npm run test:worker      # _worker.js 安全鉴权/限流/CMS/SSRF 验证
```

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `public/` | 零构建部署目录（`_worker.js`、`index.html`、`admin.html`、`app.js`、`ui-cms.js`、`capture-worklet.js`、`playback-worklet.js`、`style.css`） |
| `scripts/pack.py` | 标准库跨平台打包与完整性校验脚本（输出 `dist/deploy.zip`） |
| `direct_lab/` | DSP、多角色并发、Worker 安全测试套件及可选中转参考脚本 |
| `.github/workflows/ci.yml` | GitHub Actions 自动检查（Node.js 22 + Python 3.12） |
| `DEPLOY.md` | Cloudflare Pages 部署、反向代理配置与虚拟声卡串联指南 |
| `SECURITY.md` | 安全模型、私钥保护与漏洞私密上报说明 |
| `CONTRIBUTING.md` | 贡献指南与 PR 自检清单 |

---

## 合规与使用说明

本项目中的「反向代理 / TLS 转发 / 多节点容灾与延迟优化」属于常规网络工程机制，用于在复杂网络环境下改善 WebSocket 连接稳定性与容灾能力。请在部署和使用前自行确认遵守所在地法律法规、云服务商条款以及 Google Gemini API 服务条款。

---

## AI 协作说明

本项目的架构设计、声学处理思路与交互方案由作者主导；代码实现、自动化测试及文档整理借助了 AI 编程助手协作完成。项目已尽可能保持实现独立清晰，如无意中存在与现有开源作品相似的片段，欢迎通过 Issue 或 [SECURITY.md](SECURITY.md) 中所述的私密渠道联系处理。

---

## 社区与友链

- [LINUX DO](https://linux.do/) — 新的理想型社区

---

## 许可证

本项目基于 **[MIT License](LICENSE)** 开源。
