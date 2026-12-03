# HANDOFF · song.html 重写

## 目标

按 `C:\Users\admin\Desktop\1203.txt` 的视觉规范重写 `views/song.html`：

- 只借鉴 token、骨架、样式、动效；
- 不改变原有业务逻辑、接口调用、填写限制和操作顺序；
- 现有 JS 的 id / 状态机尽量原样保留，只做展示层增补。

## 关键文件

| 文件 | 作用 |
| --- | --- |
| `views/song.html` | 点歌端完整页面（本次重写目标） |
| `views/client-crypto.js` | 浏览器端加密组件，勿动 |
| `scripts/build-page.js` | 构建：读取 `views/song.html`，写回哈希、保存活动页、更新 `web/song.html` |
| `web/song.html` | `file://` 入口加载器，由构建脚本更新 |
| `server/index.js` | `/api/status`、`/api/session`、`/api/blacklist/public`、`/api/notices`、`/api/results`、`/api/music/search`、`/api/songs/precheck`、`/api/songs` |

## 现有业务约束（必须保留）

1. **对象步**：`targetInput` 最多 30 字，必填；4 个快捷 chip 用 `data-fill` 填入；计数按 code point。
2. **歌曲步**：`searchInput` 最多 30 字，380ms 防抖；搜索接口 `/api/music/search?q=`；结果行用 `data-index`；黑名单按 `singer + name` 规范化匹配；被拉黑行 `disabled`；选中后 `selectedCard` 显示。
3. **祝福步**：`blessingInput` 最多 20 字；提交前先 `/api/songs/precheck`；失败显示 `precheckNotice`，可 `forceSubmit` 或 `changeSong`；成功走 `/api/songs`。
4. **状态**：`/api/status` 的 `phase` 为 `open / paused / closed / cutoff / published`；`remainingToday`、`deadline`、`nextOpenAt`、`dailyLimit` 均需展示。
5. **公告**：`/api/notices`，未读横幅 + 弹窗；`noticeRead` 只在前端。
6. **今日歌单**：`/api/results`，未发布时显示空态。
7. **身份**：WebView bridge / dev 模式 / 本地 uid 三套逻辑保持原样。
8. **热更新**：`PAGE_VERSION`、`TRUSTED_HASHES`、`normalizeForHash`、`hotUpdate` 保持原样；构建脚本会替换哈希。

## 视觉方案（当前：日光纸面）

- 底色 `#F6F2EA`，面 `#FFFFFF`，面 2 `#FFFDF8`，凹陷面 `#EDE8DF`；文字 `#1C1B20` 四级透明度。
- 三步主色（日光下加深以保证对比度）：对象 `#007C74`、歌曲 `#C2185B`、祝福 `#6B7A00`；成功页 `#1B7F3A`。通过 `html[data-step]` 切换 `--accent` / `--accent-soft` / `--accent-line`。
- 结构：顶部 brand + 三步条 + 计数；工具行放身份/状态/通知/歌单；主区左内容右黑名单；底部上一步/下一步。
- 黑名单为只读档案：浅凹陷底 + 横纹 + 禁令色 `#C62828`，无 hover。
- 动效：切页 x+blur、步骤下划线、列表 stagger、选中左条、禁播行延迟封印（约 400ms 后去饱和 + 封条）、祝福字数环、小票撕下。
- 兼容：避免 `color-mix`，用显式 rgba 兼容 Chrome 99/WebView；`@property` 失败时仅失去主色插值。

## 构建 / 验证

```powershell
npm.cmd run build:page
npm.cmd test
```

本地查看：`http://127.0.0.1:3000/song.html`（开发模式 `DEV_MODE=1`）。
`file://` 入口：`web/song.html`（构建后更新完整页面哈希）。

## 当前状态

- 2026-12-03：`views/song.html` 已按新结构 + 日光主题重写完成；63 个 id 与 `cacheEls()` 完全对齐；JS 语法检查通过。
- `npm.cmd test` 26 项全部通过（含加密 API 全流程、黑名单、权重、迁移）。
- 浏览器实测（`DEV_MODE=1`，800px 宽）：对象填写 → 搜索“晴天” → 选中结果 → 祝福 9/20，三步切换、选中态、小票预览、字数环、黑名单单栏堆叠均正常，控制台无报错。
- 已修复：主按钮 hover 时被通用 `.btn:hover` 的白底覆盖，导致“确认点歌”白底浅字不可见；现在 hover 保持深底并提亮，构建哈希 `d934894b…`。
- 待办：提交成功页与“再点一首”、预检失败强制提交、黑名单非空/封印动效、公告与歌单弹窗；以及 ≥1000px 桌面与 ≤560px 窄屏的最终视觉确认。
- 注意：修改 `views/song.html` 后必须重新运行 `npm.cmd run build:page`，否则 `file://` 入口会因哈希不匹配拒绝加载。
