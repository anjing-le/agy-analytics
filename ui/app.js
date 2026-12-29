import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';

const UI_BUILD_VERSION = typeof __AGY_ANALYTICS_VERSION__ !== 'undefined' ? __AGY_ANALYTICS_VERSION__ : '1.0.0';
const app = new App({ name: 'AGY Analytics', version: UI_BUILD_VERSION }, {});

const OTA_STEPS = [
  { key: 'preparing', label: '准备更新任务与并发锁' },
  { key: 'downloading', label: '下载发布包 (.bundle.gz)' },
  { key: 'verifying', label: 'SHA-256 强校验与完整性验证' },
  { key: 'staging', label: '解压至隔离暂存区' },
  { key: 'installing', label: '备份旧版本并原子替换' },
  { key: 'reloading', label: '自动重载 MCP 服务' }
];

let state = {
  data: null,
  range: 'all',
  activityTab: 'daily', // 'daily' | 'weekly' | 'cumulative'
  loading: false,
  appVersion: UI_BUILD_VERSION,
  installedVersion: UI_BUILD_VERSION,
  updateCheck: null,
  updateStatus: null,
  checkingUpdate: false,
  popoverOpen: false,
  toastDismissedKey: null,
  pollingTimer: null,
  activeAttemptId: null
};

// Formatters
function fmtCnTokens(v) {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
  return Math.round(v).toLocaleString('en-US');
}

function fmtCnTokensExact(v) {
  if (!Number.isFinite(v) || v <= 0) return '0 个 Token';
  if (v >= 1e8) return `${(v / 1e8).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}亿 个 Token`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1).replace(/\.0$/, '')}万 个 Token`;
  return `${Math.round(v).toLocaleString('en-US')} 个 Token`;
}

function fmtCompactTokens(v) {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtCompactCount(v) {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(2).replace(/0$/, '').replace(/\.$/, '')}K`;
  return String(Math.round(v));
}

