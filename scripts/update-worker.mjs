import { runUpdateWorker } from '../server/update-manager.mjs';

const [major, minor] = String(process.versions.node || '').split('.').map(Number);
if (!(major > 22 || (major === 22 && minor >= 13))) {
  console.error(`AGY Analytics update worker requires Node.js >= 22.13 (current: v${process.versions.node})`);
  process.exit(72);
}

const planPath = process.argv[2];
if (!planPath) {
  console.error('Missing update plan path argument');
  process.exit(2);
}

try {
  const code = await runUpdateWorker(planPath);
  process.exitCode = code;
} catch (err) {
  console.error(err?.stack || err?.message || String(err));
  process.exitCode = 1;
}
