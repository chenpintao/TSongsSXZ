# Windows x64 部署

解压后运行 `start.bat`，然后在管理页音乐源中启用本机托管服务。包内包含 Windows x64 Node.js 运行时、Node 生产依赖和 Windows x64 版托管音乐服务，运行时无需安装 Node.js 或 Go。调试或重新编译需另装 Go 1.25+，可使用包内 vendor 离线构建。此包是 ZIP 部署包，不是 Windows 服务安装程序。

打包时可执行 `powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1 -ServerIp 192.168.1.50`；脚本会把包内 `web/song.html`、`views/song.html` 和 `web/admin.html` 的服务器地址替换为该 IP，并在包根目录生成 `服务器地址.txt`。未传 `-ServerIp` 时会在打包过程中提示输入。

访问 http://127.0.0.1:3000/song.html 和 http://127.0.0.1:3000/admin.html。初始管理密码默认为 `admin123`，部署前通过环境变量 `ADMIN_PASSWORD` 设置；同时设置独立随机的 `IDENTITY_SECRET` 和 `SESSION_SECRET`，并按 README 配置身份桥接。勿在生产环境启用 DEV_MODE。

托管音乐服务只监听本机并要求随机令牌。Cookie 明文存储在 `data/go-music-api/cookies.json`，属于敏感数据，务必使用操作系统权限限制访问。数据库、主密钥和下载文件默认存储在 `data/`；备份时必须同时保留数据库及对应主密钥。部署包不含任何现有数据或凭据。

包内 `server/go-music-api/` 包含上游源码及 AGPL-3.0 许可证。请依据适用许可证履行源码提供等义务。