function fmtDurationCn(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0 分钟';
  const totalMin = Math.max(1, Math.round(ms / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours > 0) return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  return `${mins} 分钟`;
}

function fmtMonthDay(dateStr) {
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${Number(parts[1])}月${Number(parts[2])}日`;
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

// DOM refs
const elName = document.getElementById('profile-name');
const elHandle = document.getElementById('profile-handle');
const elAvatarBtn = document.getElementById('profile-avatar-btn');
const elAvatarImg = document.getElementById('profile-avatar-img');
const elEditProfileBtn = document.getElementById('edit-profile-btn');
const elProfileBackdrop = document.getElementById('profile-modal-backdrop');
const elPmClose = document.getElementById('pm-close');
const elPmCancel = document.getElementById('pm-cancel-btn');
const elPmSave = document.getElementById('pm-save-btn');
const elPmReset = document.getElementById('pm-reset-btn');
const elPmNameInput = document.getElementById('pm-name-input');
const elPmHandleInput = document.getElementById('pm-handle-input');
const elPmAvatarPreview = document.getElementById('pm-avatar-preview');
const elPmUploadBtn = document.getElementById('pm-upload-btn');
const elPmRemoveAvatarBtn = document.getElementById('pm-remove-avatar-btn');
const elPmAvatarInput = document.getElementById('pm-avatar-input');
const elPmError = document.getElementById('pm-error');
const elRefreshBtn = document.getElementById('refresh-btn');
const elUpdatePill = document.getElementById('update-pill');
const elUpdatePillText = document.getElementById('update-pill-text');
const elUpdatePopover = document.getElementById('update-popover');
const elUpBody = document.getElementById('up-body');
const elUpClose = document.getElementById('up-close');
const elUpdateToast = document.getElementById('update-toast');
const elModelBody = document.getElementById('model-table-body');
const elModelSummaryBadge = document.getElementById('model-summary-badge');
const elOverview = document.getElementById('overview-card');
const elActivityCanvas = document.getElementById('activity-canvas');
const elTooltip = document.getElementById('floating-tooltip');
const elStatusLine = document.getElementById('status-line');

let profileDraft = {
  displayName: '',
  handle: '',
  avatarDataUrl: ''
};

function renderProfile(profile) {
  const name = (profile?.displayName || 'AGY User').trim();
  const handle = (profile?.handle || '').trim();
  const avatar = profile?.avatarDataUrl || '';

  elName.textContent = name;
  if (handle) {
    elHandle.textContent = handle;
    elHandle.hidden = false;
  } else {
    elHandle.textContent = '';
    elHandle.hidden = true;
  }

  if (avatar) {
    elAvatarImg.src = avatar;
    elAvatarBtn.hidden = false;
  } else {
    elAvatarImg.removeAttribute('src');
    elAvatarBtn.hidden = true;
  }
}

function renderAvatarPreview(avatarDataUrl, displayName) {
  if (avatarDataUrl) {
    elPmAvatarPreview.innerHTML = `<img src="${escHtml(avatarDataUrl)}" alt="头像预览" />`;
    elPmRemoveAvatarBtn.hidden = false;
  } else {
    const initial = (displayName || 'A').trim().slice(0, 1).toUpperCase();
    elPmAvatarPreview.textContent = initial || 'A';
    elPmRemoveAvatarBtn.hidden = true;
  }
}

function openProfileModal() {
  const cur = state.data?.profile || { displayName: elName.textContent || '', handle: elHandle.textContent || '', avatarDataUrl: '' };
  profileDraft = {
    displayName: cur.displayName || '',
    handle: cur.handle || '',
    avatarDataUrl: cur.avatarDataUrl || ''
  };
  elPmNameInput.value = profileDraft.displayName;
  elPmHandleInput.value = profileDraft.handle;
  elPmError.style.display = 'none';
  elPmError.textContent = '';
  renderAvatarPreview(profileDraft.avatarDataUrl, profileDraft.displayName);
  elProfileBackdrop.classList.add('open');
  elProfileBackdrop.setAttribute('aria-hidden', 'false');
  elPmNameInput.focus();
}

function closeProfileModal() {
  elProfileBackdrop.classList.remove('open');
  elProfileBackdrop.setAttribute('aria-hidden', 'true');
}

function compressAvatarFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('不支持的图片格式'));
      img.onload = () => {
        const size = 160;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) / 2;
        const sy = (img.height - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        let dataUrl = canvas.toDataURL('image/webp', 0.85);
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        }
        resolve(dataUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function saveProfileChanges({ reset = false } = {}) {
  elPmSave.disabled = true;
  elPmReset.disabled = true;
  elPmError.style.display = 'none';
  try {
    const args = reset
      ? { reset: true }
      : {
          displayName: elPmNameInput.value.trim(),
          handle: elPmHandleInput.value.trim(),
          avatarDataUrl: profileDraft.avatarDataUrl
        };
    const res = await app.callServerTool({
      name: 'update_profile',
      arguments: args
    });
    const nextProfile = res?.structuredContent?.profile;
    if (nextProfile) {
      if (state.data) state.data.profile = nextProfile;
      renderProfile(nextProfile);
    }
    closeProfileModal();
  } catch (err) {
    elPmError.textContent = `保存失败：${err?.message || err}`;
    elPmError.style.display = 'block';
  } finally {
    elPmSave.disabled = false;
    elPmReset.disabled = false;
  }
}

function renderModels(models = []) {
  if (elModelSummaryBadge) {
    const totalReq = models.reduce((s, m) => s + (Number(m.requests) || 0), 0);
    const totalTok = models.reduce((s, m) => s + (Number(m.totalTokens) || 0), 0);
    if (totalReq > 0) {
      const avgTok = totalTok / totalReq;
      elModelSummaryBadge.textContent = `总计 ${fmtCompactCount(totalReq)} 次 · 均次 ${fmtCompactTokens(avgTok)} Token`;
      elModelSummaryBadge.hidden = false;
    } else {
      elModelSummaryBadge.hidden = true;
    }
  }

  if (!models.length) {
    elModelBody.innerHTML = `<tr><td colspan="8" class="empty-cell">当前时间范围暂无模型调用记录</td></tr>`;
    return;
  }

  elModelBody.innerHTML = models.map((m, idx) => {
    const cacheCls = m.cacheHitPct >= 90 ? 'cache-high' : '';
    const ttft = m.avgTtftSec != null ? `${m.avgTtftSec.toFixed(1)}s` : '-';
    const avgSpd = m.avgTps != null ? `${m.avgTps.toFixed(1)} tok/s` : '-';
    const peakSpd = m.peakTps != null ? `${m.peakTps.toFixed(1)} tok/s` : '-';
    return `
      <tr>
        <td class="col-model">
          <span class="rank-dot" data-rank="${Math.min(idx, 4)}"></span>
          <span class="model-name">${escHtml(m.name)}</span>
        </td>
        <td class="num">${fmtCompactCount(m.requests)}</td>
        <td class="num strong">${fmtCompactTokens(m.totalTokens)}</td>
        <td class="num ${cacheCls}">${m.cacheHitPct.toFixed(1)}%</td>
        <td class="num">$${m.costUsd.toFixed(2)}</td>
        <td class="num muted">${ttft}</td>
        <td class="num muted">${avgSpd}</td>
        <td class="num muted">${peakSpd}</td>
      </tr>
    `;
  }).join('');
}

function renderOverview(ov) {
  if (!ov) return;
  const peakHint = ov.peakDayDate ? ` title="峰值日期：${ov.peakDayDate}"` : '';
  const taskHint = ov.longestTaskDate ? ` title="任务日期：${ov.longestTaskDate}"` : '';

  elOverview.innerHTML = `
    <div class="ov-row ov-row-3">
      <div class="ov-cell">
        <div class="ov-value">${fmtCnTokens(ov.totalTokens)}</div>
        <div class="ov-label">累计 Token 数</div>
      </div>
      <div class="ov-cell"${peakHint}>
        <div class="ov-value">${fmtCnTokens(ov.peakDayTokens)}</div>
        <div class="ov-label">Token 用量峰值</div>
      </div>
      <div class="ov-cell"${taskHint}>
        <div class="ov-value">${fmtDurationCn(ov.longestTaskMs)}</div>
        <div class="ov-label">最长任务用时</div>
      </div>
    </div>
    <div class="ov-divider"></div>
    <div class="ov-row ov-row-2">
      <div class="ov-cell">
        <div class="ov-value">${ov.longestStreakDays} 天</div>
        <div class="ov-label">最长连续天数</div>
      </div>
      <div class="ov-cell">
        <div class="ov-value">${ov.currentStreakDays} 天</div>
        <div class="ov-label">当前连续天数</div>
      </div>
    </div>
  `;
}

function showTooltip(clientX, clientY, line1, line2) {
  elTooltip.innerHTML = `
    <div class="tip-date">${escHtml(line1)}</div>
    <div class="tip-val">${escHtml(line2)}</div>
  `;
  elTooltip.classList.add('visible');

  const rect = elTooltip.getBoundingClientRect();
  const vw = window.innerWidth;
  let left = clientX - rect.width / 2;
  let top = clientY - rect.height - 14;
  if (left < 10) left = 10;
  if (left + rect.width > vw - 10) left = vw - rect.width - 10;
  if (top < 10) top = clientY + 18;

  elTooltip.style.left = `${Math.round(left)}px`;
  elTooltip.style.top = `${Math.round(top)}px`;
}

function hideTooltip() {
  elTooltip.classList.remove('visible');
}

function buildYearGrid(dailyList, todayStr) {
  const byDate = new Map(dailyList.map(d => [d.date, d]));
  const year = Number((todayStr || '2026-12-29').slice(0, 4));
  const jan1 = new Date(year, 0, 1);
  const dec31 = new Date(year, 11, 31);
  const todayDate = new Date(`${todayStr}T00:00:00`);
  const endDate = todayDate > dec31 ? dec31 : todayDate;

  const start = new Date(jan1);
  start.setDate(jan1.getDate() - jan1.getDay());

  const weeks = [];
  let cur = new Date(start);
  while (cur <= endDate || weeks.length < 52) {
    const col = [];
    for (let dow = 0; dow < 7; dow++) {
      const y = cur.getFullYear();
      const m = String(cur.getMonth() + 1).padStart(2, '0');
      const day = String(cur.getDate()).padStart(2, '0');
      const key = `${y}-${m}-${day}`;
      const inYear = y === year && cur <= endDate;
      const rec = inYear ? byDate.get(key) : null;
      col.push({
        date: key,
        month: cur.getMonth() + 1,
        dayOfMonth: cur.getDate(),
        inYear,
        tokens: rec?.tokens || 0,
        requests: rec?.requests || 0
      });
      cur.setDate(cur.getDate() + 1);
    }
    weeks.push(col);
    if (cur > endDate && weeks.length >= 52) break;
    if (weeks.length >= 54) break;
  }

  const activeVals = dailyList.map(d => d.tokens).filter(v => v > 0).sort((a, b) => a - b);
  const q = p => activeVals.length ? activeVals[Math.min(activeVals.length - 1, Math.floor(activeVals.length * p))] : 0;
  const t1 = q(0.25);
  const t2 = q(0.55);
  const t3 = q(0.82);

  const levelOf = v => {
    if (!v || v <= 0) return 0;
    if (v <= t1) return 1;
    if (v <= t2) return 2;
    if (v <= t3) return 3;
    return 4;
  };

  const monthCols = [];
  const seenMonth = new Set();
  weeks.forEach((col, wIdx) => {
    for (const cell of col) {
      if (cell.inYear && cell.dayOfMonth <= 7 && !seenMonth.has(cell.month)) {
        seenMonth.add(cell.month);
        monthCols.push({ month: cell.month, col: wIdx });
      }
    }
  });

  return { weeks, levelOf, monthCols };
}

function renderDailyHeatmap(dailyList, todayStr) {
  const { weeks, levelOf, monthCols } = buildYearGrid(dailyList, todayStr);
  const cols = weeks.length;

  let html = `<div class="heatmap-scroll"><div class="heatmap-inner">`;
  html += `<div class="heatmap-grid" style="grid-template-columns: repeat(${cols}, minmax(10px, 1fr));">`;
  for (let w = 0; w < cols; w++) {
    html += `<div class="hm-col">`;
    for (let r = 0; r < 7; r++) {
      const cell = weeks[w][r];
      if (!cell.inYear) {
        html += `<div class="hm-dot is-blank"></div>`;
      } else {
        const lvl = levelOf(cell.tokens);
        html += `<div class="hm-dot lvl-${lvl}" data-date="${cell.date}" data-tokens="${cell.tokens}"></div>`;
      }
    }
    html += `</div>`;
  }
  html += `</div>`;

  html += `<div class="heatmap-months" style="grid-template-columns: repeat(${cols}, minmax(10px, 1fr));">`;
  const monthByCol = new Map(monthCols.map(m => [m.col, `${m.month}月`]));
  for (let w = 0; w < cols; w++) {
    html += `<span class="hm-month">${monthByCol.get(w) || ''}</span>`;
  }
  html += `</div></div></div>`;

  elActivityCanvas.innerHTML = html;

  elActivityCanvas.querySelectorAll('.hm-dot[data-date]').forEach(dot => {
    dot.addEventListener('mouseenter', e => {
      const d = dot.dataset.date;
      const tok = Number(dot.dataset.tokens || 0);
      showTooltip(e.clientX, e.clientY, fmtMonthDay(d), fmtCnTokensExact(tok));
    });
    dot.addEventListener('mousemove', e => {
      const d = dot.dataset.date;
      const tok = Number(dot.dataset.tokens || 0);
      showTooltip(e.clientX, e.clientY, fmtMonthDay(d), fmtCnTokensExact(tok));
    });
    dot.addEventListener('mouseleave', hideTooltip);
  });
}

function renderWeeklyChart(dailyList) {
  if (!dailyList.length) {
    elActivityCanvas.innerHTML = `<div class="empty-box">暂无数据</div>`;
    return;
  }

  const weeks = new Map();
  for (const d of dailyList) {
    const dt = new Date(`${d.date}T00:00:00`);
    const offset = (dt.getDay() + 6) % 7;
    const mon = new Date(dt);
    mon.setDate(dt.getDate() - offset);
    const key = `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}`;
    const sun = new Date(mon);
    sun.setDate(mon.getDate() + 6);
    const endKey = `${sun.getFullYear()}-${String(sun.getMonth() + 1).padStart(2, '0')}-${String(sun.getDate()).padStart(2, '0')}`;
    let w = weeks.get(key);
    if (!w) {
      w = { start: key, end: endKey, tokens: 0, requests: 0 };
      weeks.set(key, w);
    }
    w.tokens += d.tokens;
    w.requests += d.requests;
  }

  const list = [...weeks.values()].sort((a, b) => a.start.localeCompare(b.start));
  const maxVal = Math.max(...list.map(w => w.tokens), 1);

  const W = 720, H = 190;
  const pad = { top: 18, right: 14, bottom: 30, left: 54 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const slotW = plotW / list.length;
  const barW = Math.min(48, Math.max(12, slotW * 0.56));

  let barsSvg = '';
  for (let i = 0; i <= 3; i++) {
    const v = (maxVal / 3) * i;
    const y = pad.top + plotH - (v / maxVal) * plotH;
    barsSvg += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" class="chart-grid" />`;
    barsSvg += `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" class="chart-axis">${fmtCnTokens(v)}</text>`;
  }

  list.forEach((w, i) => {
    const h = Math.max(3, (w.tokens / maxVal) * plotH);
    const x = pad.left + i * slotW + (slotW - barW) / 2;
    const y = pad.top + plotH - h;
    const label = `${Number(w.start.slice(5, 7))}/${Number(w.start.slice(8, 10))}`;
    barsSvg += `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="6" class="chart-bar" data-idx="${i}" />`;
    barsSvg += `<text x="${x + barW / 2}" y="${H - 8}" text-anchor="middle" class="chart-axis">${label}</text>`;
  });

  elActivityCanvas.innerHTML = `<svg class="activity-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${barsSvg}</svg>`;

  elActivityCanvas.querySelectorAll('.chart-bar').forEach(bar => {
    const w = list[Number(bar.dataset.idx)];
    const rangeLabel = `${fmtMonthDay(w.start)} – ${fmtMonthDay(w.end)}`;
    bar.addEventListener('mouseenter', e => showTooltip(e.clientX, e.clientY, rangeLabel, fmtCnTokensExact(w.tokens)));
    bar.addEventListener('mousemove', e => showTooltip(e.clientX, e.clientY, rangeLabel, fmtCnTokensExact(w.tokens)));
    bar.addEventListener('mouseleave', hideTooltip);
  });
}

