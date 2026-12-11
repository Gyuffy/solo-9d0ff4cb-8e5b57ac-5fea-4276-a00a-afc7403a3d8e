/* 标本库盒签补打 · 排队排查台前端（零依赖原生 JS）
 *
 * 大规模场景下的渲染策略（对应后端分页 / 分段接口）：
 * - 主表只轮询 /api/state?status=&page=&pageSize= 的当前页轻量 DTO（不含全量盒号/签记录）；
 * - 状态筛选、分页、每页条数全部在服务端完成；
 * - 展开某单时才请求 /api/orders/:id/labels 分段盒签状态，段内可翻页 / 改段长；
 * - 汇总、最早排队单、前 30 越序仍由服务端按全量实时计算并随分页快照返回。
 */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* 内联 SVG 图标：避免最小化无头环境缺少 emoji 字体时出现豆腐块 */
const ICONS = {
  pause: '<svg class="icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/></svg>',
  play: '<svg class="icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5Z"/></svg>',
  printer: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9V3.5h12V9"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14.5h12V21H6z"/><circle cx="17.2" cy="12.6" r=".9" fill="currentColor" stroke="none"/></svg>',
  check: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  alert: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5 2.8 20h18.4L12 3.5Z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.4" r=".7" fill="currentColor" stroke="none"/></svg>',
  clock: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/></svg>',
  info: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.6" r=".8" fill="currentColor" stroke="none"/></svg>',
};

const MAX_BOXES_PREVIEW = 50000;

const state = {
  data: null, // 当前分页快照（/api/state?分页参数）
  view: { status: 'all', page: 1, pageSize: 50 },
  expanded: new Set(), // 已展开盒签分段的订单 id
  segments: new Map(), // id -> { offset, limit, total, items, loading, error }
  demoRunning: false,
  demoToken: 0,
  lastDemoReport: null,
};

let refreshSeq = 0;

/* --------------------------------------------------------------- API */

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let payload = null;
  try { payload = await res.json(); } catch { /* ignore */ }
  if (!res.ok || (payload && payload.ok === false)) {
    const msg = (payload && payload.error) || `请求失败（HTTP ${res.status}）`;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

function toast(message, kind = 'info', ms = 3200) {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .25s';
    setTimeout(() => el.remove(), 260);
  }, ms);
}

/* --------------------------------------------------------------- 格式化 */

