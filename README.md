# TSongsSXZ 2.0 校园点歌平台

Node.js + Express + SQLite 校园点歌服务，提供三步点歌页面和管理控制台。

- 点歌端：点给谁 → 搜歌与黑名单查询 → 祝福确认；公告支持 Markdown 和 LaTeX。
- 管理端：点歌列表、今日播放、历史记录、歌曲黑名单、设置；侧栏支持折叠与移动端抽屉。
- 排播：按 `sort.txt` 加权，固定种子可复现，每日数量由 `dailySongs` 控制，管理员加入曲目优先。
- 下载：持久任务队列、重试、断点续传、自动换源、文件名模板、单曲与 ZIP 导出。
- 运维：配置迁移、审计日志哈希链、日志清理、页面哈希校验和 GitHub Release 更新。

## 启动

需要支持 `node:sqlite` 的 Node.js（package.json 要求 >=22.5.0；本项目测试使用 Node.js 24）。

```powershell
npm.cmd ci
$env:DEV_MODE='1'
npm.cmd run build:page
npm.cmd start
```

点歌端为 `http://127.0.0.1:3000/song.html`，管理端为 `http://127.0.0.1:3000/admin.html`。
Windows 也可使用 `start.bat` / `start-dev.bat`；服务启动后可打开 `web/song.html` 或 `web/admin.html`。

管理端“设置 → 更新 → 登录自启动”可为运行后端的 Windows 用户启用或关闭登录自启动。它使用该用户的注册表 Run 项，只有该用户登录后才启动，并非开机系统服务；需要允许当前用户访问注册表。注册项指向当前 Node 可执行文件和项目路径，移动项目或 Node 后需重新设置。登录启动不会继承启动后端时在命令行临时设置的环境变量，生产环境应另行安全配置必要变量；远程管理操作影响的是服务器上运行进程的账户，而非浏览器所在账户。关闭开关不会停止当前进程。

Windows x64 部署包可使用 `powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1` 生成在 `dist/`；构建需要 npm、已初始化的音乐服务源码、Go 和源码内的 vendor 依赖（也可用 `GO_EXE` 指向 Go 可执行文件），以及 `dependencies/nodejs-win-x64/` 中的 x64 Node.js 运行时和许可证。包内含 Node.js、生产依赖、音乐服务源码与编译后的托管服务，不含 Go 编译器、本地数据或凭据；具体部署要求见包内 `DEPLOY-WINDOWS.md`。这是 ZIP 部署包，不是安装程序。

初次初始化的管理密码默认是 `admin123`，也可通过 `ADMIN_PASSWORD` 设置。数据库创建后，修改密码请使用管理端的安全设置；重新设置环境变量不会覆盖已有认证记录。
开发模式提供模拟身份，仅供本地测试；部署时关闭 `DEV_MODE` 并配置 WebView 身份桥接。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `PORT` / `HOST` | 默认 `3000` / `0.0.0.0` |
| `SERVER_ORIGIN` | 服务地址；入口文件中的地址也需按部署环境配置 |
| `TSONGS_DB` | 默认 `data/tsongs.db` |
| `TSONGS_MASTER_KEY` | 32 字节密钥的 hex/base64；未设置时生成 `data/master.key` |
| `ADMIN_PASSWORD` | 首次初始化管理密码 |
| `IDENTITY_SECRET` / `SESSION_SECRET` | 身份与会话签名密钥，部署时设置独立随机值 |
| `ADMIN_TOKEN` | 可选的旧脚本管理凭据，默认不启用 |
| `DEV_MODE` / `VERIFY_IDENTITY` | 开发模式默认关闭，身份校验默认开启 |
| `TRUST_PROXY` | 仅在可信反向代理后设为 `1` |
| `TSONGS_DOWNLOAD_DIR` | 下载目录 |
| `MUSIC_API_BASE_URL` | 可选兼容音乐接口 |
| `GO_MUSIC_API_BASE_URL` | 可选 go-music-api 服务根地址，例如 `http://127.0.0.1:8080`；优先于 `MUSIC_API_BASE_URL` |
| `GO_MUSIC_DL_BASE_URL` / `GO_MUSIC_DL_TOKEN` | 可选下载服务适配入口 |
| `UPDATE_REPO` / `GITHUB_TOKEN` | 更新仓库 `owner/repo` / GitHub API 访问凭据 |
| `AUTO_RESTART` | 更新后自动重启开关 |

数据库、主密钥、下载、更新暂存与备份均属于运行数据，`data/` 不提交 Git。备份时保留数据库与其对应主密钥；丢失密钥将无法恢复加密字段。

## 时段、排播与黑名单

时间使用服务器本地时区。`sessionRollover` 默认 `05:00`，此前仍归属前一服务日。
例如开放窗口 `22:00-02:00`、截止 `01:30`，表示次日凌晨截止；不接受 `24:00`。
管理员可设置每日点歌次数、每日抽歌数量、暂停、下一次开放时间、对象与祝福的公开开关。

