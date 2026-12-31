# 部署与串联指南

> Cloudflare Pages 网页直接上传**不支持 `functions/` 目录**，因此后端已整合为单文件 `_worker.js`（Pages 高级模式），直接位于部署 zip 根目录即可运行，**无需构建步骤**。

默认同传模型为 **`models/gemini-4-live-translate`**（上行 `16kHz / 16bit PCM`，下行 `24kHz / 16bit PCM`），可通过管理后台随时热更新，无需重新部署。

---

## 一、打包部署文件

在项目根目录执行（仅依赖 Python 标准库）：

```bash
python scripts/pack.py
# 或使用 npm script：
npm run pack
```

脚本会将 `public/` 下的 8 个文件（`_worker.js`、`index.html`、`admin.html`、`app.js`、`ui-cms.js`、`capture-worklet.js`、`playback-worklet.js`、`style.css`）扁平打包到 `dist/deploy.zip`，并自动执行 `testzip()` 完整性校验。支持通过 `--out <路径>` 自定义输出位置。

---

## 二、Cloudflare Pages 部署与 KV 绑定

1. **首次上传**
   - 登录 Cloudflare 控制台 → **Workers & Pages** → **创建** → **Pages** → **直接上传**。
   - 拖入 `dist/deploy.zip` 并完成部署。
2. **创建并绑定 KV 命名空间**
   - 控制台 → **存储和数据库** → **KV** → 创建命名空间（名称可自定义，例如 `translate-kv`）。
   - 回到该 Pages 项目 → **设置** → **绑定** → **添加** → **KV 命名空间**：
     - **变量名称必须填 `TRANSLATE_KV`**；
     - 选择刚才创建的命名空间（生产环境）。
3. **重新部署一次**
   - 绑定仅对新部署生效。前往 **部署** → **创建新部署** → 再次上传 `dist/deploy.zip`。

### 可选环境变量（Pages → 设置 → 环境变量）

未配置时均以管理后台 KV 数据或默认值生效：

| 变量名 | 说明 |
| --- | --- |
| `GEMINI_API_KEY` | 兜底 Gemini API Key（后台清空或保存新 Key 后以 KV 状态为准） |
| `ACCESS_CODE` | 前台访问码兜底值（**强烈建议设置**） |
| `ADMIN_PASSWORD` | 固定管理密码（设置后覆盖 KV 中的密码哈希） |
| `ALLOW_OPEN_KEY` | 设为 `1` 才会允许未设置访问码时匿名下发 Key（**生产环境不推荐**） |
| `TARGET_LANGUAGE` | 默认目标语言代码（默认 `en`，粤语使用 `yue`） |
| `GEMINI_TRANSLATE_MODEL` | 默认翻译模型（默认 `models/gemini-4-live-translate`） |
| `HF_RELAY_URL` | 默认单条反代地址兜底 |

---

## 三、管理后台初始化

访问 `https://<your-project>.pages.dev/admin.html`：

1. **首次设置管理密码**：输入 **6–128 位**强密码并保存（服务端采用 `PBKDF2-SHA256` 加盐哈希存储于 KV，并启用内存 + KV 双层防爆破限流）。
2. **填写 Gemini API Key**：保存后管理页仅回显脱敏片段（前 4 位…后 4 位），支持随时更换或一键撤销。
3. **设置前台访问码**：**务必设置**。若未设置访问码，`/api/key` 默认返回 `403` 拒绝匿名下发明文 Key，防止公开网址被盗用额度。
4. **配置模型与默认目标语言**：默认 `models/gemini-4-live-translate`，支持热修改；如需粤语输出请选择 `yue`。
5. **配置反向代理线路（最多 12 条）**：
   - 添加线路名称与地址（支持 `https://` / `wss://` 公网域名，服务端内置 SSRF 防护拦截内网/回环地址）；
   - 点击探活按钮调用 `/api/probe-proxy` 检测节点连通性与 RTT；
   - 保存后前台仅通过 `/api/config` 获取线路标识与名称 `[{ id, name }]`，**真实反代 URL 仅在校验访问码后随 `/api/key` 内存下发**（隐藏真实节点地址，前端不写入本地存储）。
6. **界面文案定制（可选）**：访问 `/?edit=1` 并验证管理密码即可启用 Headless UI CMS 原位编辑器，修改保存至 KV（上限 `64KB`，内置纯文本 Schema 校验防 XSS）。

---

## 四、连接路线对比

前台「路线与设备」抽屉提供两种连接路线：

| 对比项 | 反代路线（推荐） | 直连路线 |
| --- | --- | --- |
| 链路 | 浏览器 → 反代节点（TLS 转发） → Google | 浏览器 → Google |
| 节点 URL 保护 | 公开接口不暴露真实 URL，访问码校验后内存下发 | 不涉及反代 |
| 容灾能力 | 支持多节点自动测速与**双线并行热备**（12ms 交叉淡化接力） | 单链路 |
| 延迟与适用 | 可通过就近节点优化延迟，适合多设备/公网场景 | 跃点最少，适合直连网络稳定的可信设备 |

