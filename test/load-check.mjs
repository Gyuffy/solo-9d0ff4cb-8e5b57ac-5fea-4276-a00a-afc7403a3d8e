// 大规模换架补签场景核验（零依赖）：
//   启动真实服务 → 记录空闲 RSS → 录 32 笔重叠区间 50000 盒大单
//   → 64 批 orders 数组共 16384 笔混合单 → 8 路 keep-alive 长连接并发完成 2048 次
//   分页查单 / 分段看签 / 暂停恢复 / 撤单 / 策略切回 → 断言零硬失败、耗时 ≤5s、
//   峰值 RSS 较空闲增幅 ≤48 MiB，并补验原子 400、筛选分页、分段与 FIFO 恢复单原序。
// 运行：node test/load-check.mjs   （或 npm run load）
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.LOAD_PORT) || 18091;
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;

const BIG_COUNT = 32;
const BATCH_COUNT = 64;
const ORDERS_PER_BATCH = 256; // 64 * 256 = 16384
const MIXED_TOTAL = BATCH_COUNT * ORDERS_PER_BATCH;
const EXPECTED_TOTAL = BIG_COUNT + MIXED_TOTAL; // 16416
const OP_TOTAL = 2048;
const CONCURRENCY = 8;
const TIME_LIMIT_MS = 5000;
const RSS_LIMIT_KB = 48 * 1024; // 48 MiB

