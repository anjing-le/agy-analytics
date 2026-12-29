import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeFields, decodeTimestampMs, fieldString, firstField, nestedFields } from './protobuf.mjs';

const DB_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}\.db$/;
const CACHE_VERSION = 2;
const RESULT_CACHE_TTL_MS = 15000;

// In-memory hot cache so opening the panel returns in <2ms without re-reading JSON from disk
let memFileCache = null; // Map-like plain object: dbPath -> { stamp, data }
let memArchive = null;
let memLastResult = new Map(); // range -> { atMs, payload }

const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash (High)'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini Argon (High)'],
  [1418, 'Gemini Argon (Medium)'],
  [1419, 'Gemini Argon (Low)'],
  [1427, 'Gemini Carbon (High)'],
  [1437, 'Gemini Carbon (Medium)'],
  [1525, 'Gemini Hydrogen (High)'],
  [1526, 'Gemini Hydrogen (Medium)'],
  [1527, 'Gemini Hydrogen (Low)'],
  [1528, 'Gemini Hydrogen (XHigh)'],
  [1530, 'Gemini Hydrogen (High)'],
  [1531, 'Gemini Hydrogen (XHigh)'],
  [1532, 'Gemini Neon (High)'],
  [1533, 'Gemini Neon (Medium)'],
  [1535, 'Gemini Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini Hydrogen (Orchestrator)']
]);

// Official standard USD pricing per 1M tokens (input / cacheRead / output)
const PRICING_TABLE = {
  'gemini-carbon': { before: '2026-12-01', promo: [2, 0.1, 10], std: [4, 0.2, 20] },
  'gemini-argon': { before: '2026-12-01', promo: [2, 0.1, 10], std: [4, 0.2, 20] },
  'gemini-neon': { std: [3, 0.15, 15] },
  'gemini-hydrogen': { std: [1.5, 0.075, 7.5] },
  'gemini-helium': { std: [1.5, 0.075, 7.5] },
  'claude-opus-5-5': { std: [4, 0.2, 20] },
  'claude-sonnet-5-5': { std: [2, 0.1, 10] },
  'claude-opus-4-6': { std: [5, 0.5, 25] },
  'claude-sonnet-4-6': { std: [3, 0.3, 15] }
};

export function canonicalModel(rawLabel = '', role = '') {
  const raw = String(rawLabel || '').trim();
  if (!raw) return { id: 'unknown', name: 'Unknown' };

  let key = raw;
  if (/orchestrator/i.test(raw)) {
    if (role === 'execution' && /^orchestrator\b/i.test(raw)) key = 'gemini-hydrogen';
    else if (/helium/i.test(raw)) key = 'gemini-helium';
    else if (/hydrogen/i.test(raw)) key = 'gemini-hydrogen';
    else if (/neon/i.test(raw)) key = 'gemini-neon';
    else if (/argon/i.test(raw)) key = 'gemini-argon';
    else if (/carbon/i.test(raw)) key = 'gemini-carbon';
    else key = role === 'execution' ? 'gemini-hydrogen' : 'gemini-carbon';
  } else {
    key = raw
      .toLowerCase()
      .replace(/\([^)]*\)/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/-(low|medium|high|xhigh|extra-high|max|minimal|thinking)$/i, '')
      .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2')
      .replace(/^gemini-4-(?=[a-z])/, 'gemini-');
  }

  const gMatch = key.match(/^gemini-(neon|carbon|argon|hydrogen|helium)$/);
  if (gMatch) {
    const cap = gMatch[1].charAt(0).toUpperCase() + gMatch[1].slice(1);
    return { id: key, name: `Gemini ${cap}` };
  }
  const cMatch = key.match(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/);
  if (cMatch) {
    const fam = cMatch[1].charAt(0).toUpperCase() + cMatch[1].slice(1);
    return { id: key, name: `Claude ${fam} ${cMatch[2]}.${cMatch[3]}` };
  }
  return { id: key, name: raw.replace(/\s*\([^)]*\)\s*/g, ' ').trim() || raw };
}