function renderCumulativeChart(dailyList) {
  if (!dailyList.length) {
    elActivityCanvas.innerHTML = `<div class="empty-box">暂无数据</div>`;
    return;
  }

  let running = 0;
  const pts = dailyList.map(d => {
    running += d.tokens;
    return { date: d.date, total: running, dayTokens: d.tokens };
  });

  const maxVal = Math.max(running, 1);
  const W = 720, H = 190;
  const pad = { top: 18, right: 18, bottom: 30, left: 54 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const xOf = i => pad.left + (pts.length <= 1 ? plotW / 2 : (i / (pts.length - 1)) * plotW);
  const yOf = v => pad.top + plotH - (v / maxVal) * plotH;

  let inner = '';
  for (let i = 0; i <= 3; i++) {
    const v = (maxVal / 3) * i;
    const y = yOf(v);
    inner += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" class="chart-grid" />`;
    inner += `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" class="chart-axis">${fmtCnTokens(v)}</text>`;
  }

  const coords = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.total).toFixed(1)}`);
  const lineD = `M ${coords.join(' L ')}`;
  const areaD = `${lineD} L ${xOf(pts.length - 1).toFixed(1)},${yOf(0).toFixed(1)} L ${xOf(0).toFixed(1)},${yOf(0).toFixed(1)} Z`;

  inner += `<path d="${areaD}" class="chart-area" />`;
  inner += `<path d="${lineD}" class="chart-line" />`;

  const xStep = Math.max(1, Math.ceil((pts.length - 1) / 5));
  for (let i = 0; i < pts.length; i += xStep) {
    const lbl = `${Number(pts[i].date.slice(5, 7))}/${Number(pts[i].date.slice(8, 10))}`;
    inner += `<text x="${xOf(i)}" y="${H - 8}" text-anchor="middle" class="chart-axis">${lbl}</text>`;
  }

  pts.forEach((p, i) => {
    inner += `<circle cx="${xOf(i)}" cy="${yOf(p.total)}" r="4" class="chart-dot" data-idx="${i}" />`;
  });

  elActivityCanvas.innerHTML = `<svg class="activity-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${inner}</svg>`;

  elActivityCanvas.querySelectorAll('.chart-dot').forEach(dot => {
    const p = pts[Number(dot.dataset.idx)];
    dot.addEventListener('mouseenter', e => showTooltip(e.clientX, e.clientY, fmtMonthDay(p.date), `累计 ${fmtCnTokensExact(p.total)}`));
    dot.addEventListener('mousemove', e => showTooltip(e.clientX, e.clientY, fmtMonthDay(p.date), `累计 ${fmtCnTokensExact(p.total)}`));
    dot.addEventListener('mouseleave', hideTooltip);
  });
}

