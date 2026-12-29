#!/usr/bin/env node
// Self-contained installer (zero external dependencies; Node >= 22.13).
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const PLUGIN_ID = 'agy-analytics';
const MCP_SERVER_NAME = 'agy-analytics_dashboard';

const INSTALL_ITEMS = [
  'assets',
  'dist/app.html',
  'dist/server.mjs',
  'dist/update-worker.mjs',
  'scripts/install.mjs',
  'scripts/uninstall.mjs',
  'package.json',
  'plugin.json',
  'project.json',
  'mcp_config.json',
  'install.sh',
  'install.ps1',
  'uninstall.sh',
  'README.md',
  'LICENSE'
];

const REQUIRED_FILES = [
  'package.json',
  'plugin.json',
  'project.json',
  'mcp_config.json',
  'dist/app.html',
  'dist/server.mjs',
  'dist/update-worker.mjs'
];

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function assertNodeVersion() {
  const [major, minor] = String(process.versions.node || '').split('.').map(Number);
  if (!(major > 22 || (major === 22 && minor >= 13))) {
    throw new Error(`需要 Node.js 22.13 或更高版本（当前为 v${process.versions.node}）`);
  }
}

function parseArgs(argv) {
  const opts = { home: homedir(), bundle: '', json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--home' && argv[i + 1]) {
      opts.home = resolve(argv[++i]);
    } else if (argv[i] === '--bundle' && argv[i + 1]) {
      opts.bundle = resolve(argv[++i]);
    } else if (argv[i] === '--json') {
      opts.json = true;
    }
  }
  return opts;
}

function collectLocalFiles(sourceRoot) {
  const files = [];
  function visit(target) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error(`拒绝安装符号链接: ${target}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(target).sort()) visit(join(target, name));
      return;
    }
    if (!stat.isFile()) return;
    const rel = relative(sourceRoot, target).replaceAll('\\', '/');
    const buf = readFileSync(target);
    files.push({ path: rel, sha256: sha256(buf), bytes: buf });
  }

  for (const item of INSTALL_ITEMS) {
    const full = join(sourceRoot, item);
    if (!existsSync(full)) continue;
    visit(full);
  }
  return files;
}

function loadFromBundle(bundlePath) {
  const gz = readFileSync(bundlePath);
  const bundle = JSON.parse(gunzipSync(gz, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8'));
  if (bundle?.format !== 1 || bundle.id !== PLUGIN_ID || !Array.isArray(bundle.files)) {
    throw new Error('无效的 agy-analytics bundle 文件');
  }
  const files = bundle.files.map((f) => {
    const bytes = Buffer.from(f.data, 'base64');
    if (sha256(bytes) !== f.sha256) throw new Error(`文件 SHA-256 校验失败: ${f.path}`);
    return { path: f.path, sha256: f.sha256, bytes };
  });
  return { version: bundle.version, files };
}

function atomicWrite(targetPath, bytes, mode = 0o644) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, bytes, { mode });
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, mode); } catch {}
  }
  renameSync(tmp, targetPath);
}

async function tryRefreshMcpServer() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !token) return false;
  try {
    const res = await fetch(
      `http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token
        },
        body: JSON.stringify({ serverName: MCP_SERVER_NAME }),
        signal: AbortSignal.timeout(4000)
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  assertNodeVersion();
  const opts = parseArgs(process.argv.slice(2));
  const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  let files;
  let version;
  if (opts.bundle) {
    ({ files, version } = loadFromBundle(opts.bundle));
  } else {
    files = collectLocalFiles(sourceRoot);
    const pluginJsonEntry = files.find((f) => f.path === 'plugin.json');
    if (!pluginJsonEntry) throw new Error('未找到 plugin.json，请先运行 npm run build');
    version = JSON.parse(pluginJsonEntry.bytes.toString('utf8')).version;
  }

  const fileSet = new Set(files.map((f) => f.path));
  for (const req of REQUIRED_FILES) {
    if (!fileSet.has(req)) {
      throw new Error(`缺少必需的构建产物: ${req}（源码目录安装前请先运行 npm run build）`);
    }
  }

  const pluginDir = join(opts.home, '.gemini', 'config', 'plugins', PLUGIN_ID);
  const dataDir = join(opts.home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Clean stale managed files recorded in previous .agy-install.json (never touches plugin_data)
  const manifestPath = join(pluginDir, '.agy-install.json');
  const nextPaths = new Set(files.map((f) => f.path));
  if (existsSync(manifestPath)) {
    try {
      const prev = JSON.parse(readFileSync(manifestPath, 'utf8'));
      for (const oldFile of prev?.files || []) {
        if (!oldFile?.path || nextPaths.has(oldFile.path)) continue;
        const target = resolve(pluginDir, oldFile.path);
        const rel = relative(pluginDir, target);
        if (!rel.startsWith('..') && !isAbsolute(rel) && existsSync(target)) {
          try { unlinkSync(target); } catch {}
        }
      }
    } catch {}
  }

  // Also remove legacy non-bundled node_modules / server / ui if upgrading from dev install
  for (const legacyDir of ['node_modules', 'server', 'ui']) {
    const full = join(pluginDir, legacyDir);
    if (existsSync(full) && resolve(pluginDir) !== resolve(sourceRoot)) {
      try { rmSync(full, { recursive: true, force: true }); } catch {}
    }
  }
  const legacyLock = join(pluginDir, 'package-lock.json');
  if (existsSync(legacyLock) && resolve(pluginDir) !== resolve(sourceRoot)) {
    try { unlinkSync(legacyLock); } catch {}
  }

  for (const file of files) {
    const target = resolve(pluginDir, file.path);
    const rel = relative(pluginDir, target);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`安装路径越界: ${file.path}`);
    }
    atomicWrite(target, file.bytes, file.path.endsWith('.sh') ? 0o755 : 0o644);
  }

  const installManifest = {
    id: PLUGIN_ID,
    version,
    installedAt: new Date().toISOString(),
    nodeVersion: process.versions.node,
    files: files.map(({ path, sha256: hash }) => ({ path, sha256: hash }))
  };
  atomicWrite(manifestPath, Buffer.from(JSON.stringify(installManifest, null, 2) + '\n', 'utf8'), 0o600);

  const reloaded = await tryRefreshMcpServer();
  const result = {
    ok: true,
    id: PLUGIN_ID,
    version,
    pluginDir,
    dataDir,
    filesCount: files.length,
    reloaded
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`✅ 已安装 AGY Analytics v${version}`);
    console.log(`   插件目录：${pluginDir}`);
    console.log(`   数据目录（已保留）：${dataDir}`);
    if (reloaded) {
      console.log('   已自动通知 Antigravity 重载 MCP 服务，现在可直接从左侧栏打开 AGY Analytics。');
    } else {
      console.log('   提示：如果 Antigravity 已打开，请在 MCP Servers 刷新或重新打开左侧栏 AGY Analytics 面板。');
    }
  }
}

main().catch((err) => {
  console.error(`❌ 安装失败：${err.message}`);
  process.exitCode = 1;
});
