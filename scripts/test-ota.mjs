import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectPackage, encodePackage, releaseBundleName, sha256, writePackage } from '../server/package.mjs';
import { checkForUpdates } from '../server/updates.mjs';
import { getUpdateStatus, resolveMaintenancePaths, startUpdate } from '../server/update-manager.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function makeVersionedBundle(version) {
  const bundle = collectPackage(REPO_ROOT);
  const files = bundle.files.map((f) => {
    if (f.path === 'package.json' || f.path === 'plugin.json') {
      const obj = JSON.parse(Buffer.from(f.data, 'base64').toString('utf8'));
      obj.version = version;
      const bytes = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
      return { path: f.path, sha256: sha256(bytes), data: bytes.toString('base64') };
    }
    return f;
  });
  const updated = { ...bundle, version, files };
  const gz = encodePackage(updated);
  return { bundle: updated, gz, hash: sha256(gz) };
}

async function waitForTerminalStatus(opts, attemptId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = getUpdateStatus({ ...opts, attemptId });
    if (['completed', 'failed', 'rolled-back'].includes(st.status)) return st;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('Timed out waiting for update worker');
}

async function runTests() {
  const workDir = mkdtempSync(join(tmpdir(), 'agy-analytics-ota-test-'));
  let reloadCalls = [];
  let reloadShouldFail = false;
  let currentManifest = null;
  let currentGz = null;
  let currentShaText = '';

  const httpServer = createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(currentManifest));
      return;
    }
    if (req.url?.endsWith('.bundle.gz')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(currentGz.length)
      });
      res.end(currentGz);
      return;
    }
    if (req.url?.endsWith('.bundle.gz.sha256')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(currentShaText);
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/RefreshMcpServers') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        reloadCalls.push({
          csrf: req.headers['x-codeium-csrf-token'],
          body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
        });
        if (reloadShouldFail) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated reload failure' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const pluginDir = join(workDir, 'plugin');
    const dataDir = join(workDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    // Seed persistent plugin_data that MUST survive every update and rollback
    const archivePayload = JSON.stringify({ sentinel: 'DO_NOT_DELETE', records: [1, 2, 3] });
    const cachePayload = JSON.stringify({ version: 2, marker: 'KEEP_ME' });
    writeFileSync(join(dataDir, 'archive.json'), archivePayload, 'utf8');
    writeFileSync(join(dataDir, 'db-cache.json'), cachePayload, 'utf8');

    // Install v1.0.0 baseline
    const v100 = makeVersionedBundle('1.0.0');
    writePackage(v100.bundle, pluginDir);

    const v101 = makeVersionedBundle('1.0.1');
    const bundleName101 = releaseBundleName('1.0.1');
    const env = {
      ...process.env,
      AGY_ANALYTICS_MANIFEST_URL: `${baseUrl}/manifest.json`,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token'
    };

    // --- Test 1: Tampered SHA-256 must fail cleanly without touching v1.0.0 or plugin_data ---
    currentGz = v101.gz;
    currentShaText = `${'0'.repeat(64)}  ${bundleName101}\n`;
    currentManifest = {
      version: '1.0.1',
      bundleName: bundleName101,
      bundleUrl: `${baseUrl}/${bundleName101}`,
      checksumUrl: `${baseUrl}/${bundleName101}.sha256`,
      sha256: 'f'.repeat(64),
      releaseNotes: 'Test tampered release'
    };

    const badStart = await startUpdate({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0', env });
    assert.equal(badStart.started, true);
    const badResult = await waitForTerminalStatus({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0' }, badStart.attemptId);
    assert.equal(badResult.status, 'failed');
    assert.match(badResult.error, /SHA-256/);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.equal(readFileSync(join(dataDir, 'archive.json'), 'utf8'), archivePayload);
    console.log('✅ Test 1 passed: SHA-256 mismatch blocked safely; v1.0.0 & plugin_data intact');

    // --- Test 2: Reload failure after swap must automatically rollback to v1.0.0 ---
    reloadShouldFail = true;
    currentShaText = `${v101.hash}  ${bundleName101}\n`;
    currentManifest = {
      version: '1.0.1',
      bundleName: bundleName101,
      bundleUrl: `${baseUrl}/${bundleName101}`,
      checksumUrl: `${baseUrl}/${bundleName101}.sha256`,
      sha256: v101.hash,
      releaseNotes: 'Test reload rollback'
    };

    const rbStart = await startUpdate({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0', env });
    const rbResult = await waitForTerminalStatus({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0' }, rbStart.attemptId);
    assert.equal(rbResult.status, 'rolled-back');
    assert.equal(rbResult.rolledBack, true);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.equal(readFileSync(join(dataDir, 'db-cache.json'), 'utf8'), cachePayload);
    console.log('✅ Test 2 passed: Reload failure auto-rolled back to v1.0.0; plugin_data intact');

    // --- Test 3: Normal OTA v1.0.0 -> v1.0.1 with RefreshMcpServers reload ---
    reloadShouldFail = false;
    reloadCalls = [];
    const check = await checkForUpdates({ pluginRoot: pluginDir, dataDir, currentVersion: '1.0.0', force: true, env });
    assert.equal(check.ok, true);
    assert.equal(check.updateAvailable, true);
    assert.equal(check.latestVersion, '1.0.1');

    const okStart = await startUpdate({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0', env });
    const okResult = await waitForTerminalStatus({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0' }, okStart.attemptId);
    assert.equal(okResult.status, 'completed');
    assert.equal(okResult.reloaded, true);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '1.0.1');
    assert.equal(JSON.parse(readFileSync(join(pluginDir, '.agy-install.json'), 'utf8')).version, '1.0.1');
    assert.equal(reloadCalls.length, 1);
    assert.equal(reloadCalls[0].csrf, 'test-csrf-token');
    assert.equal(reloadCalls[0].body.serverName, 'agy-analytics_dashboard');
    assert.equal(readFileSync(join(dataDir, 'archive.json'), 'utf8'), archivePayload);
    assert.equal(readFileSync(join(dataDir, 'db-cache.json'), 'utf8'), cachePayload);
    console.log('✅ Test 3 passed: Normal OTA v1.0.0 -> v1.0.1 + RefreshMcpServers + plugin_data intact');

    // --- Test 4: Interrupted install recovery ---
    const paths = resolveMaintenancePaths({ pluginRoot: pluginDir, dataDir });
    writeFileSync(join(pluginDir, 'plugin.json'), '{"name":"agy-analytics","version":"0.0.0-broken"}', 'utf8');
    writeFileSync(
      paths.inProgressPath,
      JSON.stringify({
        attemptId: 'interrupted-1',
        fromVersion: '1.0.0',
        targetVersion: '1.0.1',
        pluginDir,
        backupDir: okResult.backupDir
      }),
      'utf8'
    );
    const recoveredStatus = getUpdateStatus({ pluginRoot: pluginDir, dataDir, runningVersion: '1.0.0' });
    assert.equal(recoveredStatus.status, 'rolled-back');
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.equal(existsSync(paths.inProgressPath), false);
    console.log('✅ Test 4 passed: Interrupted install marker auto-recovered backup cleanly');

    console.log('\n🎉 All 4 OTA integration tests passed!');
  } finally {
    httpServer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('❌ OTA test failed:', err);
  process.exitCode = 1;
});
