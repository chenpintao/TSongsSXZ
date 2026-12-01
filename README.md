# TSongsSXZ 校园点歌平台（MVP）

一个可运行的校园点歌平台原型，包含：

- **点歌端**：单文件 HTML，适配校园平板 WebView，支持身份桥接、歌曲搜索/选择、对象与祝福语提交、风控校验、状态页与今日结果公示。
- **管理端**：单文件 HTML，查看点歌记录、黑名单、开放时段/截止时间、音乐平台与 cookie、播放列表、日志、页面热更新。
- **后端**：Node.js + Express + SQLite（`node:sqlite`，无需额外原生依赖），提供加权随机抽歌、自动下载测试、定时抽歌与公示、ZIP 打包下载。
- **抽歌算法**：按 `sort.txt` 实现关键词权重、信用度、新鲜度、同歌惩罚、管理员选择、8–9 首/约 20 分钟约束。

## 快速启动

```bash
npm install
npm start
```

- 点歌端：<http://127.0.0.1:3000/song.html>
- 管理端：<http://127.0.0.1:3000/admin.html>
- 管理端使用**密码登录**，默认密码：`admin123`（启动日志会打印，生产请设置 `ADMIN_PASSWORD`）
- 旧版 `X-Admin-Token` 仍保留给脚本调用，默认 token：`tsongs-admin-2026`

开发调试（服务端开启开发模式后，点歌端不再校验 WebView，普通浏览器可直接打开，并使用假身份）：

```bash
DEV_MODE=1 npm start
```

然后打开：<http://127.0.0.1:3000/song.html>，无需 `?dev=1`；可用 `?uid=DEV002` 指定测试身份。

> Windows PowerShell 设置环境变量示例：
> `$env:DEV_MODE='1'; npm start`

## 环境变量

### 双击 HTML 使用

Windows 下先双击项目根目录的 `start.bat` 启动后端；如果要用普通浏览器测试点歌，双击 `start-dev.bat`（启用模拟身份，仅用于本地测试）。建议安装 Node.js 24 LTS，缺少项目依赖时脚本会自动安装。使用期间保持启动窗口打开，按 `Ctrl+C` 停止服务。

先启动后端，再双击 `web/song.html`（点歌端）或 `web/admin.html`（管理端），不必输入网址。两个文件都只是入口，完整 HTML 和内嵌 CSS 由服务器提供。点歌入口拉取并校验页面后在当前窗口加载，管理入口直接跳转到服务端页面。普通浏览器打开点歌端需要启用开发模式。

入口固定使用 `http://127.0.0.1:3000`，因此后端必须在打开文件的同一台设备上运行。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 服务端口 |
| `SERVER_ORIGIN` | `http://127.0.0.1:3000` | 点歌端硬编码的内网地址，部署时改为实际 IP |
| `ADMIN_TOKEN` | `tsongs-admin-2026` | 兼容脚本的旧版管理 token |
| `ADMIN_PASSWORD` | `admin123` | 管理端登录密码 |
| `IDENTITY_SECRET` | `tsongs-identity-dev-secret` | 与平板身份签名共享密钥 |
| `SESSION_SECRET` | `tsongs-session-dev-secret` | 会话 token 签名密钥 |
| `DEV_MODE` | `0` | 为 `1` 时允许 `?dev=1` 假身份，并提供 `/api/dev/identity` |
| `VERIFY_IDENTITY` | `1` | 为 `0` 时跳过平板身份签名校验（仅调试） |
| `TSONGS_DB` | `data/tsongs.db` | SQLite 文件路径 |

## 在线音乐源

音乐源适配器内置于 TSongsSXZ，不依赖 NovaCore 或 Python。直接运行 `start.bat` 或 `start-dev.bat` 即可。在线音乐仍需联网，部分下载依赖第三方接口；JOOX 需自行设置 `JOOX_TOKEN`。如需使用已有的兼容代理，可选配：

```powershell
$env:MUSIC_API_BASE_URL = 'http://127.0.0.1:8000/__nova__/api/music'
.\start-dev.bat
```

在管理端的配置里选择网易云、QQ 音乐、酷我、酷狗或 JOOX 并保存。不接上游时请选择「模拟曲库」。点歌提交时检查音频能否下载，管理端导出 ZIP 时按歌曲原来源取音频；失败曲目列在 `download-errors.txt`。没有加入试听或歌词功能。

## 构建点歌端可信哈希