function estimateEventCost(ev, dateStr) {
  const { id } = canonicalModel(ev.model, ev.role);
  const entry = PRICING_TABLE[id];
  if (!entry) return 0;
  const rate = entry.before && dateStr && dateStr < entry.before ? entry.promo : entry.std;
  const cost = (
    (ev.inputTokens || 0) * rate[0] +
    (ev.cacheReadTokens || 0) * rate[1] +
    (ev.outputTokens || 0) * rate[2]
  ) / 1e6;
  return Number.isFinite(cost) ? cost : 0;
}

function decodeGeneration(bytes) {
  const gen = decodeFields(bytes);
  const chat = nestedFields(gen, 1);
  const plannerCfg = nestedFields(gen, 3);
  const planExec = nestedFields(plannerCfg, 60);
  const usage = nestedFields(chat, 4);

  const modelEnum = firstField(chat, 3, 0) || null;
  const execEnum = firstField(planExec, 1, 0) || null;

  const stepIndices = (gen.get(2) || []).flatMap(val => {
    if (typeof val === 'number') return [val];
    const out = [];
    let idx = 0, shift = 0;
    for (const b of val) {
      idx |= (b & 127) << shift;
      if (b & 128) shift += 7;
      else { out.push(idx); idx = 0; shift = 0; }
    }
    return out;
  });

  let requestId = '';
  for (const buf of chat.get(20) || []) {
    if (typeof buf === 'number') continue;
    try {
      const kv = decodeFields(buf);
      if (fieldString(kv, 1) === 'request_id') {
        requestId = fieldString(kv, 2);
        break;
      }
    } catch {}
  }

  return {
    executionId: fieldString(gen, 4),
    error: fieldString(gen, 5),
    stepIndices,
    modelName: fieldString(chat, 21) || fieldString(chat, 19) || KNOWN_MODEL_ENUMS.get(modelEnum) || '',
    modelEnum,
    role: execEnum ? (modelEnum === execEnum ? 'execution' : 'planner') : '',
    inputTokens: firstField(usage, 2, 0),
    cacheReadTokens: firstField(usage, 5, 0),
    outputTokens: firstField(usage, 3, 0),
    requestId,
    ttftMs: decodeTimestampMs(firstField(chat, 11)),
    streamingMs: decodeTimestampMs(firstField(chat, 12))
  };
}

function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    outputTokens >= 80 &&
    streamingMs != null && streamingMs > 0 && streamingMs < 1500 &&
    durationMs != null && durationMs >= streamingMs * 5 &&
    (outputTokens * 1000 / streamingMs) > 600
  );
}