关键词、信用度、新鲜度与同歌惩罚构成权重；`天天开心` 保留低权重。固定种子和相同候选输入产生一致抽选结果。
抽选读取完整服务日候选集，不受管理列表分页上限影响；黑名单按歌手与歌名规范化匹配，不依赖来源平台。
截止后自动发布并加入下载队列；手动提前发布的歌单在截止后也会加入下载队列。
点歌人身份不展示在管理列表和公开歌单中。

## 音乐与下载

默认 `mock` 曲库用于本地测试，输出占位音频；它不能证明真实平台下载可用。
在线源包含网易云、QQ、酷我、酷狗和 JOOX，按管理端设置保存各源 cookie/token。
真实取流取决于上游接口、凭据和可用内容。预检失败允许提交，由管理员处理。

下载模板默认 `{name} - {artist}`。队列持久保存状态，重启后恢复未完成任务；失败可重试、取消或删除。
ZIP 包含音频、`manifest.json`、`playlist.m3u`、`songs.csv`；失败时另附 `errors.json`。
本实现借鉴 go-music-dl 的队列和下载流程，不将第三方服务配置等同于完整协议兼容认证。

本机托管使用 `server/go-music-api`（[上游项目](https://github.com/guohuiyuan/go-music-api)，AGPL-3.0）及其本地补丁。使用 Go 1.25+ 执行 `npm.cmd run build:music`（可用 `GO_BIN` 指向编译器），然后在管理页音乐源中启用。若 `vendor/modules.txt` 存在，构建使用项目内依赖；依赖和 `go.mod`/`go.sum` 更改后在该目录执行 `go mod vendor` 更新，确认后一起保留。源码作为普通目录纳入 TSongs，独立检查上游更新，合并时保留本地补丁并更新 `TSR-BASE.json`。详见 `MUSIC-INTEGRATION.md`。

托管进程使用随机令牌并只监听本机，Cookie 保存在 `data/go-music-api/cookies.json`，不是数据库加密字段；必须使用操作系统权限保护。音源可用性取决于平台和账号。Go 编译器不在部署包内；现有 Windows 安装位于 `%LOCALAPPDATA%\TSongsGo-1.27.4`，可设置 `GO_BIN` 指向其中 `go\bin\go.exe`。如需迁移到其他机器，须另行安装匹配平台的 Go。

## 公告

管理端可创建、编辑、置顶、停用和删除公告。Markdown 和 KaTeX 在服务端渲染，经允许列表清洗后返回。
链接限制协议，脚本和事件属性不进入渲染结果。使用 `$...$` 或 `$$...$$` 编写公式。

## 认证、存储与传输边界

管理登录采用一次性 challenge、随机盐、PBKDF2-SHA256（210000 轮）和 HMAC proof；不提交明文密码。
修改密码后旧管理会话失效。身份、对象、祝福、认证 verifier、音乐源凭据等字段使用 AES-256-GCM 加密；数据库并非整文件加密，歌曲元数据和部分日志字段仍可读。
审计日志批量写入并连接哈希链，支持校验与保留期限清理；哈希链不等同于外部不可变审计存储。

API 信封使用会话 token 和身份 id 派生密钥，JSON 按大小选择 gzip，再用 ChaCha20 和 HMAC 保护。
这不能替代 HTTPS：会话令牌和页面若通过未认证的 HTTP 传输，应用层加密无法独立保证抗中间人攻击。正式部署须通过受信任的 HTTPS 或等效安全通道提供页面和 API。

## 构建入口与页面更新

```powershell
npm.cmd run build:page
```

入口使用共享 PAGE_KEY 校验服务端提供的版本与页面哈希签名，再校验页面内容；页面哈希不写死在入口中。密钥或入口校验逻辑改变时才需重新分发对应入口；热更新页面需通过管理端发布并保持两端密钥一致。
浏览器代码面向 Chrome 99/WebView，实际设备兼容性仍需部署前验证。

## 服务更新

在管理端启用更新并填写 GitHub 仓库。更新器查询 Release、暂存 ZIP/tar.gz、备份代码，然后覆盖允许的代码目录；数据目录保留，数据库在启动时迁移。
如 Release 提供 `<压缩包文件名>.sha256`，更新时校验其摘要。发布包应包含 `server/index.js`、页面与 package 文件。
当前更新机制需要进程重启，不承诺零停机；新增依赖的安装和完整自动回滚尚需部署流程配合。自动更新默认关闭。

## 验证

```powershell
npm.cmd test
```

测试包括加权抽歌、旧库迁移、跨夜服务日、加密传输、完整候选读取及隔离数据库的 API 端到端流程。
端到端测试使用随机会话密钥和 mock 音乐，覆盖登录、加密点歌、发布、公告、黑名单、历史和下载入队。
4000 并发是性能目标，尚未通过低配置硬件压测验收；SQLite 写入和部分加密/压缩操作仍为同步调用。
