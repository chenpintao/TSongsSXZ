# HANDOFF · 12041 功能集 + sort1204 加权抽歌

## 目标

在 1204 点歌端视觉重写的基础上，实现 `C:\Users\admin\Desktop\12041.txt` 的功能需求，并按
`C:\Users\admin\Desktop\sort1204.txt` 重写抽歌算法。

> 2026-12-06 审计：生产抽歌实际调用 `server/allocation.js`（`sort-2026-12-v2`）；
> `server/algorithm.js` 的 sort1204 目前只被历史单元测试覆盖，不再被 API 调用。

## 关键文件

| 文件 | 作用 |
| --- | --- |
| `server/allocation.js` | 当前生产抽歌：等待轮转 / 年级覆盖 / 热门直通 / 补满池 |
| `server/algorithm.js` | 历史 sort1204 加权抽歌实现，仅保留单元测试 |
| `server/config.js` | 按星期排期、开放/截止时间、`touchEffects` 配置 |
| `server/index.js` | 状态、点歌、歌单、爱听、管理员歌单/排期接口 |
| `server/db.js` | 点赞、上一轮发布、用户投稿查询 |
| `server/migrations.js` | schema v4，新增 `likes` 表 |
| `views/song.html` | 点歌端：歌单子页、爱听、触控特效、性能降级 |
| `views/admin.html` | 管理端：纯浅色标准布局、星期排期、歌单操作 |
| `scripts/build-page.js` | 重算页面哈希并更新 `TRUSTED_HASHES` 与数据库活动页面；入口不再写入哈希 |

## 抽歌算法（sort1204）

```text
W = K × C × U × R
U = 1 / (1 + 0.5 × h_i)      h_i = 该 uid 已被抽中的次数
R = 0.8 + 0.4 × rand         每条候选初始化时固定
```

- 每次抽中后，同 uid 其余候选 `W *= 0.25`。
- 最多抽 8 轮，`W <= 0` 的候选移除。
- 管理员手工选中的歌曲优先入列并带管理员标记。
- 未启用 `allowSameSong` 时同歌名只抽一首；启用时同歌名后续条目 `W *= 0.25`。
- `dailySongs` 未配置时兼容旧的 `maxSongs` / `minSongs`。

## 歌单与冷却

- 今日歌单是独立子页面，三个互斥视图：点歌页、暂停/状态页、歌单页。
- `cutoff` / `published` 阶段自动显示歌单；`paused` 显示暂停屏。
- 歌单按抽选顺序展示歌名、歌手、管理员标签、目标/祝福。
- 每首有「爱听」按钮，显示数量；点击切换，后端 `KeyedMutex` + SQLite 事务保证原子。
- 冷却规则：上一轮已发布歌单中仍有该 uid 的歌时，本轮才进入冷却。
  管理员把歌移出歌单后，该用户不再被冷却。
- 管理员可把歌单歌曲移出并加入黑名单，同时自动补抽一首（补抽无管理员标签）；
  也可手动添加歌曲（带管理员标签）。

## 管理员排期

- `config.weeklySchedule = [{ days: [1..7], start: 'HH:MM', end: 'HH:MM' }]`，
  1=周一、7=周日。
- 非空时优先于旧的 `openWindows`；开始时间晚于结束时间表示跨夜。
- 截止时间取当天匹配时段的最晚结束时间；跨夜时落到次日凌晨。
- 管理端设置页按星期勾选 + 起止时间编辑，可添加/删除时段。
- 规则页保留「开启触控特效」总开关，默认开启；滚动区域保留原生滚动。

## 点歌端特效

- 触控画布 `#fxCanvas`，全部由 `FX_CONFIG` 集中配置。
- 点击：生成上升、缩小、淡出的音符，数量/速度随按压力度和按住时长变化。
- 滑动：绘制 5 条渐变色五线谱，沿轨迹收束后淡出，沿途散落音符。
- 使用 `requestAnimationFrame` + 对象池，静止时停止循环。
- `deviceMemory <= 2`、`hardwareConcurrency <= 2`、`prefers-reduced-motion`
  或连续低帧率（<42fps）时自动切换 `perf-lite`，关闭特效与装饰动画。
- 默认配置 `touchEffects: true`；触摸从滚动区域或交互控件开始时不绘制，其他区域支持任意方向绘制。管理端可关闭特效。

## 接口变更

- `GET /api/status` 增加 `cooldown`、`cooldownFrom`、`touchEffects`。
- `POST /api/songs` 在冷却期返回 403。
- `GET /api/results` 增加 `submissionId`、`likeCount`、`liked`。
- `POST /api/results/:submissionId/like` 切换爱听状态。
- `POST /api/admin/playlist/:id/blacklist` 拉黑并补抽。
- `POST /api/admin/playlist/custom` 手动加入歌单。
- 管理端配置支持 `weeklySchedule` 与 `touchEffects` 清洗。
- `GET /api/latest-page` 增加 `sig`：对 `version|hash` 的 HMAC-SHA256 签名，
  供 file:// 入口动态校验；`web/song.html` 不再保存构建哈希。

## 构建 / 验证状态

> 2026-12-05：已在 Node 24.18.1 执行构建与测试。

```powershell
npm.cmd test        # 41 passed
npm.cmd run build:page
```

- 构建后 `views/song.html` 的 v2 可信哈希已更新；`web/song.html` 不再保存页面哈希。
- file:// 入口使用数字密钥 `PAGE_KEY`（默认 `12042026`，服务端可用
  `TSONGS_PAGE_KEY` 覆盖）对「版本号 + 页面哈希」做 HMAC-SHA256 验签；
  页面更新后无需重新分发入口文件，只需服务端密钥一致。
- `views/admin.html` 已改为纯浅色、直角、无动画的标准后台布局。
- 已用临时数据库启动服务，确认 `/song.html`、`/admin.html`、`/api/status`、
  `/api/results` 均返回 200。
- 临时验证文件已删除；真机 WebView bridge 仍建议实机确认。