function renderActivity() {
  hideTooltip();
  if (!state.data) return;
  if (state.activityTab === 'daily') renderDailyHeatmap(state.data.daily || [], state.data.today);
  else if (state.activityTab === 'weekly') renderWeeklyChart(state.data.daily || []);
  else renderCumulativeChart(state.data.daily || []);
}

function updateStatusLine() {
  if (!state.data) return;
  const updated = state.data.updatedAt ? new Date(state.data.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  const ver = state.installedVersion || state.appVersion || UI_BUILD_VERSION;
  elStatusLine.textContent = `AGY Analytics v${ver} · 本地会话库 ${state.data.conversationCount || 0} 个 · 更新于 ${updated}`;
}

function renderAll(data) {
  if (!data) return;
  state.data = data;
  state.range = data.range || state.range;
  if (data.appVersion) state.appVersion = data.appVersion;
  if (data.installedVersion) state.installedVersion = data.installedVersion;

  document.querySelectorAll('[data-range]').forEach(btn => {
    btn.dataset.active = String(btn.dataset.range === state.range);
  });

  renderProfile(data.profile);
  renderModels(data.models);
  renderOverview(data.overview);
  renderActivity();
  updateStatusLine();
  renderUpdateUI();
}

// --- OTA Update UI Logic ---
const ACTIVE_UPDATE_STATES = new Set(['preparing', 'downloading', 'verifying', 'staging', 'installing', 'reloading']);

function renderUpdateUI() {
  const ver = state.installedVersion || state.appVersion || UI_BUILD_VERSION;
  const st = state.updateStatus;
  const chk = state.updateCheck;
  const isUpdating = st && ACTIVE_UPDATE_STATES.has(st.status);

  if (isUpdating) {
    elUpdatePill.dataset.state = 'updating';
    const pct = Number.isFinite(st.progressPct) ? `${st.progressPct}%` : '';
    elUpdatePillText.textContent = `升级中 ${pct}`.trim();
  } else if (st?.status === 'completed') {
    elUpdatePill.dataset.state = 'completed';
    elUpdatePillText.textContent = `已升级 v${st.targetVersion || ver}`;
  } else if (st?.status === 'failed' || st?.status === 'rolled-back') {
    elUpdatePill.dataset.state = 'error';
    elUpdatePillText.textContent = st.status === 'rolled-back' ? `已回滚 v${ver}` : `更新失败`;
  } else if (state.checkingUpdate) {
    elUpdatePill.dataset.state = 'idle';
    elUpdatePillText.textContent = '检查更新…';
  } else if (chk?.updateAvailable && chk?.latestVersion) {
    elUpdatePill.dataset.state = 'available';
    elUpdatePillText.textContent = `新版本 v${chk.latestVersion}`;
  } else {
    elUpdatePill.dataset.state = 'idle';
    elUpdatePillText.textContent = `v${ver}`;
  }

  if (!state.popoverOpen) {
    renderUpdateToast();
    return;
  }
  elUpdateToast?.classList.remove('visible');

  let html = '';
  const targetVer = st?.targetVersion || chk?.latestVersion || ver;
  const hasNew = Boolean(chk?.updateAvailable && chk?.latestVersion);

  html += `<div class="up-version-row">`;
  html += `<span class="up-badge">当前 v${escHtml(ver)}</span>`;
  if (hasNew || isUpdating || st?.status === 'completed') {
    html += `<span>→</span><span class="up-badge is-new">v${escHtml(targetVer)}</span>`;
  }
  html += `</div>`;

  if (isUpdating || st?.status === 'completed' || st?.status === 'failed' || st?.status === 'rolled-back') {
    const pct = st.status === 'completed' ? 100 : Math.max(0, Math.min(100, Number(st.progressPct || 0)));
    const barCls = st.status === 'completed' ? 'is-ok' : (st.status === 'failed' || st.status === 'rolled-back') ? 'is-err' : '';
    const activeIdx = Math.max(0, Number(st.stepIndex || 0));

    html += `<div class="up-progress-wrap">`;
    html += `<div class="up-bar-track"><div class="up-bar-fill ${barCls}" style="width:${pct}%"></div></div>`;
    html += `<ul class="up-steps">`;
    OTA_STEPS.forEach((step, idx) => {
      const stepNum = idx + 1;
      let cls = '';
      let icon = '○';
      if (st.status === 'completed' || stepNum < activeIdx) {
        cls = 'is-done';
        icon = '✓';
      } else if (stepNum === activeIdx && isUpdating) {
        cls = 'is-active';
        icon = '●';
      } else if ((st.status === 'failed' || st.status === 'rolled-back') && stepNum === Math.max(1, activeIdx)) {
        cls = 'is-err';
        icon = '✕';
      }
      html += `<li class="up-step ${cls}"><span class="up-step-icon">${icon}</span><span>${escHtml(step.label)}</span></li>`;
    });
    html += `</ul></div>`;

    const msgCls = st.status === 'completed' ? 'is-ok' : (st.status === 'failed' || st.status === 'rolled-back') ? 'is-err' : '';
    html += `<div class="up-msg ${msgCls}">${escHtml(st.message || '')}</div>`;
    if (st.sha256) {
      html += `<div class="up-meta">SHA-256: ${escHtml(st.sha256.slice(0, 24))}…</div>`;
    }
  } else if (state.checkingUpdate) {
    html += `<div class="up-msg">正在连接更新源检查最新版本…</div>`;
  } else if (chk && !chk.ok) {
    html += `<div class="up-msg is-err">检查更新失败：${escHtml(chk.error || '网络异常')}</div>`;
  } else if (hasNew) {
    const notes = chk.releaseNotes || `发现新版本 v${chk.latestVersion}，支持 SHA-256 校验下载、原子替换与失败自动回滚。`;
    html += `<div class="up-notes">${escHtml(notes)}</div>`;
    if (chk.sha256) {
      const sizeKb = chk.sizeBytes ? ` · ${(chk.sizeBytes / 1024).toFixed(0)} KB` : '';
      html += `<div class="up-meta">SHA-256: ${escHtml(chk.sha256.slice(0, 16))}…${escHtml(sizeKb)}</div>`;
    }
  } else {
    const checkedTime = chk?.checkedAt
      ? new Date(chk.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })
      : '';
    html += `<div class="up-msg">当前已是最新版本 v${escHtml(ver)}${checkedTime ? `（检查于 ${checkedTime}）` : ''}。</div>`;
  }

  html += `<div class="up-actions">`;
  html += `<button id="up-btn-check" class="up-btn" ${isUpdating || state.checkingUpdate ? 'disabled' : ''}>检查更新</button>`;
  if (st?.status === 'completed') {
    html += `<button id="up-btn-refresh-after" class="up-btn up-btn-primary">刷新数据</button>`;
  } else if (hasNew) {
    html += `<button id="up-btn-install" class="up-btn up-btn-primary" ${isUpdating ? 'disabled' : ''}>一键更新到 v${escHtml(chk.latestVersion)}</button>`;
  }
  html += `</div>`;

  elUpBody.innerHTML = html;

  document.getElementById('up-btn-check')?.addEventListener('click', () => {
    state.updateStatus = null;
    checkUpdates({ force: true });
  });
  document.getElementById('up-btn-install')?.addEventListener('click', () => {
    triggerInstallUpdate({ fromToast: false });
  });
  document.getElementById('up-btn-refresh-after')?.addEventListener('click', () => {
    state.popoverOpen = false;
    elUpdatePopover.classList.remove('open');
    fetchAnalytics({ range: state.range, forceRefresh: true });
  });
}

