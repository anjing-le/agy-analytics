import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { releaseBundleName } from './package.mjs';

export const DEFAULT_CHECK_TTL_MS = 30 * 60 * 1000; // 30 minutes
const CHECK_TIMEOUT_MS = 15_000;

export function readProjectConfig(pluginRoot) {
  const defaults = {
    name: 'AGY Analytics',
    pluginId: 'agy-analytics',
    mcpServerName: 'agy-analytics_dashboard',
    provider: 'github',
    githubUrl: 'https://github.com/anjing-le/agy-analytics',
    gitlabUrl: '',
    gitlabProjectId: '',
    channel: 'stable',
    minNodeVersion: '22.13.0'
  };
  try {
    const raw = JSON.parse(readFileSync(join(pluginRoot, 'project.json'), 'utf8'));
    return { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
  } catch {
    return defaults;
  }
}

export function readInstalledVersion(pluginRoot, fallback = '1.0.0') {
  try {
    const pluginJson = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    if (typeof pluginJson?.version === 'string' && pluginJson.version.trim()) {
      return pluginJson.version.trim();
    }
  } catch {}
  return fallback;
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
    value.trim()
  );
  if (!match) return null;
  if (match[4]?.split('.').some((id) => /^0\d+$/.test(id))) return null;
  return match;
}

function compareNumeric(a, b) {
  if (a.length !== b.length) return a.length > b.length ? 1 : -1;
  return a === b ? 0 : a > b ? 1 : -1;
}

export function compareVersions(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const ord = compareNumeric(x[i], y[i]);
    if (ord !== 0) return ord;
  }
  if (!x[4] && !y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;
  const left = x[4].split('.');
  const right = y[4].split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    if (left[i] === right[i]) continue;
    const ln = /^\d+$/.test(left[i]);
    const rn = /^\d+$/.test(right[i]);
    if (ln && rn) return compareNumeric(left[i], right[i]);
    if (ln !== rn) return ln ? -1 : 1;
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function parseGithubRepo(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
    const m = parsed.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (!m) return null;
    return { owner: m[1], repo: m[2] };
  } catch {
    return null;
  }
}

export function parseGitlabRepo(url, projectId = '') {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const path = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    if (!path) return null;
    return {
      origin: parsed.origin,
      path,
      encodedPath: projectId ? String(projectId) : encodeURIComponent(path)
    };
  } catch {
    return null;
  }
}

