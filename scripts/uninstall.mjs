#!/usr/bin/env node
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const PLUGIN_ID = 'agy-analytics';
const argv = process.argv.slice(2);
let home = homedir();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--home' && argv[i + 1]) home = resolve(argv[++i]);
}

const pluginDir = join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
const dataDir = join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);

if (existsSync(pluginDir)) {
  rmSync(pluginDir, { recursive: true, force: true });
  console.log(`✅ 已卸载插件目录：${pluginDir}`);
} else {
  console.log(`插件目录不存在，无需卸载：${pluginDir}`);
}
console.log(`ℹ️  您的历史归档与缓存已保留在：${dataDir}`);