function renderUpdateToast() {
  if (!elUpdateToast) return;
  const ver = state.installedVersion || state.appVersion || UI_BUILD_VERSION;
  const st = state.updateStatus;
  const chk = state.updateCheck;
  const isUpdating = Boolean(st && ACTIVE_UPDATE_STATES.has(st.status));
  const isDone = st?.status === 'completed';
  const isErr = st?.status === 'failed' || st?.status === 'rolled-back';
  const hasNew = Boolean(chk?.updateAvailable && chk?.latestVersion);

  const toastKey = isUpdating
    ? `updating:${st.attemptId || ''}`
    : isDone
      ? `done:${st.targetVersion || ver}`
      : isErr
        ? `err:${st.attemptId || st.at || ''}`
        : hasNew
          ? `avail:${chk.latestVersion}`
          : null;

  if (!toastKey || state.popoverOpen || (!isUpdating && state.toastDismissedKey === toastKey)) {
    elUpdateToast.classList.remove('visible');
    return;
  }

  let html = '';
  if (isUpdating) {
    const pct = Math.max(5, Math.min(100, Number(st.progressPct || 10)));
    const stepNum = Math.max(1, Math.min(6, Number(st.stepIndex || 1)));
    html = `
      <div class="ut-head">
        <span class="ut-title-row"><span class="ut-dot is-updating"></span><span>正在升级至 v${escHtml(st.targetVersion || '')}</span></span>
        <span class="up-badge">${stepNum}/6</span>
      </div>
      <div class="up-bar-track"><div class="up-bar-fill" style="width:${pct}%"></div></div>
      <div class="ut-sub" style="margin-bottom:0">${escHtml(st.message || '正在处理更新…')}</div>
    `;
  } else if (isDone) {
    html = `
      <div class="ut-head">
        <span class="ut-title-row"><span class="ut-dot is-ok"></span><span>已升级至 v${escHtml(st.targetVersion || ver)}</span></span>
        <button id="ut-btn-close" class="up-close" aria-label="关闭">×</button>
      </div>
      <div class="ut-sub">${escHtml(st.message || '新版本已安装完成，重新打开侧栏面板即可加载新界面。')}</div>
      <div class="ut-actions">
        <button id="ut-btn-later" class="up-btn">知道了</button>
        <button id="ut-btn-refresh" class="up-btn up-btn-primary">刷新数据</button>
      </div>
    `;
  } else if (isErr) {
    html = `
      <div class="ut-head">
        <span class="ut-title-row"><span class="ut-dot is-err"></span><span>${st.status === 'rolled-back' ? '更新失败，已安全回滚' : '更新失败'}</span></span>
        <button id="ut-btn-close" class="up-close" aria-label="关闭">×</button>
      </div>
      <div class="ut-sub" style="color:var(--err)">${escHtml(st.message || st.error || '升级过程中出现异常')}</div>
      <div class="ut-actions">
        <button id="ut-btn-later" class="up-btn">关闭</button>
        <button id="ut-btn-retry" class="up-btn up-btn-primary">重试</button>
      </div>
    `;
  } else if (hasNew) {
    const notes = chk.releaseNotes || `发现 AGY Analytics v${chk.latestVersion}，支持 SHA-256 校验与失败自动回滚。`;
    html = `
      <div class="ut-head">
        <span class="ut-title-row"><span class="ut-dot"></span><span>发现新版本 v${escHtml(chk.latestVersion)}</span></span>
        <button id="ut-btn-close" class="up-close" aria-label="关闭">×</button>
      </div>
      <div class="ut-sub">当前版本 v${escHtml(ver)}，是否立即无感升级？</div>
      <div class="ut-notes">${escHtml(notes)}</div>
      <div class="ut-actions">
        <button id="ut-btn-later" class="up-btn">暂不</button>
        <button id="ut-btn-install" class="up-btn up-btn-primary">立即更新</button>
      </div>
    `;
  }

  elUpdateToast.innerHTML = html;
  elUpdateToast.classList.add('visible');

  const dismiss = () => {
    state.toastDismissedKey = toastKey;
    elUpdateToast.classList.remove('visible');
  };
  document.getElementById('ut-btn-close')?.addEventListener('click', dismiss);
  document.getElementById('ut-btn-later')?.addEventListener('click', dismiss);
  document.getElementById('ut-btn-install')?.addEventListener('click', () => {
    triggerInstallUpdate({ fromToast: true });
  });
  document.getElementById('ut-btn-retry')?.addEventListener('click', () => {
    triggerInstallUpdate({ fromToast: true });
  });
  document.getElementById('ut-btn-refresh')?.addEventListener('click', () => {
    dismiss();
    fetchAnalytics({ range: state.range, forceRefresh: true });
  });
}