function parseConversationDb(dbPath, conversationId) {
  let db;
  try {
    // Open read-only; if WAL exists, normal readOnly handles WAL automatically
    const walExists = existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0;
    const openTarget = walExists ? dbPath : `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
    db = new DatabaseSync(openTarget, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');

    const generations = [];
    const coveredSteps = new Set();
    const coveredReqIds = new Set();

    try {
      for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
        try {
          const g = { index: row.idx, ...decodeGeneration(row.data) };
          generations.push(g);
          for (const s of g.stepIndices) coveredSteps.add(s);
          if (g.requestId) coveredReqIds.add(g.requestId);
        } catch {}
      }
    } catch {}

    const stepTimes = new Map();
    const checkpointReqs = [];
    const activeTimestamps = [];
    let minStepMs = null;

    const cols = db.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
    const hasStepType = cols.includes('step_type');
    const stepSql = hasStepType
      ? 'SELECT idx, step_type, metadata FROM steps ORDER BY idx'
      : 'SELECT idx, metadata FROM steps ORDER BY idx';

    for (const row of db.prepare(stepSql).all()) {
      try {
        const f = decodeFields(row.metadata);
        const createdMs = decodeTimestampMs(firstField(f, 1));
        const viewableMs = decodeTimestampMs(firstField(f, 6));
        const finishedMs = decodeTimestampMs(firstField(f, 7));
        const completedMs = decodeTimestampMs(firstField(f, 8));
        const startedMs = decodeTimestampMs(firstField(f, 32));
        stepTimes.set(row.idx, { createdMs, viewableMs, finishedMs, completedMs, startedMs });

        for (const t of [createdMs, startedMs, finishedMs, completedMs]) {
          if (Number.isFinite(t) && t > 1e12) {
            if (minStepMs === null || t < minStepMs) minStepMs = t;
            activeTimestamps.push(t);
          }
        }

        if (hasStepType && row.step_type === 23 && !coveredSteps.has(row.idx)) {
          const u9 = f.has(9) ? nestedFields(f, 9) : null;
          const hasU9 = u9 && u9.size > 0 && (firstField(u9, 2, 0) > 0 || firstField(u9, 3, 0) > 0 || firstField(u9, 5, 0) > 0);
          const usage = hasU9 ? u9 : nestedFields(nestedFields(f, 28), 2);
          if (usage && usage.size > 0) {
            const inp = firstField(usage, 2, 0);
            const out = firstField(usage, 3, 0);
            const cache = firstField(usage, 5, 0);
            const mEnum = firstField(usage, 1, 0) || null;
            const reqId = fieldString(usage, 7) || fieldString(usage, 11) || fieldString(f, 35) || '';
            if ((inp > 0 || out > 0 || cache > 0) && (!reqId || !coveredReqIds.has(reqId))) {
              if (reqId) coveredReqIds.add(reqId);
              const ts = createdMs ?? startedMs ?? completedMs ?? finishedMs ?? null;
              checkpointReqs.push({
                id: reqId || `cp:${conversationId}:${row.idx}:${ts || 0}`,
                conversationId,
                timestampMs: ts,
                model: KNOWN_MODEL_ENUMS.get(mEnum) || '',
                role: 'checkpoint',
                inputTokens: inp,
                cacheReadTokens: cache,
                outputTokens: out,
                ttftMs: null,
                streamingMs: null,
                durationMs: null
              });
            }
          }
        }
      } catch {}
    }

    const events = [];
    for (const g of generations) {
      if (!g.modelName && !g.error && !g.outputTokens && !g.inputTokens && !g.cacheReadTokens) continue;
      const times = g.stepIndices.map(i => stepTimes.get(i)).filter(Boolean);
      const createdList = times.map(t => t.createdMs).filter(Number.isFinite);
      const timestampMs = createdList.length ? Math.min(...createdList) : null;

      const t0 = g.stepIndices.length === 1 ? times[0] : null;
      const posDiff = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : null);
      const start = t0?.createdMs ?? t0?.startedMs;
      const end = t0?.finishedMs ?? t0?.completedMs;
      const ttftMs = g.ttftMs ?? posDiff(start, t0?.viewableMs);
      const streamingMs = g.streamingMs ?? posDiff(t0?.viewableMs, end);
      const stepDur = posDiff(start, end);
      const durationMs = stepDur ?? (ttftMs != null && streamingMs != null ? ttftMs + streamingMs : null);

      events.push({
        id: g.requestId || `${conversationId}:${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`,
        conversationId,
        timestampMs,
        model: g.modelName,
        role: g.role,
        inputTokens: g.inputTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens,
        ttftMs: ttftMs != null && ttftMs > 0 && ttftMs < 600000 ? Math.round(ttftMs) : null,
        streamingMs: streamingMs != null && streamingMs > 0 && streamingMs < 3600000 ? Math.round(streamingMs) : null,
        durationMs: durationMs != null && durationMs > 0 && durationMs < 3600000 ? Math.round(durationMs) : null,
        error: Boolean(g.error)
      });
    }

    // Fill checkpoint model name from preceding generation if empty
    const fallbackModel = generations.find(g => g.modelName)?.modelName || '';
    for (const cp of checkpointReqs) {
      if (!cp.model) cp.model = fallbackModel;
      events.push(cp);
    }

    // Sum active working intervals within the conversation (ignore idle gaps > 15 min)
    let activeMs = 0;
    if (activeTimestamps.length >= 2) {
      activeTimestamps.sort((a, b) => a - b);
      const IDLE_GAP_MS = 15 * 60 * 1000;
      for (let i = 1; i < activeTimestamps.length; i++) {
        const gap = activeTimestamps[i] - activeTimestamps[i - 1];
        if (gap > 0 && gap <= IDLE_GAP_MS) activeMs += gap;
      }
    }

    return { events, spanMs: Math.round(activeMs), firstMs: minStepMs };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function getFileStamp(dbPath) {
  try {
    const s = statSync(dbPath);
    let walPart = '';
    try {
      const ws = statSync(`${dbPath}-wal`);
      if (ws.size > 0) walPart = `${ws.mtimeMs}:${ws.size}`;
    } catch {}
    return `${s.mtimeMs}:${s.size}|${walPart}`;
  } catch {
    return null;
  }
}

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function loadJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJsonSafe(filePath, data) {
  try {
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, JSON.stringify(data), 'utf8');
  } catch {}
}

function computeModelSpeedStats(rows) {
  const streamSamples = [];
  const wholeSamples = [];

  for (const r of rows) {
    if (r.role === 'checkpoint') continue;
    const out = r.outputTokens || 0;
    if (out <= 0) continue;
    const fullDur = r.durationMs || ((r.ttftMs || 0) + (r.streamingMs || 0)) || null;
    const buffered = isBufferedTailFlush(out, r.streamingMs, fullDur);
    if (!buffered && r.streamingMs >= 500 && out >= 20) {
      streamSamples.push({ out, dur: r.streamingMs, tps: (out * 1000) / r.streamingMs });
    } else if (fullDur && fullDur >= 500) {
      wholeSamples.push({ out, dur: fullDur, tps: (out * 1000) / fullDur });
    }
  }

  const sustained = streamSamples.filter(s => s.dur >= 2500 && s.out >= 80);
  const pool = sustained.length >= 3 ? sustained : (streamSamples.length ? streamSamples : wholeSamples);
  if (!pool.length) return { avgTps: null, peakTps: null };

  // Filter extreme outliers via IQR
  const sortedTps = pool.map(s => s.tps).sort((a, b) => a - b);
  let filtered = pool;
  if (sortedTps.length >= 5) {
    const q1 = sortedTps[Math.floor(sortedTps.length * 0.25)];
    const q3 = sortedTps[Math.floor(sortedTps.length * 0.75)];
    const upper = q3 + 1.5 * Math.max(q3 - q1, 20);
    filtered = pool.filter(s => s.tps <= upper);
    if (!filtered.length) filtered = pool;
  }

  const sumOut = filtered.reduce((acc, s) => acc + s.out, 0);
  const sumDur = filtered.reduce((acc, s) => acc + s.dur, 0);
  const avgTps = sumDur > 0 ? Number(((sumOut * 1000) / sumDur).toFixed(1)) : null;

  const tpsVals = filtered.map(s => s.tps).sort((a, b) => a - b);
  // Peak speed: 95th percentile of clean sustained samples (avoids 1-packet spikes)
  const p95Idx = Math.min(tpsVals.length - 1, Math.floor(tpsVals.length * 0.95));
  const peakTps = Number(tpsVals[p95Idx].toFixed(1));

  return { avgTps, peakTps };
}

function computeStreaks(activeDateSet, todayStr) {
  if (!activeDateSet.size) return { longest: 0, current: 0 };
  const sorted = [...activeDateSet].sort();

  const toDayNum = s => Math.floor(Date.parse(`${s}T00:00:00Z`) / 86400000);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    if (toDayNum(sorted[i]) - toDayNum(sorted[i - 1]) === 1) {
      run++;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  // Current streak: count backwards from today (or yesterday if today hasn't had activity yet)
  const todayNum = toDayNum(todayStr);
  const lastActiveNum = toDayNum(sorted[sorted.length - 1]);
  let current = 0;
  if (todayNum - lastActiveNum <= 1) {
    current = 1;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (toDayNum(sorted[i + 1]) - toDayNum(sorted[i]) === 1) current++;
      else break;
    }
  }
  return { longest, current };
}

export function scanUsageAnalytics({ dataDir, range = 'all', forceRefresh = false } = {}) {
  const nowCheck = Date.now();
  if (!forceRefresh) {
    const hot = memLastResult.get(range);
    if (hot && nowCheck - hot.atMs < RESULT_CACHE_TTL_MS) {
      return hot.payload;
    }
  }

  const home = homedir();
  const sourceDirs = [
    join(home, '.gemini', 'antigravity'),
    join(home, '.gemini', 'antigravity-cli')
  ].filter(d => existsSync(join(d, 'conversations')));

  const cachePath = dataDir ? join(dataDir, 'db-cache.json') : null;
  const archivePath = dataDir ? join(dataDir, 'archive.json') : null;
  const profilePath = dataDir ? join(dataDir, 'profile.json') : null;

  if (!memFileCache && cachePath) {
    const diskCache = loadJsonSafe(cachePath, { version: CACHE_VERSION, files: {} });
    memFileCache = diskCache.version === CACHE_VERSION && diskCache.files ? diskCache.files : {};
  }
  const cachedFiles = forceRefresh ? {} : (memFileCache || {});
  const nextCacheFiles = {};

  if (!memArchive && archivePath) {
    memArchive = loadJsonSafe(archivePath, { conversations: {} });
    if (!memArchive.conversations) memArchive.conversations = {};
  }
  const archive = memArchive || { conversations: {} };

  let cacheDirty = false;
  const liveConvIds = new Set();
  const uniqueEvents = new Map();
  let longestTaskMs = 0;
  let longestTaskDate = null;

  for (const appDir of sourceDirs) {
    const convDir = join(appDir, 'conversations');
    let names = [];
    try { names = readdirSync(convDir).filter(n => DB_FILE_RE.test(n)); } catch {}

    for (const fileName of names) {
      const dbPath = join(convDir, fileName);
      const convId = fileName.slice(0, -3);
      liveConvIds.add(convId);

      const stamp = getFileStamp(dbPath);
      if (!stamp) continue;

      let parsed = !forceRefresh && cachedFiles[dbPath]?.stamp === stamp
        ? cachedFiles[dbPath].data
        : null;

      if (!parsed) {
        parsed = parseConversationDb(dbPath, convId);
        if (parsed) {
          cacheDirty = true;
        } else if (cachedFiles[dbPath]?.data) {
          parsed = cachedFiles[dbPath].data;
        }
      }

      if (!parsed) continue;
      nextCacheFiles[dbPath] = { stamp, data: parsed };

      if (parsed.spanMs > longestTaskMs) {
        longestTaskMs = parsed.spanMs;
        longestTaskDate = parsed.firstMs ? localDateKey(parsed.firstMs) : null;
      }

      for (const ev of parsed.events) {
        if (ev.id && !uniqueEvents.has(ev.id)) {
          uniqueEvents.set(ev.id, ev);
        }
      }
    }
  }

  // Move any deleted cached conversations into persistent archive
  let archiveDirty = false;
  for (const [oldPath, entry] of Object.entries(cachedFiles)) {
    if (!nextCacheFiles[oldPath] && entry?.data?.events?.length) {
      const convId = entry.data.events[0]?.conversationId;
      if (convId && !liveConvIds.has(convId)) {
        archive.conversations[convId] = entry.data;
        archiveDirty = true;
      }
    }
  }

  // Include archived conversations that are no longer on disk
  for (const [convId, convData] of Object.entries(archive.conversations)) {
    if (liveConvIds.has(convId)) continue;
    if ((convData.spanMs || 0) > longestTaskMs) {
      longestTaskMs = convData.spanMs;
      longestTaskDate = convData.firstMs ? localDateKey(convData.firstMs) : null;
    }
    for (const ev of convData.events || []) {
      if (ev.id && !uniqueEvents.has(ev.id)) {
        uniqueEvents.set(ev.id, ev);
      }
    }
  }

  memFileCache = nextCacheFiles;
  memArchive = archive;

  if (cachePath && (cacheDirty || Object.keys(nextCacheFiles).length !== Object.keys(cachedFiles).length)) {
    saveJsonSafe(cachePath, { version: CACHE_VERSION, files: nextCacheFiles });
  }
  if (archivePath && archiveDirty) {
    saveJsonSafe(archivePath, archive);
  }

  const allEvents = [...uniqueEvents.values()].filter(e => Number.isFinite(e.timestampMs) && e.timestampMs > 0);
  const nowMs = Date.now();
  const todayStr = localDateKey(nowMs);

  // Overall all-time stats (for overview card + heatmap)
  const dailyMap = new Map();
  let lifetimeTokens = 0;
  let lifetimeRequests = 0;
  let lifetimeCost = 0;

  for (const ev of allEvents) {
    const day = localDateKey(ev.timestampMs);
    const tok = (ev.inputTokens || 0) + (ev.cacheReadTokens || 0) + (ev.outputTokens || 0);
    const cost = estimateEventCost(ev, day);
    lifetimeTokens += tok;
    lifetimeRequests += 1;
    lifetimeCost += cost;

    let d = dailyMap.get(day);
    if (!d) {
      d = { date: day, tokens: 0, requests: 0, cost: 0 };
      dailyMap.set(day, d);
    }
    d.tokens += tok;
    d.requests += 1;
    d.cost += cost;
  }

  let peakDayTokens = 0;
  let peakDayDate = null;
  for (const d of dailyMap.values()) {
    if (d.tokens > peakDayTokens) {
      peakDayTokens = d.tokens;
      peakDayDate = d.date;
    }
  }

  const streaks = computeStreaks(new Set(dailyMap.keys()), todayStr);

  // Filter events for model ranking table according to selected range
  let cutoffMs = 0;
  if (range === '7d') cutoffMs = nowMs - 7 * 86400000;
  else if (range === '30d') cutoffMs = nowMs - 30 * 86400000;

  const modelEvents = cutoffMs > 0
    ? allEvents.filter(e => e.timestampMs >= cutoffMs)
    : allEvents;

  const byModel = new Map();
  for (const ev of modelEvents) {
    const cm = canonicalModel(ev.model, ev.role);
    let m = byModel.get(cm.id);
    if (!m) {
      m = {
        id: cm.id,
        name: cm.name,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cost: 0,
        ttftSum: 0,
        ttftCount: 0,
        rows: []
      };
      byModel.set(cm.id, m);
    }
    const inp = ev.inputTokens || 0;
    const cache = ev.cacheReadTokens || 0;
    const out = ev.outputTokens || 0;
    const day = localDateKey(ev.timestampMs);
    m.requests += 1;
    m.inputTokens += inp;
    m.cacheReadTokens += cache;
    m.outputTokens += out;
    m.totalTokens += inp + cache + out;
    m.cost += estimateEventCost(ev, day);
    if (ev.ttftMs != null && ev.ttftMs > 0 && ev.ttftMs < 120000 && ev.role !== 'checkpoint') {
      m.ttftSum += ev.ttftMs;
      m.ttftCount += 1;
    }
    m.rows.push(ev);
  }

  const models = [...byModel.values()]
    .map(m => {
      const totalIn = m.inputTokens + m.cacheReadTokens;
      const cacheHitPct = totalIn > 0 ? Number(((m.cacheReadTokens / totalIn) * 100).toFixed(1)) : 0;
      const avgTtftSec = m.ttftCount > 0 ? Number((m.ttftSum / m.ttftCount / 1000).toFixed(1)) : null;
      const { avgTps, peakTps } = computeModelSpeedStats(m.rows);
      return {
        id: m.id,
        name: m.name,
        requests: m.requests,
        totalTokens: m.totalTokens,
        cacheHitPct,
        costUsd: Number(m.cost.toFixed(2)),
        avgTtftSec,
        avgTps,
        peakTps
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const daily = [...dailyMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(d => ({
      date: d.date,
      tokens: d.tokens,
      requests: d.requests,
      costUsd: Number(d.cost.toFixed(2))
    }));

  // Load saved profile or defaults matching user's screenshot
  const profile = resolveUserProfile(dataDir);

  const payload = {
    profile,
    range,
    today: todayStr,
    updatedAt: new Date(nowMs).toISOString(),
    conversationCount: liveConvIds.size,
    overview: {
      totalTokens: lifetimeTokens,
      totalRequests: lifetimeRequests,
      totalCostUsd: Number(lifetimeCost.toFixed(2)),
      peakDayTokens,
      peakDayDate,
      longestTaskMs,
      longestTaskDate,
      longestStreakDays: streaks.longest,
      currentStreakDays: streaks.current
    },
    models,
    daily
  };
  memLastResult.set(range, { atMs: Date.now(), payload });
  return payload;
}

const AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_AVATAR_URL_LEN = 180_000;

function sanitizeAvatarDataUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_URL_LEN) return '';
  return AVATAR_DATA_URL_RE.test(trimmed) ? trimmed : '';
}

function readGitUserConfig() {
  try {
    const gitConfigPath = join(homedir(), '.gitconfig');
    if (!existsSync(gitConfigPath)) return { name: '', email: '' };
    const text = readFileSync(gitConfigPath, 'utf8');
    let inUserSection = false;
    let name = '';
    let email = '';
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      if (line.startsWith('[')) {
        inUserSection = /^\[\s*user\s*\]$/i.test(line);
        continue;
      }
      if (!inUserSection) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key === 'name' && !name) name = val.trim();
      if (key === 'email' && !email) email = val.trim();
    }
    return { name, email };
  } catch {
    return { name: '', email: '' };
  }
}

export function detectDefaultProfile() {
  const gitUser = readGitUserConfig();
  let osUsername = '';
  try {
    osUsername = userInfo().username || '';
  } catch {}
  const displayName = (gitUser.name || osUsername || 'AGY User').slice(0, 40);
  const handle = (gitUser.email || '').slice(0, 60);
  return { displayName, handle, avatarDataUrl: '', customized: false };
}

export function resolveUserProfile(dataDir) {
  const defaults = detectDefaultProfile();
  const profilePath = dataDir ? join(dataDir, 'profile.json') : '';
  const saved = profilePath ? loadJsonSafe(profilePath, null) : null;
  if (!saved || typeof saved !== 'object') {
    return defaults;
  }
  const hasSavedName = typeof saved.displayName === 'string' && saved.displayName.trim().length > 0;
  const hasSavedHandle = typeof saved.handle === 'string';
  return {
    displayName: hasSavedName ? saved.displayName.trim().slice(0, 40) : defaults.displayName,
    handle: hasSavedHandle ? saved.handle.trim().slice(0, 60) : defaults.handle,
    avatarDataUrl: sanitizeAvatarDataUrl(saved.avatarDataUrl),
    customized: true
  };
}

export function saveUserProfile(dataDir, { displayName, handle, avatarDataUrl, reset = false } = {}) {
  memLastResult.clear();
  const defaults = detectDefaultProfile();
  const profilePath = dataDir ? join(dataDir, 'profile.json') : '';

  if (reset) {
    if (profilePath && existsSync(profilePath)) {
      try {
        unlinkSync(profilePath);
      } catch {}
    }
    return defaults;
  }

  const prev = profilePath ? loadJsonSafe(profilePath, null) : null;
  const nextName =
    displayName !== undefined
      ? String(displayName || '').trim().slice(0, 40) || defaults.displayName
      : (prev?.displayName || defaults.displayName);
  const nextHandle =
    handle !== undefined
      ? String(handle ?? '').trim().slice(0, 60)
      : (typeof prev?.handle === 'string' ? prev.handle : defaults.handle);
  const nextAvatar =
    avatarDataUrl !== undefined
      ? sanitizeAvatarDataUrl(avatarDataUrl)
      : sanitizeAvatarDataUrl(prev?.avatarDataUrl);

  const next = {
    displayName: nextName,
    handle: nextHandle,
    avatarDataUrl: nextAvatar,
    customized: true
  };
  if (profilePath) {
    saveJsonSafe(profilePath, next);
  }
  return next;
}
