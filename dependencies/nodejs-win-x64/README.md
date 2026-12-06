# Node.js Windows x64 运行时

此目录的 `node.exe` 用于 Windows 部署包，不提交 Git。当前使用 Node.js v24.18.1 x64，来自本机已安装版本，其 Authenticode 签名发布者为 OpenJS Foundation。`LICENSE` 为对应版本的 Node.js 许可证。重新准备时请从 Node.js 官方渠道获取 x64 运行时并验证来源，放置为 `node.exe`，与其对应许可证一起保留。

项目构建仍需要本机 npm 和 Go；本目录只提供目标机器运行所需的 Node.js，不包含 npm。
