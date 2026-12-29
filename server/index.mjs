import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { saveUserProfile, scanUsageAnalytics } from './scanner.mjs';
import { checkForUpdates, readInstalledVersion, setAutoCheckPreference } from './updates.mjs';
import { getUpdateStatus, recoverInterruptedInstall, resolveMaintenancePaths, startUpdate } from './update-manager.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Support running from either dist/server.mjs or server/index.mjs
const PLUGIN_ROOT = existsSync(join(__dirname, '..', 'plugin.json'))
  ? resolve(__dirname, '..')
  : resolve(__dirname);

const APP_URI = 'ui://agy-analytics/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const RUNNING_VERSION =
  typeof __AGY_ANALYTICS_VERSION__ !== 'undefined'
    ? __AGY_ANALYTICS_VERSION__
    : readInstalledVersion(PLUGIN_ROOT, '1.0.0');

function parseDataDirArg() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
  }
  return process.env.AGY_ANALYTICS_DATA_DIR || '';
}

const DATA_DIR = parseDataDirArg();
const MAINT_PATHS = resolveMaintenancePaths({ pluginRoot: PLUGIN_ROOT, dataDir: DATA_DIR });

// Automatically recover if a previous update was killed mid-replace
try {
  recoverInterruptedInstall(MAINT_PATHS);
} catch {}

function loadAppHtml() {
  const htmlPath = process.env.AGY_ANALYTICS_HTML || join(PLUGIN_ROOT, 'dist', 'app.html');
  return readFileSync(htmlPath, 'utf8');
}

function formatShortCn(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1e8) return `${(tokens / 1e8).toFixed(1)}亿`;
  if (tokens >= 1e4) return `${(tokens / 1e4).toFixed(1)}万`;
  return String(Math.round(tokens));
}

const server = new Server(
  { name: 'agy-analytics', version: RUNNING_VERSION },
  {
    capabilities: {
      tools: {},
      resources: {}
    }
  }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'AGY Analytics Dashboard',
      description: 'Personal Antigravity local token and model usage analytics UI',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    }
  ]
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false
          }
        }
      }
    ]
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_analytics',
      title: 'AGY Analytics',
      description: '打开个人 Antigravity 本机 Token 与模型用量分析看板。',
      inputSchema: {
        type: 'object',
        properties: {
          range: {
            type: 'string',
            enum: ['all', '30d', '7d'],
            description: '模型排名统计范围：all（全部）、30d（近30天）、7d（近7天）'
          }
        }
      },
      _meta: {
        ui: {
          resourceUri: APP_URI
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'AGY Analytics' },
            { type: 'aux_pane', title: 'AGY Analytics' }
          ]
        }
      }
    },
    {
      name: 'get_analytics_data',
      title: 'Refresh Analytics Data',
      description: 'Internal app-only tool to refresh local Antigravity usage statistics.',
      inputSchema: {
        type: 'object',
        properties: {
          range: { type: 'string', enum: ['all', '30d', '7d'] },
          forceRefresh: { type: 'boolean' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    {
      name: 'update_profile',
      title: 'Update Display Profile',
      description: 'Internal app-only tool to save user display name, email/subtitle, and avatar.',
      inputSchema: {
        type: 'object',
        properties: {
          displayName: { type: 'string' },
          handle: { type: 'string' },
          avatarDataUrl: { type: 'string' },
          reset: { type: 'boolean' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    {
      name: 'check_update',
      title: 'Check Plugin Updates',
      description: 'Internal app-only tool to check for newer AGY Analytics releases.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean' },
          autoCheckEnabled: { type: 'boolean' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    {
      name: 'install_update',
      title: 'Install Plugin Update',
      description: 'Internal app-only tool to download, verify SHA-256, atomically replace, and reload AGY Analytics.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    {
      name: 'get_update_status',
      title: 'Get Update Progress Status',
      description: 'Internal app-only tool to poll OTA update worker progress and rollback state.',
      inputSchema: {
        type: 'object',
        properties: {
          attemptId: { type: 'string' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === 'open_analytics' || name === 'get_analytics_data') {
    const range = ['all', '30d', '7d'].includes(args?.range) ? args.range : 'all';
    const forceRefresh = Boolean(args?.forceRefresh);
    const data = scanUsageAnalytics({ dataDir: MAINT_PATHS.dataDir, range, forceRefresh });
    const installedVersion = readInstalledVersion(PLUGIN_ROOT, RUNNING_VERSION);
    const enriched = {
      ...data,
      appVersion: RUNNING_VERSION,
      installedVersion
    };
    const summaryText = `AGY Analytics v${installedVersion}：累计 ${formatShortCn(data.overview.totalTokens)} Token（${data.overview.totalRequests.toLocaleString()} 次请求，估算 $${data.overview.totalCostUsd.toFixed(2)}），当前连续 ${data.overview.currentStreakDays} 天，共 ${data.models.length} 个模型。`;

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: enriched
    };
  }

  if (name === 'update_profile') {
    const profile = saveUserProfile(MAINT_PATHS.dataDir, {
      displayName: args?.displayName,
      handle: args?.handle,
      avatarDataUrl: args?.avatarDataUrl,
      reset: Boolean(args?.reset)
    });
    return {
      content: [{ type: 'text', text: 'Profile updated.' }],
      structuredContent: { profile }
    };
  }

  if (name === 'check_update') {
    if (typeof args?.autoCheckEnabled === 'boolean') {
      setAutoCheckPreference(MAINT_PATHS.dataDir, args.autoCheckEnabled);
    }
    const result = await checkForUpdates({
      pluginRoot: PLUGIN_ROOT,
      dataDir: MAINT_PATHS.dataDir,
      currentVersion: RUNNING_VERSION,
      force: Boolean(args?.force)
    });
    const status = getUpdateStatus({
      pluginRoot: PLUGIN_ROOT,
      dataDir: MAINT_PATHS.dataDir,
      runningVersion: RUNNING_VERSION
    });
    return {
      content: [
        {
          type: 'text',
          text: result.updateAvailable
            ? `发现新版本 v${result.latestVersion}（当前 v${result.installedVersion}）`
            : `当前版本 v${result.installedVersion}（最新 v${result.latestVersion || result.installedVersion}）`
        }
      ],
      structuredContent: {
        ...result,
        updateStatus: status
      }
    };
  }

  if (name === 'install_update') {
    try {
      const res = await startUpdate({
        pluginRoot: PLUGIN_ROOT,
        dataDir: MAINT_PATHS.dataDir,
        runningVersion: RUNNING_VERSION,
        force: Boolean(args?.force)
      });
      return {
        content: [
          {
            type: 'text',
            text: res.started
              ? `已启动 OTA 更新：v${res.fromVersion} → v${res.targetVersion}`
              : res.message || '无需更新'
          }
        ],
        structuredContent: res
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `启动更新失败：${err?.message || err}` }],
        structuredContent: {
          ok: false,
          error: err?.message || String(err)
        }
      };
    }
  }

  if (name === 'get_update_status') {
    const status = getUpdateStatus({
      pluginRoot: PLUGIN_ROOT,
      dataDir: MAINT_PATHS.dataDir,
      runningVersion: RUNNING_VERSION,
      attemptId: typeof args?.attemptId === 'string' ? args.attemptId : undefined
    });
    return {
      content: [{ type: 'text', text: status.message || status.status }],
      structuredContent: status
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);

// Pre-warm cache in background right after startup so first panel open is instant
setTimeout(() => {
  try {
    scanUsageAnalytics({ dataDir: MAINT_PATHS.dataDir, range: 'all', forceRefresh: false });
  } catch {}
}, 50);