async function checkUpdates({ force = false } = {}) {
  if (state.checkingUpdate) return;
  state.checkingUpdate = true;
  renderUpdateUI();
  try {
    const res = await app.callServerTool({
      name: 'check_update',
      arguments: { force }
    });
    const payload = res?.structuredContent;
    if (payload) {
      state.updateCheck = payload;
      if (payload.installedVersion) state.installedVersion = payload.installedVersion;
      if (payload.currentVersion) state.appVersion = payload.currentVersion;
      if (payload.updateStatus && ACTIVE_UPDATE_STATES.has(payload.updateStatus.status)) {
        state.updateStatus = payload.updateStatus;
        startStatusPolling(payload.updateStatus.attemptId);
      }
      updateStatusLine();
    }
  } catch (err) {
    state.updateCheck = { ok: false, error: err?.message || String(err) };
  } finally {
    state.checkingUpdate = false;
    renderUpdateUI();
  }
}

async function triggerInstallUpdate({ fromToast = false } = {}) {
  if (!fromToast) {
    state.popoverOpen = true;
    elUpdatePopover.classList.add('open');
  } else {
    state.popoverOpen = false;
    elUpdatePopover.classList.remove('open');
    state.toastDismissedKey = null;
  }
  state.updateStatus = {
    status: 'preparing',
    stepIndex: 1,
    progressPct: 6,
    targetVersion: state.updateCheck?.latestVersion || '',
    message: '正在启动独立更新子进程…'
  };
  renderUpdateUI();

  try {
    const res = await app.callServerTool({
      name: 'install_update',
      arguments: {}
    });
    const payload = res?.structuredContent;
    if (!payload?.ok) {
      state.updateStatus = {
        status: 'failed',
        stepIndex: 1,
        progressPct: 0,
        message: `启动更新失败：${payload?.error || '未知错误'}`
      };
      renderUpdateUI();
      return;
    }
    if (payload.alreadyUpToDate) {
      state.updateStatus = null;
      state.updateCheck = { ...(state.updateCheck || {}), ok: true, updateAvailable: false };
      renderUpdateUI();
      return;
    }
    state.activeAttemptId = payload.attemptId;
    startStatusPolling(payload.attemptId);
  } catch (err) {
    state.updateStatus = {
      status: 'failed',
      stepIndex: 1,
      progressPct: 0,
      message: `启动更新异常：${err?.message || err}`
    };
    renderUpdateUI();
  }
}

