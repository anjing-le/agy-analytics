# Changelog

## v1.0.0

- 首个独立仓库发行版，支持 Antigravity 2.0 左侧栏全屏与右侧栏原生挂载。
- 独立离线解析 `~/.gemini/antigravity/conversations/*.db`，包含内存热缓存、增量扫描与删除会话防丢归档。
- 零依赖单文件服务端（`dist/server.mjs`）与单文件界面（`dist/app.html`），终端用户免 `npm install`。
- 内置完整 OTA 自动更新与失败自动回滚机制（SHA-256 强校验、独立子进程原子替换、MCP 服务自动重载、保护 `plugin_data` 归档数据）。