- 当用户自填自定义 API Key 时，`/api/key` 支持 `{ code, routesOnly: true }` 模式，仅拉取后台托管的反代线路而无需获取服务端 Key。
- 若某个节点不可达或出口所在区域不被目标 API 支持，可在后台禁用该节点或切换至其他节点/直连路线。

---

## 五、可选：自建反向代理（TLS 转发与容灾）

以下配置用于将 WebSocket 流量经自有域名 TLS 转发至 `generativelanguage.googleapis.com`，以实现多节点容灾与延迟优化。部署和使用请遵守当地法规及 Google API 服务条款。

请将示例中的 `your-domain.example.com` 替换为你自己的域名，并在完成 HTTPS 证书签发后，将 `https://your-domain.example.com` 填入管理后台的「反代线路」。

### Nginx 示例

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.example.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location /ws/ {
        proxy_pass https://generativelanguage.googleapis.com/ws/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host generativelanguage.googleapis.com;
        proxy_ssl_server_name on;

        # 实时双向音频流务必关闭缓冲并放宽空闲超时
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        return 200 "ok\n";
        add_header Content-Type text/plain;
    }
}
```

### Caddy 示例

```caddyfile
your-domain.example.com {
    @ws path /ws/*
    handle @ws {
        reverse_proxy https://generativelanguage.googleapis.com {
            header_up Host generativelanguage.googleapis.com
            flush_interval -1
        }
    }
    handle {
        respond "ok" 200
    }
}
```

仓库 `direct_lab/` 目录中还提供了以下参考实现，可根据自有托管平台按需参考：
- `direct_lab/cf_us_west_worker.js`（Worker 转发示例）
- `direct_lab/deno_relay_playground.js`（Deno 转发示例）
- `direct_lab/hf_space_relay/server.py`（FastAPI WebSocket 转发示例）

---

## 六、Zoom / 腾讯会议虚拟声卡串联（无共享屏幕）

通过虚拟声卡将同传控台的译音直接注入会议软件的麦克风输入，无需开启共享屏幕即可向参会者播报同传音频：

1. **安装虚拟声卡驱动**
   - **Windows**：安装 [VB-CABLE Virtual Audio Device](https://vb-audio.com/Cable/)（安装后会出现 `CABLE Input` 与 `CABLE Output`）。
   - **macOS**：安装 [BlackHole 2ch](https://existential.audio/blackhole/)。
2. **在同传控台设置音频路由**
   - 打开「路线与设备」抽屉：
     - **输入设备**：选择你的物理麦克风（建议使用心形指向动圈麦或指向性耳麦，距嘴 `2–4 cm` 近讲）或物理调音台线路输入；
     - **监听输出**：Windows 选择 `CABLE Input (VB-Audio Virtual Cable)`；macOS 选择 `BlackHole 2ch`；
   - 如需译员同时耳返监听，可在系统声音面板或音频路由工具（如 Voicemeeter / macOS 多输出设备）中将输出分路至耳机 + 虚拟声卡。
3. **在 Zoom / 腾讯会议中配置**
   - **麦克风**：Windows 选择 `CABLE Output (VB-Audio Virtual Cable)`；macOS 选择 `BlackHole 2ch`；
   - **扬声器**：选择译员佩戴的耳机（切勿外放，避免二次串音回传）；
   - **关闭会议软件过度降噪**：在 Zoom（原始声音/音乐模式）或腾讯会议（关闭强降噪/自动增益）中保持原音通过，防止译音尾音被误切；
   - **确保无共享屏幕**：无需共享任何标签页或系统音频即可稳定向会议输出 24kHz 译音。
4. **声学防回环检查**
   - 浏览器端在连接调音台或佩戴耳机时建议关闭「软降噪」，避免触发系统通话降质模式；
   - 如需紧急插入原声，可使用控台底部的「原声直出」按住透传按钮（双击或长按 `5s` 锁定，默认快捷键 `Space`）。

---

## 七、协议与现场声学参数速查

- **模型端点**：`models/gemini-4-live-translate`，WebSocket 路径 `/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`；
- **音频规格**：上行 `16kHz / 16bit PCM`，下行 `24kHz / 16bit PCM`；
- **近讲 EQ**：启用时 `130Hz` 四阶高通 + `280Hz`（`-6.5 dB`）低频搁架；关闭时保留 `100Hz` 四阶高通；
- **抗串音噪声门**：`15ms` 前瞻 + 双门限滞回（`close = 0.55 × open`）+ `5ms / 350ms / 80ms` 平滑包络 + `-34 dB` 衰减与 `-62 dBFS` 舒适底噪 + 最长 `320ms` 智能 Pre-Roll 前置回溯；
- **麦克风建议**：优先使用心形指向动圈麦或指向性降噪耳麦，避免使用笔记本/手机全向自带麦克风拾取环境反射与背景声；
- **稳定性**：内置建连前置缓冲、WebSocket 上行背压保护、断线指数退避重连与运行期屏幕常亮请求。
