#!/bin/sh
set -eu

REPO_SLUG="${AGY_ANALYTICS_REPO:-anjing-le/agy-analytics}"
agy_mode=install
if [ "${1-}" = '--uninstall' ]; then
  agy_mode=uninstall
  shift
fi

# Resolve Node.js >= 22.13 (prefer PATH node, fallback to Antigravity embedded agy-node)
agy_runtime=''
case "$(uname -s)" in
  Darwin) agy_embedded="${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node" ;;
  *) agy_embedded="${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node" ;;
esac

check_node() {
  "$1" -p "const [a,b]=process.versions.node.split('.').map(Number); a>22||(a===22&&b>=13)" 2>/dev/null
}

if command -v node >/dev/null 2>&1; then
  if [ "$(check_node "$(command -v node)")" = "true" ]; then
    agy_runtime=$(command -v node)
  fi
fi

if [ -z "$agy_runtime" ] && [ -x "$agy_embedded" ]; then
  if [ "$(check_node "$agy_embedded")" = "true" ]; then
    agy_runtime="$agy_embedded"
  fi
fi

if [ -z "$agy_runtime" ]; then
  printf '%s\n' '需要 Node.js 22.13 或更高版本（或先启动一次 Antigravity 以初始化内置 agy-node）。' >&2
  exit 1
fi

# Local install mode (running from cloned repo or unzipped release folder)
agy_root=""
if [ -n "${0-}" ] && [ -f "$0" ]; then
  agy_root=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
fi

if [ -n "$agy_root" ] && [ -f "$agy_root/scripts/$agy_mode.mjs" ]; then
  exec "$agy_runtime" "$agy_root/scripts/$agy_mode.mjs" "$@"
fi

if [ "$agy_mode" = "uninstall" ]; then
  rm -rf "$HOME/.gemini/config/plugins/agy-analytics"
  printf '%s\n' '✅ 已卸载 AGY Analytics（历史数据 ~/.gemini/antigravity/plugin_data/agy-analytics 已保留）'
  exit 0
fi

# Remote one-liner install mode: download latest manifest & verified bundle from GitHub Releases
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/agy-analytics-install.XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

MANIFEST_URL="${AGY_ANALYTICS_MANIFEST_URL:-https://github.com/${REPO_SLUG}/releases/latest/download/manifest.json}"
printf '正在获取最新版本清单：%s\n' "$MANIFEST_URL"
curl -fsSL "$MANIFEST_URL" -o "$TMP_DIR/manifest.json"

"$agy_runtime" - "$TMP_DIR" "$@" <<'NODE_EOF'
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const tmpDir = process.argv[2];
const extraArgs = process.argv.slice(3);
let home = homedir();
for (let i = 0; i < extraArgs.length; i++) {
  if (extraArgs[i] === '--home' && extraArgs[i + 1]) home = resolve(extraArgs[++i]);
}

const manifest = JSON.parse(readFileSync(join(tmpDir, 'manifest.json'), 'utf8'));
if (!manifest?.version || !manifest?.bundleUrl || !manifest?.sha256) {
  throw new Error('manifest.json 缺少必要字段');
}
console.log(`发现版本 v${manifest.version}，正在下载安装包…`);

const headers = { 'User-Agent': 'agy-analytics-installer' };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
const res = await fetch(manifest.bundleUrl, { headers, redirect: 'follow' });
if (!res.ok) throw new Error(`下载失败: HTTP ${res.status}`);
const buf = Buffer.from(await res.arrayBuffer());

const actualHash = createHash('sha256').update(buf).digest('hex');
if (actualHash !== manifest.sha256.toLowerCase()) {
  throw new Error(`SHA-256 校验失败（期望 ${manifest.sha256}，实际 ${actualHash}）`);
}
console.log(`SHA-256 校验通过 (${actualHash.slice(0, 12)}…)`);

const bundle = JSON.parse(gunzipSync(buf, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8'));
if (bundle?.format !== 1 || bundle.id !== 'agy-analytics' || bundle.version !== manifest.version) {
  throw new Error('安装包版本或格式校验失败');
}

const pluginDir = join(home, '.gemini', 'config', 'plugins', 'agy-analytics');
const dataDir = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-analytics');
mkdirSync(pluginDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

for (const legacyDir of ['node_modules', 'server', 'ui']) {
  const full = join(pluginDir, legacyDir);
  if (existsSync(full)) {
    try { rmSync(full, { recursive: true, force: true }); } catch {}
  }
}

for (const f of bundle.files) {
  const bytes = Buffer.from(f.data, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== f.sha256) {
    throw new Error(`包内文件校验失败: ${f.path}`);
  }
  const target = resolve(pluginDir, f.path);
  const rel = relative(pluginDir, target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`路径越界: ${f.path}`);
  mkdirSync(dirname(target), { recursive: true });
  const tmpFile = `${target}.${process.pid}.tmp`;
  const mode = f.path.endsWith('.sh') ? 0o755 : 0o644;
  writeFileSync(tmpFile, bytes, { mode });
  if (process.platform !== 'win32') { try { chmodSync(tmpFile, mode); } catch {} }
  renameSync(tmpFile, target);
}

writeFileSync(
  join(pluginDir, '.agy-install.json'),
  JSON.stringify(
    {
      id: 'agy-analytics',
      version: bundle.version,
      installedAt: new Date().toISOString(),
      nodeVersion: process.versions.node,
      files: bundle.files.map(({ path, sha256 }) => ({ path, sha256 }))
    },
    null,
    2
  ) + '\n',
  { mode: 0o600 }
);

console.log(`✅ 已安装 AGY Analytics v${bundle.version}`);
console.log(`   插件目录：${pluginDir}`);
console.log(`   数据目录（已保留）：${dataDir}`);
NODE_EOF
