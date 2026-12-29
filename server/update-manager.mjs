import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWriteFile, atomicWriteJson } from './atomic-fs.mjs';
import { PACKAGE_ID, decodePackage, sha256, writePackage } from './package.mjs';
import {
  checkForUpdates,
  compareVersions,
  getAuthHeaders,
  isAllowedDownloadUrl,
  readInstalledVersion,
  readProjectConfig
} from './updates.mjs';

export const UPDATE_TIMEOUT_MS = 180_000;
const DOWNLOAD_TIMEOUT_MS = 90_000;
const RELOAD_TIMEOUT_MS = 12_000;
const MAX_BACKUPS = 3;

export function resolveMaintenancePaths({ pluginRoot, dataDir, home = homedir() } = {}) {
  const pluginDir = resolve(pluginRoot || join(home, '.gemini', 'config', 'plugins', PACKAGE_ID));
  const resolvedDataDir = resolve(dataDir || join(home, '.gemini', 'antigravity', 'plugin_data', PACKAGE_ID));
  return {
    pluginDir,
    dataDir: resolvedDataDir,
    lockPath: join(resolvedDataDir, 'update.lock'),
    statePath: join(resolvedDataDir, 'update-state.json'),
    inProgressPath: join(resolvedDataDir, 'install-in-progress.json'),
    stagingDir: join(resolvedDataDir, 'staging'),
    backupsDir: join(resolvedDataDir, 'backups'),
    workerLogPath: join(resolvedDataDir, 'update-worker.log')
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

export function writeUpdateState(paths, state) {
  mkdirSync(paths.dataDir, { recursive: true });
  atomicWriteJson(
    paths.statePath,
    {
      ...state,
      at: Date.now()
    },
    { mode: 0o600 }
  );
}

export function readUpdateState(paths) {
  try {
    if (!existsSync(paths.statePath)) return null;
    const data = JSON.parse(readFileSync(paths.statePath, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function readLock(paths) {
  try {
    if (!existsSync(paths.lockPath)) return null;
    return JSON.parse(readFileSync(paths.lockPath, 'utf8'));
  } catch {
    return null;
  }
}

export function acquireUpdateLock(paths, { attemptId, pid = process.pid } = {}) {
  mkdirSync(paths.dataDir, { recursive: true });
  const existing = readLock(paths);
  if (existing) {
    const expired = Date.now() - Number(existing.startedAt || 0) > UPDATE_TIMEOUT_MS;
    const alive = isPidAlive(existing.pid);
    if (alive && !expired) {
      throw new Error(`已有更新任务正在进行中（PID ${existing.pid}），请稍候再试`);
    }
    try {
      unlinkSync(paths.lockPath);
    } catch {}
  }

  const nonce = randomUUID();
  const payload = {
    pid,
    nonce,
    attemptId: attemptId || randomUUID(),
    startedAt: Date.now()
  };

  try {
    writeFileSync(paths.lockPath, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new Error('检测到并发更新锁冲突，请稍候重试');
    }
    throw err;
  }
  return payload;
}

export function updateLockOwner(paths, nonce, pid) {
  const existing = readLock(paths);
  if (!existing || existing.nonce !== nonce) return;
  atomicWriteJson(paths.lockPath, { ...existing, pid, updatedAt: Date.now() }, { mode: 0o600 });
}

export function releaseUpdateLock(paths, nonce) {
  if (!nonce) return;
  try {
    const existing = readLock(paths);
    if (existing?.nonce === nonce) {
      unlinkSync(paths.lockPath);
    }
  } catch {}
}

function copyTree(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const name of readdirSync(srcDir)) {
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    const stat = lstatSync(src);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      copyTree(src, dst);
    } else if (stat.isFile()) {
      copyFileSync(src, dst);
    }
  }
}

function pruneOldBackups(backupsDir, keep = MAX_BACKUPS) {
  if (!existsSync(backupsDir)) return;
  const entries = readdirSync(backupsDir)
    .map((name) => {
      const full = join(backupsDir, name);
      try {
        const st = lstatSync(full);
        return st.isDirectory() ? { name, full, mtimeMs: st.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const old of entries.slice(keep)) {
    try {
      rmSync(old.full, { recursive: true, force: true });
    } catch {}
  }
}

export function rollbackFromBackup(backupDir, pluginDir) {
  if (!backupDir || !existsSync(backupDir)) {
    throw new Error('备份目录不存在，无法回滚');
  }
  mkdirSync(pluginDir, { recursive: true });

  // Remove current files in pluginDir (except backup safety; never touches dataDir)
  for (const entry of readdirSync(pluginDir)) {
    const full = join(pluginDir, entry);
    try {
      rmSync(full, { recursive: true, force: true });
    } catch {}
  }

  // Restore files atomically from backupDir
  function restoreTree(src, dst) {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) {
      const from = join(src, name);
      const to = join(dst, name);
      const st = lstatSync(from);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        restoreTree(from, to);
      } else if (st.isFile()) {
        const bytes = readFileSync(from);
        atomicWriteFile(to, bytes, { mode: name.endsWith('.sh') ? 0o755 : 0o644 });
      }
    }
  }
  restoreTree(backupDir, pluginDir);
}

export function recoverInterruptedInstall(paths) {
  if (!existsSync(paths.inProgressPath)) return false;
  const lock = readLock(paths);
  if (lock && isPidAlive(lock.pid) && Date.now() - Number(lock.startedAt || 0) < UPDATE_TIMEOUT_MS) {
    return false;
  }

  try {
    const marker = JSON.parse(readFileSync(paths.inProgressPath, 'utf8'));
    if (marker?.backupDir && existsSync(marker.backupDir) && marker?.pluginDir) {
      rollbackFromBackup(marker.backupDir, marker.pluginDir);
      unlinkSync(paths.inProgressPath);
      writeUpdateState(paths, {
        status: 'rolled-back',
        phase: 'rolled-back',
        stepIndex: 0,
        totalSteps: 6,
        fromVersion: marker.fromVersion || '',
        targetVersion: marker.targetVersion || '',
        attemptId: marker.attemptId || '',
        message: '检测到上次更新意外中断，已自动回滚至上一可用版本',
        error: '更新过程被中断，已自动恢复旧版本'
      });
      return true;
    }
  } catch {}
  return false;
}

export function getUpdateStatus({ pluginRoot, dataDir, runningVersion = '', attemptId } = {}) {
  const paths = resolveMaintenancePaths({ pluginRoot, dataDir });
  recoverInterruptedInstall(paths);

  const installedVersion = readInstalledVersion(paths.pluginDir, runningVersion || '1.0.0');
  const currentRunning = runningVersion || installedVersion;
  const state = readUpdateState(paths);

  if (!state || (attemptId && state.attemptId && state.attemptId !== attemptId)) {
    return {
      status: 'idle',
      phase: 'idle',
      runningVersion: currentRunning,
      installedVersion,
      restarted: compareVersions(currentRunning, installedVersion) === 0
    };
  }

  const activeStatuses = new Set(['preparing', 'downloading', 'verifying', 'staging', 'installing', 'reloading']);
  if (activeStatuses.has(state.status)) {
    if (Date.now() - Number(state.at || 0) > UPDATE_TIMEOUT_MS) {
      const timedOut = {
        ...state,
        status: 'failed',
        phase: 'failed',
        message: '更新超时，请重试',
        error: '更新超时'
      };
      writeUpdateState(paths, timedOut);
      return { ...timedOut, runningVersion: currentRunning, installedVersion };
    }
    const lock = readLock(paths);
    if (lock && Date.now() - Number(state.at || 0) > 4000 && !isPidAlive(lock.pid)) {
      const deadSummary = readWorkerLogSummary(paths);
      const crashed = {
        ...state,
        status: 'failed',
        phase: 'failed',
        message: deadSummary ? `更新子进程异常退出：${deadSummary}` : '更新子进程异常退出',
        error: deadSummary || '更新子进程异常退出'
      };
      writeUpdateState(paths, crashed);
      return { ...crashed, runningVersion: currentRunning, installedVersion };
    }
  }

  return {
    ...state,
    runningVersion: currentRunning,
    installedVersion
  };
}

function readWorkerLogSummary(paths) {
  try {
    if (!existsSync(paths.workerLogPath)) return '';
    const lines = readFileSync(paths.workerLogPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return (lines.at(-1) || '').slice(0, 180);
  } catch {
    return '';
  }
}

export async function startUpdate({
  pluginRoot,
  dataDir,
  runningVersion = '',
  force = false,
  allowSameVersion = false,
  skipReload = false,
  env = process.env
} = {}) {
  const paths = resolveMaintenancePaths({ pluginRoot, dataDir });
  recoverInterruptedInstall(paths);

  const project = readProjectConfig(paths.pluginDir);
  const check = await checkForUpdates({
    pluginRoot: paths.pluginDir,
    dataDir: paths.dataDir,
    currentVersion: runningVersion,
    force: true,
    env
  });

  if (!check.ok) {
    throw new Error(check.error || '检查更新失败，无法获取版本信息');
  }

  const cmp = compareVersions(check.latestVersion, check.installedVersion);
  if (!allowSameVersion && !force && (cmp === null || cmp <= 0)) {
    return {
      ok: true,
      started: false,
      alreadyUpToDate: true,
      currentVersion: check.installedVersion,
      latestVersion: check.latestVersion,
      message: `当前已是最新版本 v${check.installedVersion}`
    };
  }

  const attemptId = randomUUID().slice(0, 12);
  const lock = acquireUpdateLock(paths, { attemptId, pid: process.pid });

  try {
    mkdirSync(paths.stagingDir, { recursive: true });

    const sourceWorker = existsSync(join(paths.pluginDir, 'dist', 'update-worker.mjs'))
      ? join(paths.pluginDir, 'dist', 'update-worker.mjs')
      : join(paths.pluginDir, 'scripts', 'update-worker.mjs');

    if (!existsSync(sourceWorker)) {
      throw new Error(`找不到更新工作进程脚本: ${sourceWorker}`);
    }

    // Copy worker outside pluginDir so replacing pluginDir never disrupts the running worker
    const stagedWorker = join(paths.stagingDir, `worker-${attemptId}.mjs`);
    copyFileSync(sourceWorker, stagedWorker);

    const planPath = join(paths.stagingDir, `plan-${attemptId}.json`);
    const plan = {
      attemptId,
      lockNonce: lock.nonce,
      pluginDir: paths.pluginDir,
      dataDir: paths.dataDir,
      fromVersion: check.installedVersion,
      targetVersion: check.latestVersion,
      bundleName: check.bundleName,
      bundleUrl: check.bundleUrl,
      checksumUrl: check.checksumUrl,
      expectedSha256: check.sha256,
      releaseNotes: check.releaseNotes || '',
      mcpServerName: project.mcpServerName || 'agy-analytics_dashboard',
      provider: project.provider || 'github',
      githubUrl: project.githubUrl || '',
      gitlabUrl: project.gitlabUrl || '',
      gitlabProjectId: project.gitlabProjectId || '',
      skipReload: Boolean(skipReload),
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS || '',
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN || ''
    };
    atomicWriteJson(planPath, plan, { mode: 0o600 });

    writeUpdateState(paths, {
      status: 'preparing',
      phase: 'preparing',
      stepIndex: 1,
      totalSteps: 6,
      attemptId,
      fromVersion: plan.fromVersion,
      targetVersion: plan.targetVersion,
      releaseNotes: plan.releaseNotes,
      message: `正在准备从 v${plan.fromVersion} 升级至 v${plan.targetVersion}…`,
      progressPct: 8
    });

    const logFd = openSync(paths.workerLogPath, 'w', 0o600);
    let child;
    try {
      child = spawn(process.execPath, ['--no-warnings', stagedWorker, planPath], {
        cwd: paths.dataDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...env,
          AGY_UPDATE_WORKER: '1'
        }
      });
      child.unref();
    } finally {
      try {
        closeSync(logFd);
      } catch {}
    }

    if (child.pid) {
      updateLockOwner(paths, lock.nonce, child.pid);
    }

    return {
      ok: true,
      started: true,
      attemptId,
      status: 'preparing',
      fromVersion: plan.fromVersion,
      targetVersion: plan.targetVersion,
      releaseNotes: plan.releaseNotes
    };
  } catch (err) {
    releaseUpdateLock(paths, lock.nonce);
    writeUpdateState(paths, {
      status: 'failed',
      phase: 'failed',
      stepIndex: 0,
      totalSteps: 6,
      attemptId,
      fromVersion: check.installedVersion,
      targetVersion: check.latestVersion,
      message: `启动更新失败：${err.message}`,
      error: err.message
    });
    throw err;
  }
}

async function downloadWithChecks(url, headers, project, env, onProgress) {
  let currentUrl = url;
  for (let hop = 0; hop <= 5; hop++) {
    if (!isAllowedDownloadUrl(currentUrl, project, env)) {
      throw new Error(`下载链接被安全策略拦截: ${currentUrl}`);
    }
    const res = await fetch(currentUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error(`重定向缺少 Location 头 (HTTP ${res.status})`);
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }

    if (!res.ok) {
      throw new Error(`下载失败: HTTP ${res.status}`);
    }

    const totalBytes = Number(res.headers.get('content-length') || 0);
    const chunks = [];
    let downloadedBytes = 0;

    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        downloadedBytes += buf.length;
        if (downloadedBytes > 32 * 1024 * 1024) {
          throw new Error('下载包体积超过 32MB 限制');
        }
        chunks.push(buf);
        onProgress?.(downloadedBytes, totalBytes);
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      downloadedBytes = buf.length;
      chunks.push(buf);
      onProgress?.(downloadedBytes, totalBytes);
    }

    return Buffer.concat(chunks);
  }
  throw new Error('下载重定向次数过多');
}

async function fetchExpectedChecksumFromFile(checksumUrl, headers, project, env) {
  if (!checksumUrl) return null;
  try {
    const buf = await downloadWithChecks(checksumUrl, headers, project, env);
    const match = buf.toString('utf8').trim().match(/^([0-9a-fA-F]{64})\b/);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

async function triggerMcpReload(lsAddress, csrfToken, serverName) {
  if (!lsAddress || !csrfToken) {
    return { attempted: false, ok: false, reason: 'missing-ls-env' };
  }
  const url = `http://${lsAddress}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': csrfToken
    },
    body: JSON.stringify({ serverName }),
    signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS)
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`RefreshMcpServers 失败 (HTTP ${res.status}${body ? `: ${body.slice(0, 120)}` : ''})`);
  }
  return { attempted: true, ok: true };
}

function applyStagedPackageAtomically(unpackedDir, installMeta, pluginDir) {
  mkdirSync(pluginDir, { recursive: true });
  const prevManifestPath = join(pluginDir, '.agy-install.json');
  const nextPathSet = new Set(installMeta.files.map((f) => f.path));

  // Write every file in the new package using atomic temp-file + rename
  for (const fileInfo of installMeta.files) {
    const src = resolve(unpackedDir, fileInfo.path);
    const dst = resolve(pluginDir, fileInfo.path);
    const rel = relative(pluginDir, dst);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`拒绝写入越界路径: ${fileInfo.path}`);
    }
    const bytes = readFileSync(src);
    if (sha256(bytes) !== fileInfo.sha256) {
      throw new Error(`暂存文件校验失败: ${fileInfo.path}`);
    }
    atomicWriteFile(dst, bytes, { mode: fileInfo.path.endsWith('.sh') ? 0o755 : 0o644 });
  }

  // Remove obsolete files managed by previous install
  if (existsSync(prevManifestPath)) {
    try {
      const prev = JSON.parse(readFileSync(prevManifestPath, 'utf8'));
      for (const old of prev?.files || []) {
        if (!old?.path || nextPathSet.has(old.path)) continue;
        const target = resolve(pluginDir, old.path);
        const rel = relative(pluginDir, target);
        if (!rel.startsWith('..') && !isAbsolute(rel) && existsSync(target)) {
          try {
            unlinkSync(target);
          } catch {}
        }
      }
    } catch {}
  }

  // Clean legacy non-bundled directories if any remain
  for (const legacy of ['node_modules', 'server', 'ui']) {
    const full = join(pluginDir, legacy);
    if (existsSync(full)) {
      try {
        rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  }

  // Write new .agy-install.json manifest
  atomicWriteJson(
    prevManifestPath,
    {
      id: PACKAGE_ID,
      version: installMeta.version,
      installedAt: new Date().toISOString(),
      nodeVersion: process.versions.node,
      files: installMeta.files
    },
    { mode: 0o600 }
  );

  // Verify installed files & server syntax
  for (const fileInfo of installMeta.files) {
    const installedPath = resolve(pluginDir, fileInfo.path);
    if (!existsSync(installedPath)) {
      throw new Error(`替换后缺少目标文件: ${fileInfo.path}`);
    }
    const actualHash = sha256(readFileSync(installedPath));
    if (actualHash !== fileInfo.sha256) {
      throw new Error(`替换后文件校验不一致: ${fileInfo.path}`);
    }
  }

  const syntaxCheck = spawnSync(process.execPath, ['--check', join(pluginDir, 'dist', 'server.mjs')], {
    encoding: 'utf8',
    timeout: 10_000
  });
  if (syntaxCheck.status !== 0) {
    throw new Error(`新版本服务端语法自检失败: ${(syntaxCheck.stderr || '').trim().slice(0, 160)}`);
  }
}

export async function runUpdateWorker(planPath, { env = process.env } = {}) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const paths = resolveMaintenancePaths({ pluginRoot: plan.pluginDir, dataDir: plan.dataDir });
  const project = {
    provider: plan.provider,
    githubUrl: plan.githubUrl,
    gitlabUrl: plan.gitlabUrl,
    gitlabProjectId: plan.gitlabProjectId
  };

  updateLockOwner(paths, plan.lockNonce, process.pid);

  const unpackedDir = join(paths.stagingDir, `unpacked-${plan.attemptId}`);
  const backupDir = join(paths.backupsDir, `backup-v${plan.fromVersion}-${plan.attemptId}`);
  let backupCreated = false;
  let pluginModified = false;

  const setStep = (status, stepIndex, message, extra = {}) => {
    writeUpdateState(paths, {
      status,
      phase: status,
      stepIndex,
      totalSteps: 6,
      attemptId: plan.attemptId,
      fromVersion: plan.fromVersion,
      targetVersion: plan.targetVersion,
      releaseNotes: plan.releaseNotes || '',
      message,
      ...extra
    });
  };

  try {
    // Step 1: preparing
    setStep('preparing', 1, `正在准备升级任务（v${plan.fromVersion} → v${plan.targetVersion}）…`, { progressPct: 10 });

    // Step 2: downloading
    setStep('downloading', 2, `正在下载更新包 ${plan.bundleName || ''}…`, { progressPct: 22 });
    const headers = getAuthHeaders(project, env);
    let lastProgressAt = 0;
    const bundleBytes = await downloadWithChecks(plan.bundleUrl, headers, project, env, (dl, total) => {
      const now = Date.now();
      if (now - lastProgressAt < 250) return;
      lastProgressAt = now;
      const pct = total > 0 ? Math.min(48, 22 + Math.round((dl / total) * 26)) : 35;
      setStep('downloading', 2, `正在下载更新包（${(dl / 1024).toFixed(0)} KB${total > 0 ? ` / ${(total / 1024).toFixed(0)} KB` : ''}）…`, {
        progressPct: pct,
        downloadedBytes: dl,
        totalBytes: total
      });
    });

    // Step 3: verifying (strict SHA-256 + internal per-file validation)
    setStep('verifying', 3, '正在执行 SHA-256 强校验与完整性验证…', { progressPct: 55 });
    const actualSha = sha256(bundleBytes);
    const expectedSha = String(plan.expectedSha256 || '').trim().toLowerCase();
    if (!expectedSha || actualSha !== expectedSha) {
      throw new Error(`SHA-256 校验失败：期望 ${expectedSha || '(空)'}，实际 ${actualSha}`);
    }

    const fileSha = await fetchExpectedChecksumFromFile(plan.checksumUrl, headers, project, env);
    if (fileSha && fileSha !== actualSha) {
      throw new Error(`.sha256 校验文件与更新包不一致：文件声明 ${fileSha}，实际 ${actualSha}`);
    }

    const bundle = decodePackage(bundleBytes, plan.targetVersion);

    // Step 4: staging
    setStep('staging', 4, `正在解包至暂存区（共 ${bundle.files.length} 个文件）…`, { progressPct: 68 });
    rmSync(unpackedDir, { recursive: true, force: true });
    const installMeta = writePackage(bundle, unpackedDir);

    // Step 5: backup & atomic replace
    setStep('installing', 5, `正在备份 v${plan.fromVersion} 并原子替换插件目录…`, { progressPct: 80 });
    mkdirSync(paths.backupsDir, { recursive: true });
    if (existsSync(paths.pluginDir)) {
      copyTree(paths.pluginDir, backupDir);
      backupCreated = true;
    }

    // Write interrupted-install recovery marker before touching pluginDir
    atomicWriteJson(
      paths.inProgressPath,
      {
        attemptId: plan.attemptId,
        fromVersion: plan.fromVersion,
        targetVersion: plan.targetVersion,
        pluginDir: paths.pluginDir,
        backupDir,
        startedAt: Date.now()
      },
      { mode: 0o600 }
    );

    pluginModified = true;
    applyStagedPackageAtomically(unpackedDir, installMeta, paths.pluginDir);

    // Step 6: reload MCP server
    setStep('reloading', 6, '文件替换完成，正在自动重载 MCP 服务…', { progressPct: 92 });
    let reloadResult = { attempted: false, ok: false, reason: 'skipped' };
    if (!plan.skipReload) {
      reloadResult = await triggerMcpReload(plan.lsAddress, plan.csrfToken, plan.mcpServerName);
    }

    // Clear recovery marker only after everything succeeded
    try {
      unlinkSync(paths.inProgressPath);
    } catch {}

    pruneOldBackups(paths.backupsDir, MAX_BACKUPS);

    const needsManualReload = !reloadResult.ok;
    setStep(
      'completed',
      6,
      reloadResult.ok
        ? `已成功升级至 v${plan.targetVersion}，MCP 服务已自动重载！`
        : `已成功安装 v${plan.targetVersion}！点击「重新加载」或重新打开面板即可使用新版本。`,
      {
        progressPct: 100,
        reloaded: Boolean(reloadResult.ok),
        needsManualReload,
        sha256: actualSha,
        backupDir: backupCreated ? backupDir : ''
      }
    );
    return 0;
  } catch (err) {
    const errMsg = err?.message || String(err);
    let rolledBack = false;
    let rollbackError = '';

    if (pluginModified && backupCreated) {
      try {
        rollbackFromBackup(backupDir, paths.pluginDir);
        rolledBack = true;
      } catch (rbErr) {
        rollbackError = rbErr?.message || String(rbErr);
      }
    }

    try {
      unlinkSync(paths.inProgressPath);
    } catch {}

    writeUpdateState(paths, {
      status: rolledBack ? 'rolled-back' : 'failed',
      phase: rolledBack ? 'rolled-back' : 'failed',
      stepIndex: 0,
      totalSteps: 6,
      attemptId: plan.attemptId,
      fromVersion: plan.fromVersion,
      targetVersion: plan.targetVersion,
      message: rolledBack
        ? `升级失败并已自动回滚至 v${plan.fromVersion}（原因：${errMsg}）`
        : `升级失败：${errMsg}${rollbackError ? `（回滚异常：${rollbackError}）` : ''}`,
      error: errMsg,
      rolledBack,
      progressPct: 0
    });
    return 1;
  } finally {
    try {
      rmSync(unpackedDir, { recursive: true, force: true });
    } catch {}
    try {
      unlinkSync(planPath);
    } catch {}
    try {
      const stagedWorker = join(paths.stagingDir, `worker-${plan.attemptId}.mjs`);
      if (existsSync(stagedWorker)) unlinkSync(stagedWorker);
    } catch {}
    releaseUpdateLock(paths, plan.lockNonce);
  }
}
