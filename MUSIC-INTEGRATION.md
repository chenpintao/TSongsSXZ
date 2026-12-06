# TSongs 音乐服务接入与更新记录

记录日期：2026-12-06。本文区分已接入功能和上游尚未接入的能力，避免把上游自带功能误认为 TSongs 已支持。

## 结构与修改

- `server/go-music-api` 现为 TSongs 仓库中的普通目录，来源 `https://github.com/guohuiyuan/go-music-api`，上游仍须独立检查更新。源码、TSongs 补丁及 `vendor` 一并纳入 TSongs；`TSR-BASE.json` 记录上游基准提交及本地修改标记，合并上游后须人工更新。
- 上游本地补丁：`main.go` 支持 `GO_MUSIC_API_LISTEN`、默认回环监听；`router/router.go` 在设置 `GO_MUSIC_API_TOKEN` 时对路由进行 Bearer 认证；`service/factory.go` 以 0600 权限创建 Cookie 文件。Windows 仍需自行设置目录 ACL。
- `server/managed-music.js` 管理本地进程：随机回环端口和令牌、启动检测、关闭及内部请求。数据默认保存在 `data/go-music-api`，测试可用 `TSONGS_MUSIC_DATA_DIR` 隔离。启用托管但进程不可用时不会悄悄退回直连。
- `server/music-source.js` 将现有五个平台搜索及音频流接入托管服务，音质来自 TSongs 配置；可选 go-music-dl 仍是下载备用。`server/music.js` 的缓存按后端区分。
- `server/index.js` 和 `views/admin.html` 接入管理员服务启停、状态、Cookie 设置、音质查询、扫码会话、歌曲搜索和取流探测，以及独立的上游版本检查。版本检查只检查，不自动更新。扫码会话 key 保存在服务端，成功时只有确认 Cookie 保存才报告成功。
- `server/music-qr.js` 和 npm 依赖 `qrcode`：对于上游只返回登录链接的情况本地生成二维码；QQ 微信二维码仅接受指定微信 HTTPS 图片地址，不调用第三方二维码生成服务。扫码链接和图片是敏感登录材料，不要分享或记录。
- `scripts/build-managed-music.js`、`npm run build:music` 构建 `bin/tsongs-managed-music.exe` 及版本元数据；`scripts/package-windows.ps1` 打包托管二进制、源码及 vendor，排除 Cookie 等运行数据。历史 `bin/go-music-api.exe` 不被当作托管版使用。
- 保留 `web/song.html` 的动态验签与动态页面哈希，不要把当前哈希写死；本次未运行 `build:page`。

## 尚未完全接入

TSongs 目前接入的是搜索、取流/下载和上述管理功能，平台为网易、QQ、酷我、酷狗、JOOX；上游其他平台和歌单、专辑、排行榜、歌词、封面、自动切源等 API **尚未全部接入 TSongs 设置页或点歌流程**。不能将上游路由存在等同于 TSongs 已支持，也不能宣称全功能已完成。扫码平台仅网易、QQ、QQ 微信和酷狗；酷我、JOOX 当前通过手动 Cookie 配置。不同平台账号、版权、地区和网络会影响结果。

## 已验证与限制

- Node 自动化：`npm test` 50 通过、1 个真实网络测试跳过；上游 `go test -mod=vendor ./...` 通过。离线 vendor 编译成功。
- 隔离环境浏览器实际显示网易、QQ、酷狗、QQ 微信四种二维码；未使用个人账号扫码，故登录成功、Cookie 持久化及登录后权益未作真实账号端到端验证。
- 托管模式搜索“晴天”：QQ 2 条、酷我 4 条、JOOX 12 条，首条分别探测到 OGG、MP3、MP3；网易及酷狗该次返回 0 条。另一次酷狗有搜索结果但所测曲目取流失败，网易返回为空。探测不等于完整下载、实际可听或授权，不能推广到所有歌曲。
- 之前真实网易完整下载 10,831,725 字节 MP3 使用的是直连后端，不是托管模式；托管模式完整下载和试听尚未验证。扫码成功、全平台所有接口、异常情况、负载及实际升级回滚也尚未全面验证。
- Windows 包 `dist/TSongsSXZ-windows-x64-20261206-150738-7636cc80.zip` 已生成，并检查包含托管二进制、上游源码及 vendor；尚未在全新机器完成安装运行验收。原有部署包未覆盖。

## 后续更新与回归

1. 备份 TSongs 数据库、页面及 `data/go-music-api`（其中 Cookie 为明文，限制访问；不要提交、发给他人或打进发行包）。备份上游本地补丁和 vendor，检查独立上游版本及差异，再人工合并，不能直接覆盖本地改动。
2. 检查上游 API 返回结构和本地鉴权补丁，必要时重新生成 vendor；合并上游后更新 `TSR-BASE.json` 的上游提交及修改标记，再用 Go 构建 `npm run build:music`。元数据为人工维护的上游基准，并非对工作区变更的自动检测。当前测试使用本机 `%LOCALAPPDATA%/TSongsGo-1.27.4/go`，不依赖全局 PATH。
3. 运行 `npm test` 和上游 `go test -mod=vendor ./...`，在隔离数据库和隔离 Cookie 目录下测试启停、重启恢复、四种二维码及状态、手动 Cookie 设置与清除、音质、各平台搜索和取流、真实下载。真实账号扫码必须由账号持有人操作；记录失败原因但勿记录凭据和二维码。
4. 分别确认 TSongs 与 go-music-api 更新，不把二者版本混为一谈。打包后在干净 Windows 环境验收启动、管理页、权限和实际下载，并检查包中无账号数据。必要时保留旧包、数据库和旧二进制作为回滚材料。
5. 仅在确实需要发布页面时按项目动态验签流程更新；不要手工固定 `web/song.html` 中页面哈希。