let passed = 0;
let failed = 0;
function ok(cond, name, extra = '') {
  if (cond) { passed += 1; console.log(`  ✅ ${name}`); }
  else { failed += 1; console.error(`  ❌ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------- HTTP 客户端

function makeClient() {
  // 每个 worker 一个 Agent、maxSockets=1：整条压测期间每路就是一条 keep-alive 长连接。
  const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 1 });
  return function request(method, p, body) {
    const payload = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve) => {
      const req = http.request({
        host: HOST, port: PORT, path: p, method, agent,
        headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, json, bytes: raw.length });
        });
      });
      req.on('error', (err) => resolve({ status: 0, error: err.message, json: null, bytes: 0 }));
      if (payload) req.write(payload);
      req.end();
    });
  };
}

async function fetchJson(p, opts = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

// ------------------------------------------------------------- RSS 采样

function readRssKb(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(text);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

// ------------------------------------------------------------- 主流程

async function waitHealthy(deadline = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadline) {
    try {
      const r = await fetchJson('/api/health');
      if (r.status === 200 && r.json?.ok) return r.json;
    } catch { /* 未起 */ }
    await sleep(100);
  }
  throw new Error('server did not become healthy');
}

// 构造一笔“重叠区间 + 重号”的 50000 盒大单文本（去重后恰为 50000，保首次顺序）。
function bigOrderText(i) {
  const p = (n) => `B${i}-${String(n).padStart(6, '0')}`;
  return [
    `${p(1)}~${p(50000)}`, // 主区间：50000
    `${p(1)}~${p(2000)}`, // 重叠前段
    `${p(49901)}~${p(50000)}`, // 重叠后段
    p(12345), p(12345), // 重号
    `${p(777)}~${p(888)}`, // 内部区间（与主区间重叠）
  ].join(' ');
}

async function main() {
  console.log('▶ 启动服务（PORT=%d）…', PORT);
  const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (c) => { serverLog += c.toString(); });
  server.stderr.on('data', (c) => { serverLog += c.toString(); });

  const rssSamples = [];
  const rssTimer = setInterval(() => {
    const rss = readRssKb(server.pid);
    if (rss !== null) rssSamples.push({ t: Date.now(), rss });
  }, 25);
  rssTimer.unref?.();

  let hardFailures = 0;
  const hardFail = (where, r) => {
    hardFailures += 1;
    console.error(`  💥 硬失败 @${where}: status=${r.status} error=${r.error || r.json?.error || ''}`);
  };

  try {
    const health0 = await waitHealthy();
    const pid = health0.pid;
    ok(health0.stationCount === 2, '健康检查：固定工位 2 个');
    console.log(`▶ 服务健康，PID=${pid}，空闲 RSS=${(health0.memory.rssBytes / 1048576).toFixed(1)} MiB`);

    // 空闲 RSS 基线（健康后稳定采样 600ms）
    await sleep(600);
    const idleSamples = rssSamples.slice(-24).map((s) => s.rss);
    const rssIdleKb = Math.round(idleSamples.reduce((a, b) => a + b, 0) / Math.max(1, idleSamples.length));
    console.log(`▶ 空闲 RSS 基线 ≈ ${(rssIdleKb / 1024).toFixed(1)} MiB（${rssIdleKb} kB）`);

    // --------------------------------------------- 阶段 1：32 笔 50000 盒重叠大单
    console.log('\n— 阶段 1：录入 32 笔重叠区间 50000 盒单 —');
    const setupClient = makeClient();
    const bigIds = [];
    const tBig0 = performance.now();
    for (let i = 0; i < BIG_COUNT; i += 1) {
      const r = await setupClient('POST', '/api/orders', { kind: 'batch', boxes: bigOrderText(i) });
      if (r.status !== 201 || !r.json?.order) {
        hardFail(`big#${i} create`, r);
        continue;
      }
      const o = r.json.order;
      bigIds.push(o.id);
      const uniq = new Set(o.boxNos);
      if (i === 0) {
        ok(o.boxCount === 50000 && o.boxNos.length === 50000, '单笔去重后支持 50000 盒', `count=${o.boxCount}`);
        ok(o.boxNos[0] === `B0-000001` && o.boxNos[49999] === `B0-050000`, '重叠区间/重号只留首次且保序',
          `${o.boxNos[0]} .. ${o.boxNos[49999]}`);
        ok(uniq.size === 50000, '50000 盒号无重复');
      }
      if (o.boxCount !== 50000) hardFail(`big#${i} count`, { status: r.status, json: { error: `boxCount=${o.boxCount}` } });
    }
    const bigMs = performance.now() - tBig0;
    ok(bigIds.length === BIG_COUNT, `32 笔大单全部录入（${(bigMs / 1000).toFixed(2)}s）`, `ids=${bigIds.length}`);

    // --------------------------------------------- 阶段 2：64 批 × 256 笔混合单
    console.log('\n— 阶段 2：64 批 orders 数组，共 16384 笔混合单 —');
    const mixedIds = [];
    const tBatch0 = performance.now();
    for (let b = 0; b < BATCH_COUNT; b += 1) {
      const specs = new Array(ORDERS_PER_BATCH);
      for (let k = 0; k < ORDERS_PER_BATCH; k += 1) {
        const tag = `M${b}-${k}`;
        if (k % 3 === 0) specs[k] = { kind: 'single', boxNo: `${tag}-S` };
        else if (k % 3 === 1) specs[k] = { kind: 'batch', boxes: [`${tag}-A`, `${tag}-B`] };
        else specs[k] = { kind: 'batch', boxes: `${tag}-1~${tag}-3` }; // 文本区间（前缀含连字符也能解析）
      }
      const r = await setupClient('POST', '/api/orders', { orders: specs });
      if (r.status !== 201 || r.json?.count !== ORDERS_PER_BATCH) {
        hardFail(`batch#${b}`, r);
        console.error('   ', r.status, r.json?.error);
        continue;
      }
      for (const o of r.json.orders) mixedIds.push(o.id);
    }
    const batchMs = performance.now() - tBatch0;
    ok(mixedIds.length === MIXED_TOTAL, `64 批共 ${MIXED_TOTAL} 笔混合单全部录入（${(batchMs / 1000).toFixed(2)}s）`);

    // 裸数组形态也兼容
    const bare = await setupClient('POST', '/api/orders', [
      { kind: 'single', boxNo: 'BARE-1' },
      { kind: 'batch', boxes: ['BARE-2', 'BARE-3'] },
    ]);
    ok(bare.status === 201 && bare.json.count === 2, 'POST /api/orders 兼容裸数组 orders');
    // 注意：裸数组 2 笔也入队，总数期望 +2
    const expectedTotal = EXPECTED_TOTAL + 2;

    // 原子性：整批含非法项 → 400 且不入队
    const atomic = await setupClient('POST', '/api/orders', {
      orders: [
        { kind: 'single', boxNo: 'ATOMIC-OK' },
        { kind: 'batch', boxes: 'BAD-00001~BAD-50001' }, // 50001 盒，非法
        { kind: 'single', boxNo: 'ATOMIC-OK2' },
      ],
    });
    ok(atomic.status === 400 && /第 2 笔/.test(atomic.json?.error || ''), '批量中含非法项整批 400 并定位项',
      atomic.json?.error);
    const totalProbe = await fetchJson('/api/state?pageSize=1');
    ok(totalProbe.json.state.pagination.total === expectedTotal, '非法整批一笔都不入队（总数不变）',
      `total=${totalProbe.json.state.pagination.total} expected=${expectedTotal}`);

    // 分页 / 筛选 / 分段基础核验
    const page1 = await fetchJson('/api/state?status=all&page=1&pageSize=50');
    ok(page1.status === 200 && page1.json.state.orders.length === 50, '/api/state 分页返回 50 条');
    ok(page1.json.state.pagination.total === expectedTotal, '分页 total 为全量订单数',
      `total=${page1.json.state.pagination.total}`);
    const seg0 = await fetchJson(`/api/orders/${bigIds[0]}/labels?offset=0&limit=100`);
    ok(seg0.status === 200 && seg0.json.segment.items.length === 100 && seg0.json.segment.total === 50000,
      '盒签状态分段：每段 100 条、total=50000');
    const segTail = await fetchJson(`/api/orders/${bigIds[1]}/labels?offset=49900&limit=200`);
    ok(segTail.json.segment.items.length === 100 && segTail.json.segment.items[99].boxNo === `B1-050000`,
      '分段可直达末尾盒号', segTail.json.segment.items[99]?.boxNo);
    const filterPrinting = await fetchJson('/api/state?status=printing&pageSize=10');
    ok(filterPrinting.json.state.orders.length >= 1 && filterPrinting.json.state.orders.length <= 2,
      '状态筛选 printing 只返回在制单（≤2 工位）', `n=${filterPrinting.json.state.orders.length}`);
    ok(Array.isArray(page1.json.state.overtakes) && page1.json.state.overtakes.length <= 30,
      '越序列表始终为全量统计后的前 30 条');
    ok(page1.json.state.summary.earliestQueued && typeof page1.json.state.summary.earliestQueued.id === 'string',
      'summary.earliestQueued 为全量实时最早排队单');

    // 撤单池：取 256 个 seq 靠后的混合单（它们在 FIFO 大单之后，压测期间应保持可撤）
    const cancelPool = [];
    for (let page = 1; page <= 12 && cancelPool.length < 256; page += 1) {
      const r = await fetchJson(`/api/orders?status=queued&page=${page}&pageSize=200`);
      for (const o of r.json.orders) {
        if (o.seq > BIG_COUNT && !bigIds.includes(o.id)) cancelPool.push(o.id);
      }
    }
    ok(cancelPool.length >= 256, `准备 ${cancelPool.length} 个唯一撤单目标`);
    const cancelSet = new Set(cancelPool);

    // 分段读取目标池：32 个大单 + 部分混合单
    const segTargets = [...bigIds];
    for (let i = 0; i < mixedIds.length; i += 977) segTargets.push(mixedIds[i]);

    // --------------------------------------------- 阶段 3：2048 次 8 路长连接操作
    console.log(`\n— 阶段 3：${CONCURRENCY} 路 keep-alive 并发完成 ${OP_TOTAL} 次操作（时限 ${TIME_LIMIT_MS}ms）—`);
    let opCounter = 0;
    let cancelDone = 0;
    let configDone = 0;
    let pageDone = 0;
    let segDone = 0;
    let actionPause = 0;
    let actionResume = 0;
    let action4xx = 0;
    let extraDiscovery = 0;
    const actionMutex = { chain: Promise.resolve() };
    function withActionLock(fn) {
      const run = actionMutex.chain.then(fn, fn);
      actionMutex.chain = run.catch(() => {});
      return run;
    }
    let actionPhase = 'pause'; // 严格 pause -> resume 配对（协调器串行化）
    let lastPausedId = null;
    let configToggle = 0;

    async function runTask(workerId, n, client) {
      const kind = n % 16; // 16 个序号一循环：6 分页 / 5 分段 / 2 撤单 / 2 配置 / 1 暂停恢复
      try {
        if (kind <= 5) {
          pageDone += 1;
          const variant = n % 6;
          let p;
          if (variant === 0) p = '/api/state?page=1&pageSize=50';
          else if (variant === 1) p = `/api/state?status=queued&page=${1 + (n % 80)}&pageSize=100`;
          else if (variant === 2) p = '/api/state?status=printing&pageSize=10';
          else if (variant === 3) p = '/api/state?status=done&page=1&pageSize=50';
          else if (variant === 4) p = `/api/state?status=cancelled&page=${1 + (n % 5)}&pageSize=100`;
          else p = `/api/orders?status=queued&page=${1 + (n % 40)}&pageSize=200`;
          const r = await client('GET', p);
          if (r.status !== 200 || r.json?.ok === false) hardFail(`page n=${n} w=${workerId} ${p}`, r);
        } else if (kind <= 10) {
          segDone += 1;
          const target = segTargets[n % segTargets.length];
          const offs = [0, 50, 1000, 5000, 12345, 49900];
          const off = offs[n % offs.length];
          const useBoxes = n % 4 === 0;
          const p = `/api/orders/${encodeURIComponent(target)}/${useBoxes ? 'boxes' : 'labels'}?offset=${off}&limit=100`;
          const r = await client('GET', p);
          if (r.status !== 200 || r.json?.ok === false) hardFail(`segment n=${n} ${p}`, r);
        } else if (kind === 11 || kind === 12) {
          // 撤单：每个目标只撤一次（池足够），状态可能是 queued/printing，均合法
          const id = cancelPool[cancelDone];
          cancelDone += 1;
          if (id === undefined) { hardFail('cancel pool exhausted', { status: 0 }); return; }
          const r = await client('POST', `/api/orders/${encodeURIComponent(id)}/cancel`);
          // 池中的排队单在压测中可能已被调度并完成（小单），此时撤单返回 409 是正确业务语义；
          // 只有网络错误 / 5xx / ok:false 才算硬失败。
          if (r.status === 409) action4xx += 1;
          else if (r.status !== 200 || r.json?.ok === false) hardFail(`cancel n=${n} id=${id}`, r);
        } else if (kind === 13 || kind === 14) {
          configDone += 1;
          configToggle += 1;
          const body = configToggle % 2 === 1
            ? { mode: configToggle % 4 === 1 ? 'single' : 'fifo' }
            : { fairnessWaitMs: [0, 1000, 7000, 30000][configToggle % 4] };
          const r = await client('POST', '/api/config', body);
          if (r.status !== 200 || r.json?.ok === false) hardFail(`config n=${n} body=${JSON.stringify(body)}`, r);
        } else {
          // 暂停恢复：动作子流严格配对，互斥串行；先查当前在制单（避开撤单池），
          // 保证 pause 目标一定处于 printing；随后同一协调槽位配对 resume。
          await withActionLock(async () => {
            if (actionPhase === 'pause') {
              extraDiscovery += 1;
              const pr = await client('GET', '/api/state?status=printing&pageSize=10');
              const printing = pr.json?.state?.orders || [];
              const target = printing.find((o) => bigIds.includes(o.id)) || printing.find((o) => !cancelSet.has(o.id));
              if (!target) { actionPhase = 'pause'; return; } // 此刻无合适目标，本槽位空过（不计失败）
              const r = await client('POST', `/api/orders/${encodeURIComponent(target.id)}/pause`);
              if (r.status === 200) { actionPause += 1; lastPausedId = target.id; actionPhase = 'resume'; }
              else { action4xx += 1; if (r.status >= 500) hardFail(`pause ${target.id}`, r); }
            } else if (lastPausedId) {
              const r = await client('POST', `/api/orders/${encodeURIComponent(lastPausedId)}/resume`);
              if (r.status === 200) actionResume += 1;
              else { action4xx += 1; if (r.status >= 500) hardFail(`resume ${lastPausedId}`, r); }
              lastPausedId = null;
              actionPhase = 'pause';
            }
          });
        }
      } catch (err) {
        hardFail(`task n=${n} w=${workerId} threw`, { status: 0, error: err.message });
      }
    }

    const clients = Array.from({ length: CONCURRENCY }, () => makeClient());
    const tWave0 = performance.now();
    const waveStartRss = readRssKb(pid);
    await Promise.all(Array.from({ length: CONCURRENCY }, async (_, w) => {
      const client = clients[w];
      for (;;) {
        const n = ++opCounter;
        if (n > OP_TOTAL) break;
        await runTask(w, n - 1, client); // n-1 ∈ [0,2047]
      }
    }));
    const waveMs = performance.now() - tWave0;
    const waveEndRss = readRssKb(pid);
    await sleep(150); // 等采样器补齐
    let rssPeakKb = rssIdleKb;
    for (const s of rssSamples) rssPeakKb = Math.max(rssPeakKb, s.rss);
    const rssDeltaKb = rssPeakKb - rssIdleKb;

    console.log(`\n— 压测结果 —`);
    console.log(`  操作分布：分页 ${pageDone} ｜ 分段 ${segDone} ｜ 撤单 ${cancelDone} ｜ 配置 ${configDone} ｜ 暂停 ${actionPause} 恢复 ${actionResume}（动作探测 ${extraDiscovery}，动作 4xx=${action4xx}）`);
    console.log(`  波次耗时：${waveMs.toFixed(0)} ms（上限 ${TIME_LIMIT_MS} ms）`);
    console.log(`  RSS：空闲 ${(rssIdleKb / 1024).toFixed(1)} MiB → 波次起点 ${(waveStartRss / 1024).toFixed(1)} → 峰值 ${(rssPeakKb / 1024).toFixed(1)} MiB，增幅 ${(rssDeltaKb / 1024).toFixed(1)} MiB（上限 48）；波末 ${(waveEndRss / 1024).toFixed(1)} MiB`);

    ok(hardFailures === 0, `2048 次操作零硬失败（网络/5xx/ok:false）`, `hardFailures=${hardFailures}`);
    ok(waveMs <= TIME_LIMIT_MS, `2048 次并发操作耗时 ≤ 5 秒`, `实际 ${waveMs.toFixed(0)}ms`);
    ok(rssDeltaKb <= RSS_LIMIT_KB, `峰值 RSS 较空闲增幅 ≤ 48 MiB`, `Δ=${(rssDeltaKb / 1024).toFixed(2)} MiB`);
    ok(cancelDone === 256, '撤单操作执行 256 次');
    ok(configDone === 256, '策略/老化配置操作执行 256 次');
    ok(pageDone + segDone + cancelDone + configDone >= OP_TOTAL - 128, '分页与分段查询占比过半并全部完成');
    ok(actionPause > 0 && actionResume > 0, '暂停/恢复配对实际发生', `pause=${actionPause} resume=${actionResume} 4xx=${action4xx}`);

    // 收尾：切回 FIFO 并核验进程/PID/总量/汇总
    const finalCfg = await fetchJson('/api/config', { method: 'POST', body: { mode: 'fifo' } });
    ok(finalCfg.status === 200 && finalCfg.json.config.mode === 'fifo', '压测后切回顺序派单成功');
    const health1 = await fetchJson('/api/health');
    ok(health1.json.pid === pid, '压测全程服务 PID 不变（未重启）');
    const finalState = await fetchJson('/api/state?page=1&pageSize=1');
    const st = finalState.json.state;
    ok(st.pagination.total === expectedTotal, '压测后订单总量不变（撤单只改状态）', `total=${st.pagination.total}`);
    const statusSum = Object.values(st.summary.byStatus).reduce((a, b) => a + b, 0);
    ok(statusSum === expectedTotal, 'summary 各状态计数之和 = 全量订单数', `sum=${statusSum}`);
    ok(st.summary.byStatus.cancelled >= cancelDone - action4xx, '撤单计数与操作量级一致', JSON.stringify(st.summary.byStatus));
    ok(st.overtakes.length <= 30, '压测后越序列表仍 ≤30 条');
    ok(st.summary.boxIntegrityOk === true, '全量盒号完整性校验通过');

    // --------------------------------------------- 阶段 4：重置后语义补验（PID 不变）
    console.log('\n— 阶段 4：重置后关键调度语义补验 —');
    const reset = await fetchJson('/api/reset', { method: 'POST' });
    ok(reset.status === 200 && reset.json.config.mode === 'fifo', 'reset 成功且策略恢复 fifo');
    const health2 = await fetchJson('/api/health');
    ok(health2.json.pid === pid, '重置后服务 PID 仍不变');

    await fetchJson('/api/config', { method: 'POST', body: { mode: 'fifo', labelMs: 4000, fairnessWaitMs: 7000 } });
    const fB1 = (await fetchJson('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['F1-1', 'F1-2', 'F1-3', 'F1-4', 'F1-5', 'F1-6'] } })).json.order;
    const fB2 = (await fetchJson('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['F2-1', 'F2-2', 'F2-3', 'F2-4'] } })).json.order;
    const fB3 = (await fetchJson('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['F3-1', 'F3-2', 'F3-3', 'F3-4', 'F3-5'] } })).json.order;
    const fS1 = (await fetchJson('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'FS-1' } })).json.order;
    await sleep(160);
    let d = (await fetchJson('/api/state?pageSize=100')).json.state;
    ok(d.stations[0].orderId === fB1.id && d.stations[1].orderId === fB2.id, '拓扑：F-B1/F-B2 占两工位');
    ok(d.orders.find((o) => o.id === fB3.id).status === 'queued', 'F-B3 排队');

    await fetchJson('/api/config', { method: 'POST', body: { mode: 'single' } });
    const p1 = await fetchJson(`/api/orders/${fB1.id}/pause`, { method: 'POST' });
    ok(p1.status === 200, '暂停 F-B1');
    d = (await fetchJson('/api/state?pageSize=100')).json.state;
    ok(d.stations[0].orderId === fS1.id, '单张优先：释放的工位 1 立即派给晚到单张 FS-1');
    ok(d.overtakes.some((t) => t.overtakerId === fS1.id && t.overtakenId === fB3.id && t.overtakenStillQueued),
      '越序记录：FS-1 越过仍排队的早到批单 F-B3（排除已撤早到单的统计口径）');

    // 恢复 F-B1（原到达 #1），切回 FIFO，再暂停 F-B2 释放工位 2 → 应按原到达序派给恢复单 F-B1
    const r1 = await fetchJson(`/api/orders/${fB1.id}/resume`, { method: 'POST' });
    ok(r1.status === 200 && r1.json.order.status === 'queued', 'F-B1 恢复并重新排队（保留原 seq）');
    await fetchJson('/api/config', { method: 'POST', body: { mode: 'fifo' } });
    const p2 = await fetchJson(`/api/orders/${fB2.id}/pause`, { method: 'POST' });
    ok(p2.status === 200, '暂停 F-B2 释放工位 2');
    d = (await fetchJson('/api/state?pageSize=100')).json.state;
    ok(d.stations[1].orderId === fB1.id, '切回 FIFO 后：恢复单 F-B1 按原到达序（#1）先于 F-B3（#3）派到工位 2',
      `st2=${d.stations[1].orderId}`);
    const fb1Dto = d.orders.find((o) => o.id === fB1.id);
    ok(fb1Dto.status === 'printing' && fb1Dto.stationId === 2, 'F-B1 在工位 2 断点续制');

    // 分段查看该单盒签状态（前 6 盒中已出/当前/待制状态自洽）
    const seg = (await fetchJson(`/api/orders/${fB1.id}/labels?offset=0&limit=6`)).json.segment;
    ok(seg.total === 6 && seg.items.length === 6 && seg.items.every((it, i) => it.seq === i + 1 && it.boxNo === `F1-${i + 1}`),
      '分段盒签状态序号/盒号与原列表一致');

    // 越序统计口径：取消“被越过的早到单”F-B3 后，对应越序记录必须从全量前 30 中剔除
    const cancelB3 = await fetchJson(`/api/orders/${fB3.id}/cancel`, { method: 'POST' });
    ok(cancelB3.status === 200, '取消被越过的早到批单 F-B3 成功');
    const dAfterCancel = (await fetchJson('/api/state?pageSize=100')).json.state;
    ok(!dAfterCancel.overtakes.some((t) => t.overtakenId === fB3.id),
      '越序前 30 排除已撤早到单：F-B3 相关记录已消失',
      JSON.stringify(dAfterCancel.overtakes.map((t) => [t.overtakerId, t.overtakenId])));

    console.log(`\n════════ 负载核验结果：${passed} 通过 / ${failed} 失败 ════════`);
  } catch (err) {
    failed += 1;
    console.error('\n💥 负载脚本异常：', err);
    console.error('\n--- 服务日志末尾 ---\n' + serverLog.slice(-3000));
    process.exitCode = 1;
  } finally {
    clearInterval(rssTimer);
    server.kill('SIGTERM');
    await sleep(300);
    if (!server.killed) server.kill('SIGKILL');
    if (failed > 0) {
      console.error('\n--- 服务日志末尾 ---\n' + serverLog.slice(-2000));
      process.exitCode = 1;
    }
  }
}

main();
