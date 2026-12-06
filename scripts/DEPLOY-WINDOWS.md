# Windows x64 部署

安装 Node.js 24（需支持 node:sqlite），解压后运行 `start-music.bat`。包内已包含 Node 生产依赖和 Windows x64 版 go-music-api，无需安装 Go。命令行中也可运行 `npm run start:music`。

访问 http://127.0.0.1:3000/song.html 和 http://127.0.0.1:3000/admin.html。初始管理密码默认为 `admin123`，部署前通过环境变量 `ADMIN_PASSWORD` 设置；同时设置独立随机的 `IDENTITY_SECRET` 和 `SESSION_SECRET`，并按 README 配置身份桥接。勿在生产环境启用 DEV_MODE。

Go 服务默认监听所有网卡的 8080 端口并暴露 Cookie 管理接口；务必使用防火墙限制访问。Cookie 存储在 `server/go-music-api/cookies.json`，属于敏感数据。数据库、主密钥和下载文件默认存储在 `data/`；备份时必须同时保留数据库及对应主密钥。部署包不含任何现有数据或凭据。

包内 `server/go-music-api/` 包含上游源码及 AGPL-3.0 许可证。请依据适用许可证履行源码提供等义务。
