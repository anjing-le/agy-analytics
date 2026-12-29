# AGY Analytics

Antigravity 2.0 本地 Token 与模型用量看板插件（MCP App），离线解析本机 `~/.gemini/antigravity/conversations/*.db`，支持 SHA-256 校验 OTA 自动更新与失败回滚。

## 一键安装

```bash
curl -fsSL https://raw.githubusercontent.com/anjing-le/agy-analytics/main/install.sh | sh
```

- 依赖：Node.js >= 22.13（自动兜底复用 Antigravity 内置 `agy-node`），零外部依赖。
- 历史数据与归档保存在 `~/.gemini/antigravity/plugin_data/agy-analytics/`，安装、升级、卸载均不会覆盖。

## 升级与发版

- **面板内 OTA 升级**：打开左侧栏 **AGY Analytics**，点击右上角版本胶囊检查并一键更新。
- **发布新版本**：更新 `package.json` 与 `plugin.json` 版本号后推送 tag，GitHub Actions 自动构建并发布 Release：

```bash
git tag v1.0.2 && git push origin main --tags
```