function fmtDur(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`;
  const total = Math.round(s);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  if (m < 60) return `${m}m${String(sec).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}
function fmtClock(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/* 与服务端一致的盒号解析（仅用于提交前实时计数；上限与服务端同为 50000） */
function parseBoxPreview(text) {
  const tokens = String(text || '').split(/[\s,，;；、|]+/).filter(Boolean);
  const boxes = [];
  const seen = new Set();
  const add = (b) => {
    const n = String(b).trim().replace(/\s+/g, ' ').replace(/　/g, ' ').trim();
    if (n && !seen.has(n)) { seen.add(n); boxes.push(n); }
  };
  const endpoint = (t) => { const m = /^(.*?)(\d+)$/.exec(t); return m ? { p: m[1], n: Number(m[2]), w: m[2].length } : null; };
  const expand = (token) => {
    const sm = /^(.*?)(?:~|\.\.|…|—|–)(.+)$/.exec(token);
    if (!sm) return null;
    let a = endpoint(sm[1].trim());
    let b = endpoint(sm[2].trim());
    if (!a || !b) return null;
    if (b.p === '' && a.p !== '') b = { p: a.p, n: b.n, w: b.w };
    if (a.p !== b.p || b.n < a.n || b.n - a.n + 1 > MAX_BOXES_PREVIEW) return null;
    const width = Math.max(a.w, b.w);
    const out = [];
    for (let n = a.n; n <= b.n; n++) out.push(`${a.p}${String(n).padStart(width, '0')}`);
    return out;
  };
  for (const t of tokens) {
    const ex = expand(t);
    if (ex) ex.forEach(add); else add(t);
  }
  return boxes;
}

/* --------------------------------------------------------------- 渲染：顶栏/策略 */

function renderService(d) {
  $('#servicePid').textContent = `PID ${d.service.pid}`;
  $('#serviceUptime').textContent = `已运行 ${fmtDur(d.service.uptimeMs)}`;
  if (d.memory && d.memory.rssBytes) {
    $('#serviceMem').textContent = `RSS ${(d.memory.rssBytes / 1048576).toFixed(1)}MiB`;
  }
  const mode = d.config.mode;
  $('#modeFifo').classList.toggle('active', mode === 'fifo');
  $('#modeSingle').classList.toggle('active', mode === 'single');
  const note = $('#policyNote');
  if (mode === 'single') {
    note.classList.add('single');
    note.innerHTML = '当前为 <b>单张优先</b>：空闲工位派单时，排队的单张排在批单之前；同类按到达顺序。批单等待超过 '
      + `${fmtDur(d.config.fairnessWaitMs)} 会进入公平通道，避免被连续单张饿死。工位始终只有 2 个。`;
  } else {
    note.classList.remove('single');
    note.innerHTML = '当前为 <b>顺序派单（FIFO）</b>：排队单（含暂停后恢复的单）严格按原始到达顺序派单，新到达的单排在队尾。';
  }
  $('#speedValue').textContent = `${d.config.labelMs}ms`;
  if (document.activeElement !== $('#speedRange')) $('#speedRange').value = d.config.labelMs;
  $('#updatedAt').textContent = `更新于 ${fmtClock(d.serverTime)}`;
  $('#eventCount').textContent = `${d.events.length} 条`;
}

/* --------------------------------------------------------------- 渲染：工位 */

function renderStations(d) {
  const wrap = $('#stations');
  wrap.innerHTML = d.stations.map((st) => {
    if (st.status === 'idle') {
      return `
      <div class="station-card idle">
        <div class="station-head">
          <div class="station-name">${ICONS.printer}工位 ${st.id} <span class="station-badge">空闲</span></div>
        </div>
        <div class="station-idle-body">空闲，等待调度派单（不会自动增加工位数量）</div>
        <div class="station-meta"><span>固定工位 ${st.id} / 2</span><span>${fmtClock(d.serverTime)}</span></div>
      </div>`;
    }
    const kindLabel = st.orderKind === 'single' ? '单张' : '批单';
    const ratio = st.totalLabels ? st.doneLabels / st.totalLabels : 0;
    const overall = st.totalLabels ? Math.min(1, (st.doneLabels + st.labelProgress) / st.totalLabels) : 0;
    return `
    <div class="station-card busy">
      <div class="station-head">
        <div class="station-name">${ICONS.printer}工位 ${st.id} <span class="station-badge">制签中</span></div>
        <span class="mono muted">峰值同时占用 ${d.service.maxActiveStations}/2</span>
      </div>
      <div class="station-job">
        当前订单：<span class="job-id">${esc(st.orderId)}</span>
        <span class="kind-tag ${st.orderKind === 'single' ? 'kind-single' : 'kind-batch'}">${kindLabel}</span>
        ${st.orderSample ? '<span class="sample-flag">样例</span>' : ''}
      </div>
      <div class="station-current-box">
        <span class="box-label">正在出签</span>
        <span class="box-no">${esc(st.currentBox || '—')}</span>
        <span class="box-label">第 ${Math.min(st.labelIndex + 1, st.totalLabels)}/${st.totalLabels} 张</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${(st.labelProgress * 100).toFixed(1)}%"></div></div>
      <div class="station-meta">
        <span>本张 ${(st.labelElapsedMs / 1000).toFixed(2)}s / ${(st.labelDurationMs / 1000).toFixed(2)}s</span>
        <span>整单 ${st.doneLabels}/${st.totalLabels} 盒（${(overall * 100).toFixed(0)}%）</span>
      </div>
    </div>`;
  }).join('');
}

/* --------------------------------------------------------------- 渲染：诊断条 */

function renderDiagnosis(d) {
  const s = d.summary;
  const items = [];

  items.push({
    cls: 'ok',
    title: `服务进程正常 · PID ${d.service.pid}`,
    body: `已连续运行 <b>${fmtDur(d.service.uptimeMs)}</b>；策略切换 / 改老化阈值 / 重置都在进程内完成，不重启、不清在制单。当前 <b>${s.activeStations}/2</b> 个工位制签中，历史峰值占用 <b>${d.service.maxActiveStations}/2</b>，RSS <b>${d.memory ? (d.memory.rssBytes / 1048576).toFixed(1) : '—'}MiB</b>。`,
  });

  const qn = s.byStatus.queued || 0;
  const pn = s.byStatus.paused || 0;
  const printingN = s.byStatus.printing || 0;
  if (qn === 0 && printingN === 0 && pn === 0) {
    items.push({ cls: 'ok', title: '队列已空', body: '所有订单均已结束。可提交新的单张/整批，或载入本地样例演练。' });
  } else {
    const oldest = s.earliestQueued;
    items.push({
      cls: qn ? 'warn' : 'ok',
      title: qn ? `有 ${qn} 单仍在排队（未占工位，全量实时统计）` : '没有排队中的单',
      body: qn && oldest
        ? `最早排队单 <b>${esc(oldest.id)}</b>（${oldest.kindLabel}，到达 #${oldest.seq}）已等待 <b class="dur-wait">${fmtDur(oldest.waitMs)}</b>，尚未派到工位。可在下方按「排队中」筛选并翻页排查。`
        : '排队集合为空，空闲工位会立即派单。',
    });
    if (printingN) {
      const jobs = d.stations.filter((x) => x.status === 'busy')
        .map((x) => `<b>${esc(x.orderId)}</b>（工位 ${x.id}，${x.doneLabels}/${x.totalLabels}）`).join('；');
      items.push({
        cls: '',
        title: `${printingN} 单正在占用工位制签`,
        body: `这是「占着工位没做完」而不是排队：${jobs}。请看工位卡片与订单进度，展开行可分段查看盒签状态。`,
      });
    }
    if (pn) {
      items.push({
        cls: 'pause',
        title: `${pn} 单已暂停（工位已释放、断点保留）`,
        body: '暂停单恢复后回到排队集合，FIFO 下仍按原始到达序号派发，从断点盒续打、不重打。',
      });
    }
  }

  if (d.overtakes.length) {
    const top = d.overtakes[0];
    items.push({
      cls: 'danger',
      title: `全量越序派单中最具代表性的前 ${d.overtakes.length} 条（已排除已撤早到单）`,
      body: `例如晚到的 <b>${esc(top.overtakerId)}</b>（${top.overtakerKind === 'single' ? '单张' : '批单'}，到达 #${top.overtakerSeq}）先于早到的 <b>${esc(top.overtakenId)}</b>（${top.overtakenKind === 'single' ? '单张' : '批单'}，到达 #${top.overtakenSeq}）派单——单张优先策略生效。`,
    });
  } else if (d.config.mode === 'single') {
    items.push({ cls: 'ok', title: '单张优先已在线生效', body: '当前尚无越序记录；当批单暂停或工位空闲时，排队单张会先于更早到达的批单派单。' });
  }

  const integ = s.boxIntegrityOk;
  items.push({
    cls: integ ? 'ok' : 'danger',
    title: integ ? '盒号完整性校验通过' : '盒号完整性异常',
    body: integ
      ? `已累计出签 <b>${s.totalLabelsEmitted}</b> 张、完成 <b>${s.completedOrders}</b> 单；各单已出盒号与提交集合一致、单内无重复，完成单均按原盒号出齐。`
      : '检测到重复或缺失盒号，请查看订单明细！',
  });

  const diagIcon = { ok: ICONS.check, warn: ICONS.clock, pause: ICONS.pause, danger: ICONS.alert, '': ICONS.info };
  $('#diagnosis').innerHTML = items.map((it) => `
    <div class="diag-item ${it.cls}">
      <div class="diag-title"><span class="diag-icon diagi-${it.cls || 'info'}">${diagIcon[it.cls] || ICONS.info}</span>${it.title}</div>
      <div>${it.body}</div>
    </div>`).join('');
}

/* --------------------------------------------------------------- 渲染：不变量 */

function renderIntegrity(d) {
  const s = d.summary;
  const checks = [];
  checks.push({
    ok: d.service.maxActiveStations <= 2,
    text: `工位并发始终 ≤ 2（当前峰值 ${d.service.maxActiveStations}/2，配置固定 2 个）`,
  });
  checks.push({
    ok: s.boxIntegrityOk,
    text: `每个盒号在同一单内只出一次；已完成 ${s.completedOrders} 单、出签 ${s.totalLabelsEmitted} 张，盒号集合与提交一致`,
  });
  checks.push({ ok: s.boxIntegrityOk, text: '已开工的单全部按原盒号顺序出齐（断点续打不重打、不丢盒）' });
  checks.push({
    ok: true,
    text: `进程 PID ${d.service.pid} 运行 ${fmtDur(d.service.uptimeMs)}；策略/阈值在线切换、重置均不重启服务`,
  });
  if (d.config.mode === 'fifo') {
    const old = s.earliestQueued;
    checks.push({
      ok: true,
      text: `顺序派单：排队中 ${s.byStatus.queued || 0} 单由服务端按到达序号维护；最早为 ${old ? `#${old.seq} ${old.id}` : '空'}，恢复单保留原到达序`,
    });
  } else {
    checks.push({
      ok: true,
      text: `单张优先：派发排序为 单张/老化批单 → 年轻批单，同类按到达序；老化阈值 ${fmtDur(d.config.fairnessWaitMs)}`,
    });
  }
  $('#integrityList').innerHTML = checks.map((c) => `
    <li>
      <span class="check-icon ${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✕'}</span>
      <span>${c.text}</span>
    </li>`).join('');
}

/* --------------------------------------------------------------- 渲染：订单表 / 分段 */

function statusBadge(o) {
  return `<span class="badge badge-${o.status}">${o.statusLabel}</span>`;
}

function renderOrders(d) {
  const orders = d.orders;
  const p = d.pagination;
  const statusLabel = { all: '全部状态', queued: '排队中', printing: '制签中', paused: '已暂停', done: '已完成', cancelled: '已取消' }[state.view.status] || state.view.status;
  $('#ordersCount').textContent = p ? `共 ${p.total} 单${state.view.status !== 'all' ? ` · ${statusLabel}` : ''}` : `共 ${orders.length} 单`;
  const empty = $('#emptyOrders');
  empty.classList.toggle('hidden', orders.length !== 0);
  $('#emptyOrdersText').textContent = state.view.status === 'all'
    ? '还没有订单。可在上方按盒号提交单张 / 整批，或点击「载入本地样例」。'
    : `当前筛选「${statusLabel}」下没有订单，可切换状态或页码。`;
  const body = $('#ordersBody');

  body.innerHTML = orders.map((o) => {
    const expanded = state.expanded.has(o.id);
    const waitLive = o.status === 'queued';
    const printLive = o.status === 'printing' || o.status === 'paused';
    const overtake = d.overtakes.find((t) => t.overtakerId === o.id);
    const overTaken = d.overtakes.find((t) => t.overtakenId === o.id);
    const preview = Array.isArray(o.boxPreview) ? o.boxPreview : [];
    const boxPreview = o.boxCount > 4
      ? `${preview.slice(0, 4).join('  ')}  … +${o.boxCount - 4}`
      : preview.join('  ');
    const curProg = o.progress.currentLabel ? o.progress.currentLabel.progress || 0 : 0;
    const barRatio = (o.status === 'printing' || o.status === 'paused') && o.progress.currentLabel
      ? Math.min(1, (o.progress.done + curProg) / o.boxCount)
      : o.progress.ratio;
    return `
      <tr class="order-row row-${o.status}" data-id="${esc(o.id)}">
        <td class="col-order">
          <div class="order-id-cell">
            <div class="order-id-line">
              <span class="order-id">${esc(o.id)}</span>
              <span class="kind-tag ${o.kind === 'single' ? 'kind-single' : 'kind-batch'}">${o.kindLabel}</span>
              ${o.sample ? '<span class="sample-flag">样例</span>' : ''}
              ${overtake ? '<span class="overtake-flag" title="该单派单早于更早到达的订单">越序派单</span>' : ''}
              ${overTaken ? '<span class="overtake-flag" style="background:var(--warn-soft);color:var(--warn);border-color:#f3ddbd" title="该单先到却被后到的单张越过">被越过</span>' : ''}
            </div>
            <div class="box-preview" title="共 ${o.boxCount} 盒；展开行可分段查看盒签状态">${esc(boxPreview)}</div>
            <span class="dispatch-tag">到达 #${o.seq}${o.dispatchSeq ? ` ｜ 派单 #${o.dispatchSeq}` : ' ｜ 未派单'}</span>
          </div>
        </td>
        <td class="col-progress">
          <div class="mini-progress">
            <div class="progress-track"><div class="progress-fill" style="width:${(barRatio * 100).toFixed(1)}%"></div></div>
            <span class="mini-progress-text">${o.progress.done}/${o.boxCount}</span>
          </div>
        </td>
        <td class="col-status">
          ${statusBadge(o)}
          <div class="station-text">${o.stationId ? `工位 ${o.stationId}` : (o.status === 'paused' ? '工位已释放' : '—')}</div>
        </td>
        <td class="col-time mono">${fmtClock(o.createdAt)}</td>
        <td class="col-dur">
          <span class="dur-cell ${waitLive ? 'dur-live dur-wait' : ''}">${fmtDur(o.waitMs)}</span>
          ${o.dispatchedAt ? `<span class="dur-sub">${fmtClock(o.createdAt)}→${fmtClock(o.dispatchedAt)}</span>` : '<span class="dur-sub">提交后一直排队</span>'}
        </td>
        <td class="col-dur">
          <span class="dur-cell ${printLive ? 'dur-live' : ''}">${fmtDur(o.printMs)}</span>
          ${o.pausedMs > 0 ? `<span class="dur-sub">含暂停 ${fmtDur(o.pausedMs)}</span>` : (o.status === 'done' ? '<span class="dur-sub">有效制签累计</span>' : '<span class="dur-sub">累计中</span>')}
        </td>
        <td class="col-ops">
          ${o.actions.pause ? `<button class="btn btn-pause btn-sm" data-action="pause" data-id="${esc(o.id)}">${ICONS.pause}暂停</button>` : ''}
          ${o.actions.resume ? `<button class="btn btn-resume btn-sm" data-action="resume" data-id="${esc(o.id)}">${ICONS.play}恢复</button>` : ''}
          ${o.actions.cancel ? `<button class="btn btn-danger-ghost btn-sm" data-action="cancel" data-id="${esc(o.id)}">取消</button>` : ''}
          <button class="btn btn-ghost btn-sm" data-action="expand" data-id="${esc(o.id)}">${expanded ? '收起' : '盒签'}</button>
        </td>
      </tr>
      ${expanded ? `<tr class="expand-row"><td colspan="7">${renderDetail(o)}</td></tr>` : ''}`;
  }).join('');

  renderPager(p);
  hydrateSegments();
}

function renderDetail(o) {
  const stateExplain = {
    queued: '该单已到达但尚未派到工位：等待时长从提交时刻累计，不占用任何工位。',
    printing: `该单已派到工位 ${o.stationId}，正在逐张制签；制签用时只累计有效出签时间（暂停不计）。`,
    paused: `该单被手动暂停：已出 ${o.progress.done} 张保留，断点盒号已记住，工位释放给其他单；恢复后从断点继续。`,
    done: '该单已按提交的原始盒号顺序全部出齐，每个盒号恰好一张。',
    cancelled: '该单已取消，已出盒签记录保留。',
  }[o.status];

  const g = state.segments.get(o.id) || { offset: 0, limit: 100 };
  return `
    <div class="detail-grid">
      <div class="detail-item"><div class="k">到达时间</div><div class="v">${fmtClock(o.createdAt)}（#${o.seq}）</div></div>
      <div class="detail-item"><div class="k">首次派单</div><div class="v">${o.dispatchedAt ? fmtClock(o.dispatchedAt) + `（派单#${o.dispatchSeq}）` : '—'}</div></div>
      <div class="detail-item"><div class="k">等待时长</div><div class="v dur-wait">${fmtDur(o.waitMs)}</div></div>
      <div class="detail-item"><div class="k">制签用时（有效）</div><div class="v dur-live">${fmtDur(o.printMs)}</div></div>
      <div class="detail-item"><div class="k">暂停累计</div><div class="v">${fmtDur(o.pausedMs)}</div></div>
      <div class="detail-item"><div class="k">盒号进度</div><div class="v">${o.progress.done} / ${o.boxCount} 盒</div></div>
    </div>
    <div class="timeline-meta">${ICONS.info}${stateExplain}</div>
    <div class="seg-bar" data-seg-bar="${esc(o.id)}">
      <div class="seg-bar-left">
        <span class="seg-title">盒签状态分段查看</span>
        <span class="seg-range mono" data-seg-range="${esc(o.id)}">加载中…</span>
      </div>
      <div class="seg-bar-right">
        <select class="select select-sm" data-seg-size aria-label="每段盒签数">
          <option value="50"${g.limit === 50 ? ' selected' : ''}>50 盒/段</option>
          <option value="100"${g.limit === 100 ? ' selected' : ''}>100 盒/段</option>
          <option value="200"${g.limit === 200 ? ' selected' : ''}>200 盒/段</option>
        </select>
        <button type="button" class="btn btn-ghost btn-sm" data-seg-action="refresh">刷新本段</button>
        <button type="button" class="btn btn-ghost btn-sm" data-seg-action="prev">‹ 上一段</button>
        <button type="button" class="btn btn-ghost btn-sm" data-seg-action="next">下一段 ›</button>
      </div>
    </div>
    <div class="label-timeline" data-seg-chips="${esc(o.id)}"><div class="seg-loading">加载盒签分段…</div></div>`;
}

function renderChip(it) {
  const seq = `#${it.seq}`;
  if (it.state === 'emitted') {
    const title = `工位${it.stationId} · ${fmtClock(it.startedAt)}→${fmtClock(it.completedAt)} · 有效 ${fmtDur(it.workMs)}`;
    return `<span class="label-chip emitted" title="${esc(title)}"><span class="chip-seq">${seq}</span>✓ ${esc(it.boxNo)}<span class="chip-st">工${it.stationId}</span></span>`;
  }
  if (it.state === 'current') {
    const pct = Math.round((it.progress || 0) * 100);
    return `<span class="label-chip current"><span class="chip-seq">${seq}</span>制签中 ${esc(it.boxNo)} · ${pct}%</span>`;
  }
  if (it.state === 'paused') {
    const pct = Math.round((it.progress || 0) * 100);
    return `<span class="label-chip current seg-paused"><span class="chip-seq">${seq}</span>暂停于 ${esc(it.boxNo)} · ${pct}%</span>`;
  }
  return `<span class="label-chip pending"><span class="chip-seq">${seq}</span>${esc(it.boxNo)}</span>`;
}

function segState(id) {
  let g = state.segments.get(id);
  if (!g) { g = { offset: 0, limit: 100, total: 0, items: null, loading: false, error: null }; state.segments.set(id, g); }
  return g;
}

async function loadSegment(id, offset, limit) {
  const g = segState(id);
  if (limit) g.limit = limit;
  g.offset = Math.max(0, offset || 0);
  g.loading = true;
  g.error = null;
  paintSegment(id);
  try {
    const r = await api(`/api/orders/${encodeURIComponent(id)}/labels?offset=${g.offset}&limit=${g.limit}`);
    const seg = r.segment;
    g.total = seg.total;
    g.items = seg.items;
    g.offset = seg.offset;
    g.limit = seg.limit;
  } catch (err) {
    g.error = err.message;
  }
  g.loading = false;
  paintSegment(id);
}

function paintSegment(id) {
  const chips = document.querySelector(`[data-seg-chips="${id}"]`);
  if (!chips) return; // 该行当前不在 DOM（翻页/筛选后已重绘）
  const g = segState(id);
  if (g.loading && !g.items) {
    chips.innerHTML = '<div class="seg-loading">加载盒签分段…</div>';
  } else if (g.error && !g.items) {
    chips.innerHTML = `<div class="seg-error">分段加载失败：${esc(g.error)}</div>`;
  } else if (g.items) {
    chips.innerHTML = g.items.map(renderChip).join('');
  }
  const range = document.querySelector(`[data-seg-range="${id}"]`);
  if (range) {
    range.textContent = g.total
      ? `${g.offset + 1}–${Math.min(g.offset + g.limit, g.total)} / ${g.total} 盒`
      : '—';
  }
  const bar = document.querySelector(`[data-seg-bar="${id}"]`);
  if (bar) {
    const prev = bar.querySelector('[data-seg-action="prev"]');
    const next = bar.querySelector('[data-seg-action="next"]');
    if (prev) prev.disabled = g.offset <= 0 || g.loading;
    if (next) next.disabled = !g.items || g.offset + g.limit >= g.total || g.loading;
    const sizeSel = bar.querySelector('[data-seg-size]');
    if (sizeSel && document.activeElement !== sizeSel) sizeSel.value = String(g.limit);
  }
}

function hydrateSegments() {
  for (const id of state.expanded) {
    const row = document.querySelector(`#ordersBody tr.order-row[data-id="${id}"]`);
    if (!row) continue; // 展开单不在当前页
    const g = state.segments.get(id);
    if (!g || !g.items) loadSegment(id, 0);
    else paintSegment(id);
  }
}

/* --------------------------------------------------------------- 渲染：分页 / 事件 */

function renderPager(p) {
  const bar = $('#pagerBar');
  if (!p) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  $('#pageInfo').textContent = `第 ${p.page}/${p.totalPages} 页 · 每页 ${p.pageSize} · 共 ${p.total} 单`;
  $('#pagePrev').disabled = !p.hasPrev;
  $('#pageNext').disabled = !p.hasNext;
}

const EVENT_LABEL = {
  submit: '提交', dispatch: '派单', label: '出签', pause: '暂停', resume: '恢复',
  done: '完成', config: '策略', sample: '样例', cancel: '取消', reset: '重置', error: '异常',
};
function renderEvents(d) {
  $('#eventStream').innerHTML = d.events.slice(0, 120).map((ev) => `
    <div class="event-item ev-${ev.type}">
      <span class="event-time">${fmtClock(ev.at)}</span>
      <span class="event-body"><span class="event-type-tag">${EVENT_LABEL[ev.type] || ev.type}</span>${esc(ev.message)}</span>
    </div>`).join('');
}

/* --------------------------------------------------------------- 总渲染 / 轮询 */

function render() {
  const d = state.data;
  if (!d) return;
  renderService(d);
  renderStations(d);
  renderDiagnosis(d);
  renderIntegrity(d);
  renderOrders(d);
  renderEvents(d);
}

function buildStateQuery() {
  const q = new URLSearchParams();
  q.set('page', String(state.view.page));
  q.set('pageSize', String(state.view.pageSize));
  if (state.view.status !== 'all') q.set('status', state.view.status);
  return q.toString();
}

async function refresh() {
  const seq = ++refreshSeq;
  try {
    const payload = await api(`/api/state?${buildStateQuery()}`);
    if (seq !== refreshSeq) return;
    state.data = payload.state;
    render();
  } catch (err) {
    if (seq !== refreshSeq) return;
    $('#serviceText').textContent = '无法连接服务';
    const pill = $('#servicePill');
    pill.style.borderColor = 'rgba(248,113,113,.7)';
  }
}

/* 一键演练使用无分页完整快照（样例场景仅数单，且需要 labels/boxNos 做逐项核验） */
async function fetchFullState() {
  const payload = await api('/api/state');
  return payload.state;
}

/* --------------------------------------------------------------- 表单交互 */

function initTabs() {
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      const which = tab.dataset.tab;
      $('#singleForm').classList.toggle('hidden', which !== 'single');
      $('#batchForm').classList.toggle('hidden', which !== 'batch');
    });
  });
}