function stopStatusPolling() {
  if (state.pollingTimer) {
    clearTimeout(state.pollingTimer);
    state.pollingTimer = null;
  }
}

function startStatusPolling(attemptId) {
  stopStatusPolling();
  let disconnectRetries = 0;

  const tick = async () => {
    try {
      const res = await app.callServerTool({
        name: 'get_update_status',
        arguments: attemptId ? { attemptId } : {}
      });
      disconnectRetries = 0;
      const st = res?.structuredContent;
      if (st) {
        state.updateStatus = st;
        if (st.installedVersion) state.installedVersion = st.installedVersion;
        if (st.runningVersion) state.appVersion = st.runningVersion;
        updateStatusLine();
        renderUpdateUI();

        if (st.status === 'completed') {
          stopStatusPolling();
          state.updateCheck = {
            ...(state.updateCheck || {}),
            ok: true,
            updateAvailable: false,
            installedVersion: st.targetVersion || state.installedVersion,
            latestVersion: st.targetVersion || state.installedVersion
          };
          renderUpdateUI();
          return;
        }
        if (st.status === 'failed' || st.status === 'rolled-back' || st.status === 'idle') {
          stopStatusPolling();
          return;
        }
      }
      state.pollingTimer = setTimeout(tick, 400);
    } catch {
      // During RefreshMcpServers the old server briefly drops while the new one boots
      disconnectRetries += 1;
      if (disconnectRetries <= 20) {
        state.updateStatus = {
          ...(state.updateStatus || {}),
          status: 'reloading',
          stepIndex: 6,
          progressPct: 95,
          message: 'MCP 服务正在无感重启，等待新版本就绪…'
        };
        renderUpdateUI();
        state.pollingTimer = setTimeout(tick, 700);
      } else {
        stopStatusPolling();
        state.updateStatus = {
          ...(state.updateStatus || {}),
          status: 'completed',
          stepIndex: 6,
          progressPct: 100,
          message: '新版本已安装并触发服务重载，请重新打开面板加载新界面。'
        };
        renderUpdateUI();
      }
    }
  };

  state.pollingTimer = setTimeout(tick, 300);
}