点歌端只接受通过可信哈希校验的页面。修改服务端模板 `views/song.html` 后执行：

```bash
npm run build:page
```

脚本会计算规范化 HTML 的 SHA-256，写入 `TRUSTED_HASHES`，更新数据库中的活动页面，并刷新 `web/song.html` 的入口校验值。已经发出的点歌入口文件需要同步替换。

规范化规则：将 `const TRUSTED_HASHES = {...};` 替换为空对象后再计算哈希，避免自引用。

## 主要接口

### 点歌端

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/status` | 点歌进行中 / 暂停 / 今日结果 / 黑名单公示 |
| GET | `/api/latest-page?version=v1` | 拉取最新单 HTML 与 SHA-256 校验值 |
| GET | `/api/dev/identity?uid=DEV001` | 开发模式假身份 |
| POST | `/api/session` | 校验平板身份签名，签发会话 token |
| GET | `/api/music/search?q=` | 歌曲搜索（缓存 5 分钟，禁止歌词搜索） |
| POST | `/api/songs` | 提交点歌（每日 2 次、下载测试、风控） |
| GET | `/api/results` | 今日公示结果，不显示点歌来源 |

### 管理端（先用密码登录，后续请求带 `Authorization: Bearer <token>`；旧版 `X-Admin-Token` 仍兼容）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/login` | 密码登录，返回 8 小时有效的管理 token |
| GET | `/api/admin/overview` | 概览统计 |
| GET | `/api/admin/requests` | 点歌记录 |
| GET/POST/DELETE | `/api/admin/blacklist` | 黑名单管理（singer + name） |
| GET/PUT | `/api/admin/config` | 配置管理 |
| GET | `/api/admin/playlist` | 当日播放列表 |
| POST | `/api/admin/select` | 执行加权抽歌 |
| POST | `/api/admin/publish` | 公示今日结果 |
| POST | `/api/admin/playlist/manual` | 标记管理员选择 |
| GET | `/api/admin/download` | 下载当日歌曲 ZIP |
| GET | `/api/admin/logs` | 操作日志 |
| POST | `/api/admin/page?version=v2` | 上传热更新 HTML（需同步可信哈希） |

## 抽歌逻辑说明

1. 先排除黑名单（`singer + name` 规范化匹配）。
2. 关键词权重 `K`：正向词加分、负向词扣分、具体性 `L` 加 0.2，裁剪到 `[0,3]`；命中排除词或负向和 ≥1.5 时 `K=0`。
   - 产品特殊要求：祝福语为“天天开心”时 `K` 被压到 `0.05`，优先级最低但不完全剔除。
3. 信用度 `C = clamp(1 + (credit-80)/50, 0.2, 2) × srcCredit`；`credit < 60` 或来源信用为 0 时剔除。
4. 新鲜度 `F = max(0.2, exp(-小时差 / 72))`。
5. 同歌惩罚 `D = 1 / (1 + 0.5m)`，`m` 为同歌名其他未抽条目数。
6. `W = K × C × F × D`，`W ≤ 0` 剔除。
7. 管理员手工选择先入列，再按 `W` 轮盘赌抽歌；每次抽中后同歌名条目权重乘以 `0.25`，若配置不允许同歌重复则直接置 0。
8. 达到 `maxSongs`（默认 9）或已抽至少 `minSongs`（默认 8）且总时长达到目标时长 90%（默认 20 分钟 × 0.9）后停止。

## 安全与内网注意事项

- 点歌端默认强制 WebView 环境；仅当服务端处于开发模式时跳过 WebView 校验，方便普通浏览器调试。身份由 JSBridge 提供（开发模式可用假身份），后端校验 HMAC 签名后签发短期会话 token。
- 所有操作写 SQLite 日志；管理端 token、身份密钥、会话密钥均来自环境变量。
- 内网无 HTTPS：点歌端内置可信哈希白名单，热更新必须同时通过“返回哈希一致”和“哈希在白名单中”双重校验，否则进入 error 页面。
- 音乐平台 API 与会员 cookie 由管理端配置；MVP 使用内置 mock 曲库与占位音频文件，真实平台适配器接入点在 `server/music.js`。
- 服务端在截止后定时自动抽歌并公示，也可在管理端手动执行。
- 生产部署前请替换所有默认密钥、修改点歌端硬编码 IP，并将真实音乐平台适配器接入 `music.search` / `music.downloadBuffer`。

## 测试

```bash
npm test
```