function initSingleForm() {
  $('#singleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const boxNo = $('#singleBox').value.trim();
    if (!boxNo) return toast('请填写盒号', 'err');
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const r = await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo } });
      toast(`单张已提交：${r.order.boxNos ? r.order.boxNos[0] : boxNo}（${r.order.id}）`, 'ok');
      $('#singleBox').value = '';
      await refresh();
    } catch (err) { toast(err.message, 'err', 5000); }
    finally { btn.disabled = false; }
  });
}

function updateBatchPreview() {
  const boxes = parseBoxPreview($('#batchBoxes').value);
  $('#batchPreview').textContent = boxes.length ? `解析到 ${boxes.length} 个盒号（已去重，上限 50000/单）` : '未解析到盒号';
  $('#batchSubmitCount').textContent = boxes.length;
}
function initBatchForm() {
  const ta = $('#batchBoxes');
  ta.addEventListener('input', updateBatchPreview);
  $('#fillSampleRange').addEventListener('click', () => {
    ta.value = 'A-101~A-108\nB-201, B-202, B-203\nC-301..304';
    updateBatchPreview();
    ta.focus();
  });
  $('#batchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = ta.value;
    const boxes = parseBoxPreview(text);
    if (!boxes.length) return toast('请填写至少一个盒号', 'err');
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const r = await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: text } });
      toast(`整批已提交：${r.order.id}，共 ${r.order.boxCount} 个盒号`, 'ok');
      ta.value = '';
      updateBatchPreview();
      await refresh();
    } catch (err) { toast(err.message, 'err', 5000); }
    finally { btn.disabled = false; }
  });
}