async function fetchAnalytics({ range = state.range, forceRefresh = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  elRefreshBtn.classList.add('is-spinning');
  try {
    const res = await app.callServerTool({
      name: 'get_analytics_data',
      arguments: { range, forceRefresh }
    });
    if (res?.structuredContent) {
      renderAll(res.structuredContent);
    }
  } catch (err) {
    elStatusLine.textContent = `刷新失败：${err?.message || err}`;
  } finally {
    state.loading = false;
    elRefreshBtn.classList.remove('is-spinning');
  }
}

// Event bindings
document.querySelectorAll('[data-range]').forEach(btn => {
  btn.addEventListener('click', () => {
    const nextRange = btn.dataset.range;
    if (nextRange === state.range) return;
    state.range = nextRange;
    document.querySelectorAll('[data-range]').forEach(b => b.dataset.active = String(b === btn));
    fetchAnalytics({ range: nextRange, forceRefresh: false });
  });
});

document.querySelectorAll('[data-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.activityTab = btn.dataset.tab;
    document.querySelectorAll('[data-tab]').forEach(b => b.dataset.active = String(b === btn));
    renderActivity();
  });
});

elRefreshBtn.addEventListener('click', () => {
  fetchAnalytics({ range: state.range, forceRefresh: true });
});

elEditProfileBtn?.addEventListener('click', openProfileModal);
elAvatarBtn?.addEventListener('click', openProfileModal);
elName?.addEventListener('click', openProfileModal);
elHandle?.addEventListener('click', openProfileModal);
elPmClose?.addEventListener('click', closeProfileModal);
elPmCancel?.addEventListener('click', closeProfileModal);
elProfileBackdrop?.addEventListener('click', (e) => {
  if (e.target === elProfileBackdrop) closeProfileModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && elProfileBackdrop?.classList.contains('open')) {
    closeProfileModal();
  }
});
elPmNameInput?.addEventListener('input', () => {
  if (!profileDraft.avatarDataUrl) {
    renderAvatarPreview('', elPmNameInput.value);
  }
});
elPmUploadBtn?.addEventListener('click', () => elPmAvatarInput?.click());
elPmRemoveAvatarBtn?.addEventListener('click', () => {
  profileDraft.avatarDataUrl = '';
  renderAvatarPreview('', elPmNameInput.value);
});
elPmAvatarInput?.addEventListener('change', async () => {
  const file = elPmAvatarInput.files?.[0];
  elPmAvatarInput.value = '';
  if (!file) return;
  try {
    elPmError.style.display = 'none';
    const dataUrl = await compressAvatarFile(file);
    profileDraft.avatarDataUrl = dataUrl;
    renderAvatarPreview(dataUrl, elPmNameInput.value);
  } catch (err) {
    elPmError.textContent = err?.message || '图片处理失败';
    elPmError.style.display = 'block';
  }
});
elPmSave?.addEventListener('click', () => saveProfileChanges({ reset: false }));
elPmReset?.addEventListener('click', () => saveProfileChanges({ reset: true }));

elUpdatePill.addEventListener('click', (e) => {
  e.stopPropagation();
  state.popoverOpen = !state.popoverOpen;
  elUpdatePopover.classList.toggle('open', state.popoverOpen);
  if (state.popoverOpen) {
    renderUpdateUI();
    if (!state.updateCheck && !state.checkingUpdate) {
      checkUpdates({ force: false });
    }
  }
});

elUpClose.addEventListener('click', () => {
  state.popoverOpen = false;
  elUpdatePopover.classList.remove('open');
  renderUpdateToast();
});

document.addEventListener('click', (e) => {
  if (!state.popoverOpen) return;
  if (!elUpdatePopover.contains(e.target) && !elUpdatePill.contains(e.target)) {
    state.popoverOpen = false;
    elUpdatePopover.classList.remove('open');
    renderUpdateToast();
  }
});

// Register MCP App handlers BEFORE connect()
app.ontoolinput = () => {
  if (!state.data) {
    elStatusLine.textContent = '正在扫描本机 Antigravity 会话数据…';
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    renderAll(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    renderUpdateUI();
    setTimeout(() => {
      if (!state.data) fetchAnalytics({ range: 'all', forceRefresh: false });
    }, 300);
    // Silent background update check shortly after load (uses 30m TTL cache)
    setTimeout(() => {
      checkUpdates({ force: false });
    }, 1200);
  } catch (err) {
    elStatusLine.textContent = `初始化失败：${err?.message || err}`;
  }
}

init();
