import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

export const PACKAGE_ID = 'agy-analytics';

export const PACKAGE_ITEMS = [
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
  'dist/update-worker.mjs',
  'assets/logo.svg'
];

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_BUNDLE_FILES = 500;
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const releaseBundleName = (version) => `${PACKAGE_ID}-v${version}.bundle.gz`;
export const releaseZipName = (version) => `${PACKAGE_ID}-v${version}.zip`;

export function safePackagePath(name) {
  if (typeof name !== 'string' || !name || name.length >= 240 || name.includes('\\') || name.includes(':') || name.startsWith('/')) {
    return false;
  }
  const parts = name.split('/');
  if (!parts[0] || parts[0].startsWith('.')) return false;
  return parts.every(
    (part) =>
      part &&
      part !== '.' &&
      part !== '..' &&
      !/[ .]$/.test(part) &&
      !/[\x00-\x1f<>"|?*]/.test(part) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
  );
}

export function collectPackage(source) {
  const srcRoot = resolve(source);
  const pkg = JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf8'));
  const files = [];

  function visit(targetPath) {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) throw new Error(`安装包不能包含符号链接: ${targetPath}`);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(targetPath).sort()) {
        visit(join(targetPath, entry));
      }
      return;
    }
    if (!stat.isFile()) throw new Error(`安装包包含不支持的文件类型: ${targetPath}`);
    const rel = relative(srcRoot, targetPath).replaceAll('\\', '/');
    if (!safePackagePath(rel)) throw new Error(`安装包路径非法: ${rel}`);
    const bytes = readFileSync(targetPath);
    files.push({
      path: rel,
      sha256: sha256(bytes),
      data: bytes.toString('base64')
    });
  }

  for (const item of PACKAGE_ITEMS) {
    const full = join(srcRoot, item);
    try {
      lstatSync(full);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    visit(full);
  }

  return validatePackage({
    format: 1,
    id: PACKAGE_ID,
    version: pkg.version,
    files: files.sort((a, b) => a.path.localeCompare(b.path))
  });
}

export function validatePackage(bundle, expectedVersion) {
  if (
    bundle?.format !== 1 ||
    bundle.id !== PACKAGE_ID ||
    !VERSION_PATTERN.test(bundle.version || '') ||
    (expectedVersion && bundle.version !== expectedVersion) ||
    !Array.isArray(bundle.files) ||
    bundle.files.length === 0 ||
    bundle.files.length > MAX_BUNDLE_FILES
  ) {
    throw new Error('安装包元数据无效或版本不匹配');
  }

  const seenNames = new Set();
  const seenDirs = new Set();
  let totalSize = 0;

  for (const file of bundle.files) {
    if (
      !safePackagePath(file.path) ||
      typeof file.data !== 'string' ||
      !/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data)
    ) {
      throw new Error(`安装包文件数据无效: ${file?.path || '(unknown)'}`);
    }
    const lower = file.path.normalize('NFC').toLowerCase();
    if (seenNames.has(lower)) throw new Error(`安装包包含重复路径: ${file.path}`);
    if (seenDirs.has(lower)) throw new Error(`安装包文件与目录冲突: ${file.path}`);

    for (let slash = lower.indexOf('/'); slash !== -1; slash = lower.indexOf('/', slash + 1)) {
      const prefix = lower.slice(0, slash);
      if (seenNames.has(prefix)) throw new Error(`安装包文件与目录冲突: ${file.path}`);
      seenDirs.add(prefix);
    }

    seenNames.add(lower);
    const bytes = Buffer.from(file.data, 'base64');
    totalSize += bytes.length;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) throw new Error('安装包体积超出安全限制');
    if (sha256(bytes) !== file.sha256) throw new Error(`安装包文件 SHA-256 校验失败: ${file.path}`);
  }

  for (const req of REQUIRED_FILES) {
    if (!seenNames.has(req.toLowerCase())) {
      throw new Error(`安装包缺少必要文件: ${req}`);
    }
  }

  const readJson = (name) => {
    const entry = bundle.files.find((f) => f.path === name);
    if (!entry) throw new Error(`安装包缺少必要文件: ${name}`);
    return JSON.parse(Buffer.from(entry.data, 'base64').toString('utf8'));
  };

  for (const manifestName of ['package.json', 'plugin.json']) {
    const obj = readJson(manifestName);
    if (obj.name !== PACKAGE_ID || obj.version !== bundle.version) {
      throw new Error(`${manifestName} 名称或版本号与发布包不一致`);
    }
  }

  return bundle;
}

export function encodePackage(bundle) {
  return gzipSync(Buffer.from(JSON.stringify(validatePackage(bundle))), { level: 9 });
}

export function decodePackage(bytes, expectedVersion) {
  const raw = gunzipSync(bytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES * 2 }).toString('utf8');
  return validatePackage(JSON.parse(raw), expectedVersion);
}

function assertSafeTarget(root, parts) {
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const stat = lstatSync(cur, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new Error(`目标路径包含符号链接: ${cur}`);
    if (i < parts.length - 1 && !stat.isDirectory()) throw new Error(`目标父路径不是目录: ${cur}`);
    if (i === parts.length - 1 && stat.isDirectory()) throw new Error(`目标文件路径被目录占用: ${cur}`);
  }
}

export function writePackage(bundle, destination) {
  validatePackage(bundle);
  const root = resolve(destination);
  let probe = root;
  let probeStat = lstatSync(probe, { throwIfNoEntry: false });
  while (!probeStat && dirname(probe) !== probe) {
    probe = dirname(probe);
    probeStat = lstatSync(probe, { throwIfNoEntry: false });
  }
  if (probeStat?.isSymbolicLink()) throw new Error('安装目录包含符号链接');
  if (probeStat && !probeStat.isDirectory()) throw new Error('安装目标不是目录');

  const targets = bundle.files.map((file) => {
    const parts = file.path.split('/');
    const targetPath = resolve(root, ...parts);
    const rel = relative(root, targetPath);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`安装路径越界: ${file.path}`);
    assertSafeTarget(root, parts);
    return { file, targetPath };
  });

  mkdirSync(root, { recursive: true });
  for (const { file, targetPath } of targets) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, Buffer.from(file.data, 'base64'), {
      mode: file.path.endsWith('.sh') ? 0o755 : 0o644
    });
  }

  return {
    id: PACKAGE_ID,
    version: bundle.version,
    files: bundle.files.map(({ path, sha256: hash }) => ({ path, sha256: hash }))
  };
}