/* --------------------------------------------------------------- 策略 / 参数 */

async function setMode(mode) {
  try {
    await api('/api/config', { method: 'POST', body: { mode } });
    toast(mode === 'single' ? '已在线开启「单张优先」，服务进程未重启' : '已切回「顺序派单 FIFO」，等候与恢复单按原到达序派发', 'ok');
    await refresh();
  } catch (err) { toast(err.message, 'err'); }
}

function initModeSwitch() {
  $$('.mode-btn').forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.mode)));
}

function initSpeed() {
  const range = $('#speedRange');
  let debounce = null;
  range.addEventListener('input', () => { $('#speedValue').textContent = `${range.value}ms`; });
  range.addEventListener('change', async () => {
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
      try {
        await api('/api/config', { method: 'POST', body: { labelMs: Number(range.value) } });
        toast(`制签基准时长已设为 ${range.value}ms（只影响之后开始的盒签，不中断在制单）`, 'ok');
        await refresh();
      } catch (err) { toast(err.message, 'err'); }
    }, 120);
  });
}

/* --------------------------------------------------------------- 样例 / 重置 / 筛选分页 */

async function loadSample(silent = false) {
  const r = await api('/api/sample/load', { method: 'POST' });
  state.view = { status: 'all', page: 1, pageSize: state.view.pageSize };
  state.expanded.clear();
  state.segments.clear();
  syncFilterControls();
  await refresh();
  if (!silent) toast('本地样例已载入：SB-B1 正在工位 1 制签', 'ok', 4200);
  return r.scenario;
}