export function isAllowedDownloadUrl(rawUrl, project, env = process.env) {
  try {
    const u = new URL(rawUrl);

    // Explicit test/mirror manifest override allows same-origin downloads
    const overrideUrl = env.AGY_ANALYTICS_MANIFEST_URL || '';
    if (overrideUrl) {
      const ov = new URL(overrideUrl);
      if (u.origin === ov.origin) return true;
    }

    if (u.protocol !== 'https:' || u.username || u.password) return false;

    const gh = parseGithubRepo(project?.githubUrl || '');
    if (gh) {
      if (
        u.hostname === 'github.com' &&
        u.pathname.toLowerCase().startsWith(`/${gh.owner}/${gh.repo}/releases/download/`.toLowerCase())
      ) {
        return true;
      }
      if (u.hostname === 'api.github.com' && u.pathname.toLowerCase().startsWith(`/repos/${gh.owner}/${gh.repo}/`.toLowerCase())) {
        return true;
      }
      if (u.hostname.endsWith('.githubusercontent.com') && u.hostname.length > '.githubusercontent.com'.length) {
        return true;
      }
    }

    const gl = parseGitlabRepo(project?.gitlabUrl || '', project?.gitlabProjectId || '');
    if (gl && u.origin === gl.origin) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

export function getAuthHeaders(project, env = process.env) {
  const headers = {
    'User-Agent': 'agy-analytics-updater',
    Accept: 'application/json'
  };
  if (project?.provider === 'gitlab') {
    const token = env.GITLAB_TOKEN || env.AGY_ANALYTICS_GITLAB_TOKEN || '';
    if (token) headers['PRIVATE-TOKEN'] = token;
  } else {
    const token = env.GITHUB_TOKEN || env.GH_TOKEN || env.AGY_ANALYTICS_GITHUB_TOKEN || '';
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function readUpdateCache(dataDir) {
  if (!dataDir) return null;
  const cachePath = join(dataDir, 'update-check.json');
  if (!existsSync(cachePath)) return null;
  try {
    const obj = JSON.parse(readFileSync(cachePath, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function writeUpdateCache(dataDir, payload) {
  if (!dataDir) return;
  try {
    atomicWriteJson(join(dataDir, 'update-check.json'), payload, { mode: 0o600 });
  } catch {}
}

export function setAutoCheckPreference(dataDir, enabled) {
  const prev = readUpdateCache(dataDir) || {};
  const next = { ...prev, autoCheckEnabled: Boolean(enabled) };
  writeUpdateCache(dataDir, next);
  return next;
}

async function fetchJson(url, headers, timeoutMs = CHECK_TIMEOUT_MS) {
  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} (${url})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function fetchFromManifestUrl(manifestUrl, project, env) {
  const headers = getAuthHeaders(project, env);
  const manifest = await fetchJson(manifestUrl, headers);
  if (!manifest?.version || !manifest?.bundleUrl || !manifest?.sha256) {
    throw new Error('manifest.json 缺少必需字段 (version/bundleUrl/sha256)');
  }
  const cleanVer = String(manifest.version).replace(/^v/i, '');
  if (!parseSemver(cleanVer)) {
    throw new Error(`manifest.json 版本号非法: ${manifest.version}`);
  }
  const gh = parseGithubRepo(project?.githubUrl || '');
  const releaseUrl =
    manifest.releaseUrl ||
    (gh ? `https://github.com/${gh.owner}/${gh.repo}/releases/tag/v${cleanVer}` : project?.gitlabUrl || '');

  return {
    version: cleanVer,
    channel: manifest.channel || project?.channel || 'stable',
    bundleName: manifest.bundleName || releaseBundleName(cleanVer),
    bundleUrl: manifest.bundleUrl,
    checksumUrl: manifest.checksumUrl || `${manifest.bundleUrl}.sha256`,
    sha256: String(manifest.sha256).trim().toLowerCase(),
    sizeBytes: Number(manifest.sizeBytes || 0),
    releaseNotes: String(manifest.releaseNotes || '').trim(),
    minNodeVersion: String(manifest.minNodeVersion || project?.minNodeVersion || '22.13.0'),
    publishedAt: manifest.publishedAt || '',
    releaseUrl
  };
}

async function fetchLatestFromGithub(project, env) {
  const gh = parseGithubRepo(project?.githubUrl || '');
  if (!gh) throw new Error('project.json 中未配置有效的 GitHub 仓库地址');

  // 1. Prefer direct manifest.json from releases/latest/download (avoids 60/hr unauthenticated GitHub API rate limit)
  const directManifestUrl = `https://github.com/${gh.owner}/${gh.repo}/releases/latest/download/manifest.json`;
  try {
    return await fetchFromManifestUrl(directManifestUrl, project, env);
  } catch (directErr) {
    // 2. Fallback to GitHub Releases API
    const apiUrl = `https://api.github.com/repos/${gh.owner}/${gh.repo}/releases/latest`;
    const headers = getAuthHeaders(project, env);
    let release;
    try {
      release = await fetchJson(apiUrl, headers);
    } catch (apiErr) {
      throw new Error(`无法检查 GitHub 更新：${directErr.message}；API 兜底失败：${apiErr.message}`);
    }
    const cleanVer = String(release.tag_name || '').replace(/^v/i, '');
    if (!parseSemver(cleanVer)) throw new Error(`无效的 Release Tag: ${release.tag_name}`);

    const assets = Array.isArray(release.assets) ? release.assets : [];
    const manifestAsset = assets.find((a) => a.name === 'manifest.json');
    if (manifestAsset?.browser_download_url) {
      const m = await fetchFromManifestUrl(manifestAsset.browser_download_url, project, env);
      if (!m.releaseNotes && release.body) m.releaseNotes = String(release.body).trim();
      return m;
    }

    const expectedBundle = releaseBundleName(cleanVer);
    const bundleAsset = assets.find((a) => a.name === expectedBundle);
    const shaAsset = assets.find((a) => a.name === `${expectedBundle}.sha256`);
    if (!bundleAsset?.browser_download_url || !shaAsset?.browser_download_url) {
      throw new Error(`Release v${cleanVer} 缺少更新包或校验文件`);
    }

    const shaRes = await fetch(shaAsset.browser_download_url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    if (!shaRes.ok) throw new Error(`读取校验文件失败: HTTP ${shaRes.status}`);
    const shaMatch = (await shaRes.text()).trim().match(/^([0-9a-fA-F]{64})\b/);
    if (!shaMatch) throw new Error('校验文件格式无效');

    return {
      version: cleanVer,
      channel: project?.channel || 'stable',
      bundleName: expectedBundle,
      bundleUrl: bundleAsset.browser_download_url,
      checksumUrl: shaAsset.browser_download_url,
      sha256: shaMatch[1].toLowerCase(),
      sizeBytes: Number(bundleAsset.size || 0),
      releaseNotes: String(release.body || '').trim(),
      minNodeVersion: project?.minNodeVersion || '22.13.0',
      publishedAt: release.published_at || '',
      releaseUrl: release.html_url || `https://github.com/${gh.owner}/${gh.repo}/releases/tag/v${cleanVer}`
    };
  }
}

async function fetchLatestFromGitlab(project, env) {
  const gl = parseGitlabRepo(project?.gitlabUrl || '', project?.gitlabProjectId || '');
  if (!gl) throw new Error('project.json 中未配置有效的 GitLab 仓库地址');
  const headers = getAuthHeaders(project, env);
  const apiUrl = `${gl.origin}/api/v4/projects/${gl.encodedPath}/releases/permalink/latest`;
  const release = await fetchJson(apiUrl, headers);
  const links = release?.assets?.links || [];
  const manifestLink = links.find((l) => l.name === 'manifest.json' || String(l.url || '').endsWith('/manifest.json'));
  if (!manifestLink?.url) {
    throw new Error('GitLab Release 中未找到 manifest.json 资产链接');
  }
  const m = await fetchFromManifestUrl(manifestLink.url, project, env);
  if (!m.releaseNotes && release.description) m.releaseNotes = String(release.description).trim();
  return m;
}

export async function checkForUpdates({
  pluginRoot,
  dataDir,
  currentVersion,
  force = false,
  ttlMs = DEFAULT_CHECK_TTL_MS,
  env = process.env
} = {}) {
  const project = readProjectConfig(pluginRoot);
  const installedVersion = readInstalledVersion(pluginRoot, currentVersion || '1.0.0');
  const runningVersion = currentVersion || installedVersion;
  const cached = readUpdateCache(dataDir);
  const autoCheckEnabled = cached?.autoCheckEnabled !== false;

  if (!force && !autoCheckEnabled) {
    return {
      ok: true,
      skipped: true,
      autoCheckEnabled: false,
      currentVersion: runningVersion,
      installedVersion,
      latestVersion: cached?.latestVersion || installedVersion,
      updateAvailable: false,
      checkedAt: cached?.checkedAt || null,
      source: project.provider === 'gitlab' ? project.gitlabUrl : project.githubUrl
    };
  }

  const now = Date.now();
  if (
    !force &&
    cached?.checkedAt &&
    now - cached.checkedAt < ttlMs &&
    cached?.latestVersion &&
    cached?.ok
  ) {
    const cmp = compareVersions(cached.latestVersion, installedVersion);
    return {
      ...cached,
      fromCache: true,
      autoCheckEnabled,
      currentVersion: runningVersion,
      installedVersion,
      updateAvailable: cmp !== null && cmp > 0
    };
  }

  try {
    let latest;
    const overrideManifest = env.AGY_ANALYTICS_MANIFEST_URL || '';
    if (overrideManifest) {
      latest = await fetchFromManifestUrl(overrideManifest, project, env);
    } else if (project.provider === 'gitlab') {
      latest = await fetchLatestFromGitlab(project, env);
    } else {
      latest = await fetchLatestFromGithub(project, env);
    }

    if (!isAllowedDownloadUrl(latest.bundleUrl, project, env)) {
      throw new Error(`下载地址不在允许白名单内: ${latest.bundleUrl}`);
    }

    const cmp = compareVersions(latest.version, installedVersion);
    const updateAvailable = cmp !== null && cmp > 0;

    const result = {
      ok: true,
      fromCache: false,
      autoCheckEnabled,
      checkedAt: now,
      currentVersion: runningVersion,
      installedVersion,
      latestVersion: latest.version,
      updateAvailable,
      channel: latest.channel,
      bundleName: latest.bundleName,
      bundleUrl: latest.bundleUrl,
      checksumUrl: latest.checksumUrl,
      sha256: latest.sha256,
      sizeBytes: latest.sizeBytes,
      releaseNotes: latest.releaseNotes,
      minNodeVersion: latest.minNodeVersion,
      publishedAt: latest.publishedAt,
      releaseUrl: latest.releaseUrl,
      source: overrideManifest || (project.provider === 'gitlab' ? project.gitlabUrl : project.githubUrl),
      error: null
    };

    writeUpdateCache(dataDir, result);
    return result;
  } catch (err) {
    const failed = {
      ok: false,
      fromCache: false,
      autoCheckEnabled,
      checkedAt: now,
      currentVersion: runningVersion,
      installedVersion,
      latestVersion: cached?.latestVersion || null,
      updateAvailable: false,
      error: err?.message || String(err),
      source: project.provider === 'gitlab' ? project.gitlabUrl : project.githubUrl
    };
    return failed;
  }
}
