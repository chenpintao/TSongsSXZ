# TODO · 12041 功能集 + sort1204 算法

## 进行中

- [ ] 真机 WebView 确认「退出」按钮的 bridge 降级顺序与返回恢复
- [ ] 真机确认触控特效在低端机上的帧率和自动降级
- [ ] 真实接口联调：爱听、冷却、管理员拉黑补抽、手动加入歌单

## 已完成 · 算法

- [x] `W = K × C × U × R`，`U = 1/(1+0.5h)`，`R` 每条固定
- [x] 抽中后同 uid 其余候选 `W *= 0.25`
- [x] 最多 8 轮，`W <= 0` 移除
- [x] 管理员选歌优先入列并带标签
- [x] 同歌名限制与 `allowSameSong` 降权
- [x] 新增多样性、R 区间、8 轮上限测试

## 已完成 · 后端

- [x] schema v4：`likes(session_date, submission_id, uid_hash)`
- [x] 爱听切换：`KeyedMutex` + SQLite 事务
- [x] `/api/results` 返回 `submissionId`、`likeCount`、`liked`
- [x] `/api/results/:id/like` 切换接口
- [x] 发布快照写入 `submissionId`
- [x] 冷却判定：上一轮已发布歌单仍有该 uid 的歌
- [x] `/api/status` 返回 `cooldown`、`cooldownFrom`、`touchEffects`
- [x] `POST /api/songs` 冷却期拒绝
- [x] 管理员拉黑并自动补抽（无管理员标签）
- [x] 管理员手动添加歌曲（带管理员标签）
- [x] `weeklySchedule` 与 `touchEffects` 配置清洗

## 已完成 · 点歌端

- [x] 今日歌单从弹窗改为独立子页面
- [x] 点歌页 / 暂停状态页 / 歌单页三视图互斥
- [x] `cutoff` / `published` 自动切换到歌单
- [x] 歌单按时段显示歌名、歌手、管理员标签、目标/祝福
- [x] 每首「爱听」按钮、数量、点击脉冲与飞音符
- [x] 冷却期状态屏
- [x] 点击音符、滑动五线谱收敛、对象池、rAF
- [x] 低内存/低核心/减少动态/低帧率自动 `perf-lite`
- [x] 管理端关闭 `touchEffects` 时不初始化画布

## 已完成 · 管理端

- [x] 纯浅色、直角、无动画、基础实色后台布局
- [x] 按星期排期编辑器（添加 / 删除 / 勾选星期 / 起止时间）
- [x] 触控特效总开关
- [x] 歌单「拉黑补抽」按钮
- [x] 歌单手动加入歌曲输入

## 已完成 · 构建与验证

- [x] `npm.cmd test`：29 passed / 0 failed
- [x] `npm.cmd run build:page`
- [x] `web/song.html` 改为 `PAGE_KEY` + 版本号 HMAC 动态验签，不再写死页面哈希
- [x] 临时数据库启动服务：`/song.html`、`/admin.html`、`/api/status`、`/api/results` 均 200
- [x] 删除临时验证文件

## 验收清单

- [x] 抽歌权重、用户多样性、8 轮上限
- [x] 黑名单排除、信用分 <60 剔除、管理员优先
- [x] 歌单顺序、管理员标签、爱听数量与状态
- [x] 冷却期只有上一轮歌单仍含该用户歌曲时触发
- [x] 拉黑后补抽歌曲不带管理员标签
- [x] 手动加入歌曲带管理员标签
- [x] 星期排期跨夜、截止时间、下次开放
- [x] 点歌端三视图切换与截止自动跳转
- [x] 触控特效与性能降级
- [x] 管理端浅色直角布局