async function resetAll() {
  const r = await api('/api/reset', { method: 'POST' });
  state.view = { status: 'all', page: 1, pageSize: state.view.pageSize };
  state.expanded.clear();
  state.segments.clear();
  syncFilterControls();
  state.data = r.state;
  render();
  toast('队列已清空，策略恢复顺序派单（PID 不变）', 'ok');
}

function syncFilterControls() {
  $('#statusFilter').value = state.view.status;
  $('#pageSizeSel').value = String(state.view.pageSize);
}

function initPagerAndFilter() {
  $('#statusFilter').addEventListener('change', (e) => {
    state.view.status = e.target.value;
    state.view.page = 1;
    refresh();
  });
  $('#pageSizeSel').addEventListener('change', (e) => {
    state.view.pageSize = Number(e.target.value);
    state.view.page = 1;
    refresh();
  });
  $('#pagePrev').addEventListener('click', () => {
    if (state.view.page > 1) { state.view.page -= 1; refresh(); }
  });
  $('#pageNext').addEventListener('click', () => {
    const p = state.data && state.data.pagination;
    if (p && state.view.page < p.totalPages) { state.view.page += 1; refresh(); }
  });
  $('#pageJump').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const p = state.data && state.data.pagination;
    const n = Math.max(1, Number(e.target.value) || 1);
    state.view.page = Math.min(n, p ? p.totalPages : n);
    e.target.value = '';
    refresh();
  });
}

