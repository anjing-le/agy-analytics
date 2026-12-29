# AGY Analytics

Antigravity 2.0 个人用量看板插件（基于官方 MCP App），原生挂载在左侧栏全屏与右侧栏，独立离线解析 `~/.gemini/antigravity/conversations/*.db`，并内置 **OTA 版本检测、SHA-256 强校验、原子替换、失败自动回滚与无感重载**。

## 核心特性

- **离线精准统计**：增量解析本地 SQLite + Protobuf 会话库，记录累计 Token、单日峰值、最长任务用时、连续使用天数、年度热力图与各模型耗时/速度/缓存命中/费用排名。
- **防丢归档**：持久化数据保存在 `~/.gemini/antigravity/plugin_data/agy-analytics/`（`db-cache.json`、`archive.json`、`profile.json`），安装与 OTA 升级绝不覆盖。
- **零依赖交付**：通过 `esbuild` 打包为单文件 `dist/server.mjs`、`dist/update-worker.mjs` 与 `dist/app.html`，无需在目标机执行 `npm install`。
- **安全 OTA 自动更新**：
  - 支持 GitHub Releases（默认）与 GitLab Releases/Generic Package Registry 双源；
  - `preparing → downloading → verifying (SHA-256) → staging → backup → atomic swap → RefreshMcpServers`；
  - 独立子进程执行替换，通过 `update.lock` 防并发冲突，任何环节失败或校验异常自动从 `backups/` 回滚。

## 一键安装

### 方式一：远程一键安装（macOS / Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/anjing-le/agy-analytics/main/install.sh | sh
```

### 方式二：从 Release 压缩包或本仓库本地安装

```bash
# 源码仓库安装前先构建
npm install && npm run build
./install.sh
```

Windows PowerShell：

```powershell
.\install.ps1
```

卸载（保留 `plugin_data` 历史归档）：

```bash
./uninstall.sh
```

## 如何在面板内升级（OTA）

1. 在 Antigravity 左侧栏打开 **AGY Analytics**。
2. 右上角刷新按钮旁会显示当前版本胶囊（如 `v1.0.0`），启动后自动检查更新，也可随时点击手动检查。
3. 发现新版本后，胶囊亮起「发现新版本 vX.Y.Z」，点击展开更新日志并点击 **「立即更新」**。
4. 面板实时展示下载、SHA-256 校验、备份替换与服务重载进度；升级完成后自动刷新至新版本。

## 本地开发与发版

```bash
npm install
npm run build           # 构建 dist/app.html + dist/server.mjs + dist/update-worker.mjs
npm run build:release   # 在 dist/release/ 生成 .bundle.gz / .sha256 / .zip / manifest.json
npm run test:ota        # 运行自动化 OTA 升级与篡改校验回滚测试
```

发版只需同步更新 `package.json`、`plugin.json`、`CHANGELOG.md`，打 tag 推送即可触发 GitHub Actions 自动构建并发布 Release：

```bash
git tag v1.0.1
git push origin main --tags
```

## 迁移到公司 GitLab 私有源

如需将更新源切换为公司 GitLab，修改 `project.json`：

```json
{
  "provider": "gitlab",
  "gitlabUrl": "https://gitlab.example.com/team/agy-analytics",
  "gitlabProjectId": "12345"
}
```

私有仓库访问令牌通过环境变量 `GITLAB_TOKEN`（或 `GITHUB_TOKEN`）注入，严禁硬编码到仓库中。