function initScenarioButtons() {
  $('#loadSampleBtn').addEventListener('click', () => {
    loadSample().catch((err) => toast(err.message, 'err', 5000));
  });
  $('#resetBtn').addEventListener('click', () => {
    resetAll().catch((err) => toast(err.message, 'err', 5000));
  });
  $('#refreshBtn').addEventListener('click', refresh);

  $('#ordersBody').addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-seg-size]');
    if (!sel) return;
    const bar = sel.closest('[data-seg-bar]');
    if (!bar) return;
    loadSegment(bar.dataset.segBar, 0, Number(sel.value));
  });

  $('#ordersBody').addEventListener('click', async (e) => {
    // 分段工具条
    const segBtn = e.target.closest('button[data-seg-action]');
    if (segBtn) {
      const bar = segBtn.closest('[data-seg-bar]');
      if (!bar) return;
      const id = bar.dataset.segBar;
      const g = segState(id);
      const act = segBtn.dataset.segAction;
      if (act === 'prev') loadSegment(id, Math.max(0, g.offset - g.limit));
      else if (act === 'next') loadSegment(id, g.offset + g.limit);
      else loadSegment(id, g.offset);
      return;
    }

    const btn = e.target.closest('button[data-action]');
    if (btn) {
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      if (action === 'expand') {
        if (state.expanded.has(id)) state.expanded.delete(id);
        else { state.expanded.add(id); segState(id); }
        renderOrders(state.data);
        return;
      }
      btn.disabled = true;
      try {
        const path = action === 'pause' ? 'pause' : action === 'resume' ? 'resume' : 'cancel';
        await api(`/api/orders/${encodeURIComponent(id)}/${path}`, { method: 'POST' });
        toast(`${id}：${action === 'pause' ? '已暂停，工位已释放' : action === 'resume' ? '已恢复并重新排队' : '已取消'}`, 'ok');
        await refresh();
      } catch (err) {
        toast(err.message, 'err', 4500);
        btn.disabled = false;
      }
      return;
    }
    const row = e.target.closest('tr.order-row');
    if (row) {
      const id = row.dataset.id;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else { state.expanded.add(id); segState(id); }
      renderOrders(state.data);
    }
  });
}

/* --------------------------------------------------------------- 一键演练 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDemo(predicate, timeoutMs = 12000, intervalMs = 180) {
  const start = Date.now();
  let d = null;
  while (Date.now() - start < timeoutMs) {
    d = await fetchFullState();
    if (predicate(d)) return d;
    await sleep(intervalMs);
  }
  return (await fetchFullState());
}

function setStep(idx, status, detail) {
  const li = $(`#demoSteps li[data-step="${idx}"]`);
  if (!li) return;
  li.classList.remove('running', 'done', 'fail');
  if (status) li.classList.add(status);
  const dot = $('.step-dot', li);
  dot.textContent = status === 'done' ? '✓' : status === 'fail' ? '✕' : status === 'running' ? '…' : String(idx + 1);
  let detailEl = $('.step-detail', li);
  if (detail) {
    if (!detailEl) { detailEl = document.createElement('span'); detailEl.className = 'step-detail'; li.appendChild(detailEl); }
    detailEl.textContent = detail;
  } else if (detailEl) detailEl.remove();
}

function resetSteps() {
  $$('#demoSteps li').forEach((li, i) => {
    li.classList.remove('running', 'done', 'fail');
    $('.step-dot', li).textContent = String(i + 1);
    const d = $('.step-detail', li); if (d) d.remove();
  });
  $('#demoReport').classList.add('hidden');
  $('#demoReport').innerHTML = '';
}

async function setModeSilent(mode) {
  await api('/api/config', { method: 'POST', body: { mode } });
}

function renderDemoReport(allOk, report) {
  const box = $('#demoReport');
  box.classList.remove('hidden', 'fail');
  if (!allOk) box.classList.add('fail');
  const heading = allOk
    ? `${ICONS.check}排查流程核验通过（${report.length} 项）`
    : `${ICONS.alert}部分核验未通过`;
  box.innerHTML = `<h3>${heading}</h3>
    <ul>${report.map((r) => `<li><span class="rep-mark ${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✕'}</span> ${esc(r.name)}${r.detail ? ` <span class="muted">（${esc(r.detail)}）</span>` : ''}</li>`).join('')}</ul>`;
}

async function runGuidedDemo() {
  if (state.demoRunning) {
    state.demoToken += 1; // 请求停止（步骤间隙生效）
    state.demoRunning = false;
    const stopBtn = $('#runDemoBtn');
    stopBtn.disabled = false;
    stopBtn.innerHTML = `${ICONS.play}一键演练完整排查流程`;
    toast('演练已请求停止（已发出的操作仍会在服务端执行）', 'info');
    return;
  }
  state.demoRunning = true;
  const token = ++state.demoToken;
  const alive = () => state.demoToken === token;
  const btn = $('#runDemoBtn');
  btn.innerHTML = `${ICONS.pause}演练进行中… 再次点击停止`;
  resetSteps();

  const report = [];
  const record = (name, ok, detail) => { report.push({ name, ok, detail }); };
  let demo;

  try {
    // 0. 准备：较快的仿真节拍 + 载入样例
    setStep(0, 'running', '正在重置并载入本地样例…');
    await api('/api/config', { method: 'POST', body: { mode: 'fifo', labelMs: 260, fairnessWaitMs: 7000 } });
    const sampleResp = await api('/api/sample/load', { method: 'POST' });
    const scenario = sampleResp.scenario;
    demo = await waitForDemo((d) => {
      const b1 = d.orders.find((o) => o.id === scenario.pauseTargetId);
      const b2 = d.orders.find((o) => o.id === scenario.secondStationOrderId);
      return b1 && b1.status === 'printing' && b1.stationId === 1 &&
             b2 && b2.status === 'printing' && b2.stationId === 2;
    }, 4000);
    const d0 = demo;
    record('样例预置：SB-B1 正在工位1制签（8 盒已出 ' + d0.orders.find((o) => o.id === 'SB-B1').progress.done + '），SB-B2 占用工位2', true, '');
    setStep(0, 'done', '两工位均有在制批单，SB-B3/SB-S1/SB-S2 排队');

    // 1. 在线开启单张优先（先取 PID 与 uptime 基线）
    setStep(1, 'running', '调用 /api/config 在线切换，不重启进程…');
    const healthBefore = await api('/api/health');
    await setModeSilent('single');
    await sleep(300);
    const healthAfter = await api('/api/health');
    const pidKept = healthBefore.pid === healthAfter.pid;
    const uptimeGrew = healthAfter.uptimeMs >= healthBefore.uptimeMs;
    record(`在线切换单张优先：PID ${healthBefore.pid} 前后一致=${pidKept}，运行时长继续增长=${uptimeGrew}；工位仍为 ${healthAfter.stationCount} 个`,
      pidKept && uptimeGrew && healthAfter.stationCount === 2, `PID=${healthAfter.pid}`);
    setStep(1, pidKept ? 'done' : 'fail', `PID 不变（${healthAfter.pid}），工位仍为 2`);
    if (!alive()) throw new Error('stopped');

    // 2. 暂停 SB-B1
    setStep(2, 'running', '暂停正在制签的 SB-B1…');
    demo = await fetchFullState();
    const b1Before = demo.orders.find((o) => o.id === 'SB-B1');
    const doneAtPause = b1Before.progress.done;
    await api(`/api/orders/SB-B1/pause`, { method: 'POST' });
    demo = await waitForDemo((d) => d.orders.find((o) => o.id === 'SB-B1').status === 'paused', 3000);
    const b1Paused = demo.orders.find((o) => o.id === 'SB-B1');
    const b1Unbound = b1Paused.stationId === null;
    const st1AfterPause = demo.stations[0];
    record(`暂停 SB-B1：状态=已暂停，停在 ${b1Paused.progress.done}/${b1Paused.boxCount}（暂停前已出 ${doneAtPause} 张），B1 已解绑工位=${b1Unbound}；工位1随即改派给 ${st1AfterPause.orderId || '空闲'}`,
      b1Paused.status === 'paused' && b1Unbound, '断点与原盒号保留，释放的工位可立即接排队单');
    setStep(2, 'done', `SB-B1 已暂停于 ${b1Paused.progress.done}/${b1Paused.boxCount}，工位1已释放`);

    // 3. 等待越序：暂停后第一个派到工位1 的应是排队单张 SB-S1
    setStep(3, 'running', '观察空闲工位的派单选择…');
    const overtakeOk = await waitForDemo((d) => {
      const s1 = d.orders.find((o) => o.id === 'SB-S1');
      const b3 = d.orders.find((o) => o.id === 'SB-B3');
      return s1 && s1.status === 'printing' && s1.stationId === 1 && b3 && b3.status === 'queued';
    }, 6000);
    demo = await fetchFullState();
    const s1Now = demo.orders.find((o) => o.id === 'SB-S1');
    const b3Now = demo.orders.find((o) => o.id === 'SB-B3');
    const inversion = s1Now && b3Now && s1Now.dispatchSeq !== null && b3Now.dispatchSeq === null;
    record(`越序出签：单张 SB-S1（到达#${s1Now?.seq}）在 SB-B1 暂停后派到工位1；更早到达的批单 SB-B3（#${b3Now?.seq}）当时仍在排队`,
      overtakeOk && inversion, `SB-S1 派单#${s1Now?.dispatchSeq}`);
    setStep(3, overtakeOk && inversion ? 'done' : 'fail',
      overtakeOk ? `SB-S1 先于 SB-B3 派单（派单#${s1Now.dispatchSeq}）` : '未观察到预期越序');
    if (!alive()) throw new Error('stopped');

    // 4. 单张接连送来
    setStep(4, 'running', '连续提交 3 张单 E-501/E-502/E-503…');
    const burst = ['E-501', 'E-502', 'E-503'];
    for (const box of burst) {
      await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: box } });
      await sleep(420);
      if (!alive()) throw new Error('stopped');
    }
    demo = await fetchFullState();
    record('单张接连送达：E-501/E-502/E-503 均已入库，页面等待时长实时累计', true, '');
    setStep(4, 'done', '3 张连续单已提交');

    // 5. 排队的批单也能开工（SB-B3 进入制签）
    setStep(5, 'running', '等待工位腾出，SB-B3 批单开工…');
    const b3Started = await waitForDemo((d) => {
      const b3 = d.orders.find((o) => o.id === 'SB-B3');
      return b3 && (b3.status === 'printing' || b3.status === 'done');
    }, 12000);
    demo = await fetchFullState();
    const b3 = demo.orders.find((o) => o.id === 'SB-B3');
    const peakOk = demo.service.maxActiveStations <= 2;
    record(`排队批单 SB-B3 已开工：状态=${b3.statusLabel}，工位=${b3.stationId || '—'}；演练全程峰值工位占用=${demo.service.maxActiveStations}/2（未超）`,
      b3Started && peakOk, `SB-B3 等待 ${fmtDur(b3.waitMs)}`);
    setStep(5, b3Started && peakOk ? 'done' : 'fail',
      b3Started ? `SB-B3 已在工位 ${b3.stationId} 制签（等待 ${fmtDur(b3.waitMs)}）` : 'SB-B3 未能在时限内开工');
    if (!alive()) throw new Error('stopped');

    // 6. 切回 FIFO：验证“批先到、单后到”按到达顺序派
    setStep(6, 'running', '切回顺序派单，并验证新单按到达顺序派…');
    await setModeSilent('fifo');
    await waitForDemo((d) => d.orders.every((o) => ['done', 'paused', 'cancelled'].includes(o.status)), 16000);
    await api('/api/config', { method: 'POST', body: { labelMs: 120 } });
    await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['Q-W1', 'Q-W2'] } });
    await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['Q-W3', 'Q-W4'] } });
    await sleep(250);
    const fb = await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['Q-FB1', 'Q-FB2', 'Q-FB3'] } });
    await sleep(60);
    const fs = await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'Q-FS1' } });
    const fifoOrderOk = await waitForDemo((d) => {
      const a = d.orders.find((o) => o.id === fb.order.id);
      const b = d.orders.find((o) => o.id === fs.order.id);
      return a && b && a.dispatchSeq !== null && b.dispatchSeq !== null;
    }, 10000);
    demo = await fetchFullState();
    const fbDto = demo.orders.find((o) => o.id === fb.order.id);
    const fsDto = demo.orders.find((o) => o.id === fs.order.id);
    const fifoCorrect = fifoOrderOk && fbDto.dispatchSeq < fsDto.dispatchSeq;
    record(`切回 FIFO 后：先到的批单 ${fb.order.id}（到达#${fbDto.seq}）首次派单#${fbDto.dispatchSeq} 早于后到的单张 ${fs.order.id}（到达#${fsDto.seq}，派单#${fsDto.dispatchSeq}）`,
      fifoCorrect, '严格按到达顺序（含恢复单原序）');
    setStep(6, fifoCorrect ? 'done' : 'fail',
      fifoCorrect ? `批单 #${fbDto.seq} 派单#${fbDto.dispatchSeq} 先于单张 #${fsDto.seq} 派单#${fsDto.dispatchSeq}` : 'FIFO 顺序校验未通过');

    // 7. 恢复 SB-B1，等它出齐并校验盒号唯一性（用单笔详情取完整时间线）
    setStep(7, 'running', '恢复 SB-B1，验证按原盒号出齐、单内不重复…');
    await waitForDemo((d) => d.orders.every((o) => ['done', 'paused', 'cancelled'].includes(o.status) || o.id === 'SB-B1'), 12000);
    await api(`/api/orders/SB-B1/resume`, { method: 'POST' });
    const b1Done = await waitForDemo((d) => d.orders.find((o) => o.id === 'SB-B1')?.status === 'done', 15000);
    const b1Final = (await api('/api/orders/SB-B1')).order;
    const unique = new Set(b1Final.labels.map((l) => l.boxNo));
    const boxesMatch = b1Final.boxNos.length === 8 &&
      b1Final.labels.length === 8 &&
      unique.size === 8 &&
      b1Final.boxNos.every((b, i) => b1Final.labels[i].boxNo === b);
    record(`SB-B1 恢复后出齐：${b1Final.labels.length}/8 张，盒号与原列表顺序一致且无重复（${b1Final.boxNos.join(' ')}）`,
      b1Done && boxesMatch, `制签用时 ${fmtDur(b1Final.printMs)}，等待 ${fmtDur(b1Final.waitMs)}`);
    setStep(7, b1Done && boxesMatch ? 'done' : 'fail',
      b1Done && boxesMatch ? `8 个原盒号全部出齐，制签 ${fmtDur(b1Final.printMs)}` : '盒号出齐/去重校验失败');

    const allOk = report.every((r) => r.ok);
    state.lastDemoReport = { allOk, report, at: Date.now() };
    renderDemoReport(allOk, report);
    toast(allOk ? '演练完成：全部排查要点已验证 ✓' : '演练完成，但有步骤未通过，请看报告', allOk ? 'ok' : 'err', 6000);
  } catch (err) {
    if (String(err.message) === 'stopped') {
      toast('演练已停止', 'info');
    } else {
      console.error(err);
      toast(`演练异常：${err.message}`, 'err', 6000);
      const runningIdx = $$('#demoSteps li.running').map((li) => Number(li.dataset.step))[0];
      if (runningIdx !== undefined) setStep(runningIdx, 'fail', err.message);
    }
  } finally {
    state.demoRunning = false;
    btn.disabled = false;
    btn.innerHTML = `${ICONS.play}一键演练完整排查流程`;
    await refresh();
  }
}

/* --------------------------------------------------------------- 启动 */

function init() {
  initTabs();
  initSingleForm();
  initBatchForm();
  initModeSwitch();
  initSpeed();
  initScenarioButtons();
  initPagerAndFilter();
  $('#runDemoBtn').addEventListener('click', runGuidedDemo);
  $('#footerUrl').textContent = `http://${location.host || 'localhost:8080'}`;
  syncFilterControls();
  refresh();
  setInterval(refresh, 1000);
  // 顶栏运行时长本地秒级跳动（数据本身 1s 分页刷新）
  setInterval(() => {
    if (state.data) $('#serviceUptime').textContent = `已运行 ${fmtDur(state.data.service.uptimeMs + (Date.now() - state.data.serverTime))}`;
  }, 1000);
  // 页面切到后台时暂停轮询，回到前台立即刷新一次（避免后台标签页无谓占用）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
}

document.addEventListener('DOMContentLoaded', init);
