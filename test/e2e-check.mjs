// 零依赖端到端核验：启动真实服务进程，用 HTTP 驱动完整排查场景并断言不变量。
// 运行：node test/e2e-check.mjs   （或 npm run e2e）
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18080;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
function ok(cond, name, extra = '') {
  if (cond) { passed += 1; console.log(`  ✅ ${name}`); }
  else { failed += 1; console.error(`  ❌ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, opts = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function waitHealthy(deadline = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadline) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.json?.ok) return r.json;
    } catch { /* not up yet */ }
    await sleep(120);
  }
  throw new Error('server did not become healthy');
}

async function waitForState(pred, timeout = 12000, label = 'condition') {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    const r = await api('/api/state');
    last = r.json.state;
    if (pred(last)) return last;
    await sleep(120);
  }
  throw new Error(`timeout waiting for: ${label}; last=${JSON.stringify(last?.orders?.map((o) => [o.id, o.status, o.stationId]))}`);
}

function assertOrderIntegrity(d, id, expectedBoxes) {
  const o = d.orders.find((x) => x.id === id);
  if (!o) return [`订单 ${id} 不存在`];
  const errs = [];
  if (o.boxNos.length !== expectedBoxes.length) errs.push(`盒号数 ${o.boxNos.length}!=${expectedBoxes.length}`);
  const uniq = new Set(o.boxNos);
  if (uniq.size !== o.boxNos.length) errs.push('提交盒号有重复');
  if (o.status === 'done') {
    if (o.labels.length !== expectedBoxes.length) errs.push(`出签数 ${o.labels.length}!=${expectedBoxes.length}`);
    const emitted = o.labels.map((l) => l.boxNo);
    const emittedSet = new Set(emitted);
    if (emittedSet.size !== emitted.length) errs.push('出签盒号重复');
    expectedBoxes.forEach((b, i) => {
      if (emitted[i] !== b) errs.push(`第 ${i + 1} 张应为 ${b}，实际 ${emitted[i]}`);
    });
    if (!(o.printMs > 0)) errs.push('制签用时未记录');
  }
  if (o.waitMs === null || o.waitMs === undefined || o.waitMs < 0) errs.push('等待时长异常');
  return errs;
}

async function main() {
  console.log('▶ 启动服务（PORT=%d）…', PORT);
  const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (c) => { serverLog += c.toString(); });
  server.stderr.on('data', (c) => { serverLog += c.toString(); });

  try {
    const health0 = await waitHealthy();
    console.log('▶ 服务健康检查通过，PID =', health0.pid);
    ok(health0.stationCount === 2, '健康检查：固定工位数量为 2');
    ok(typeof health0.uptimeMs === 'number' && health0.uptimeMs >= 0, '健康检查：返回 uptimeMs');

    // 静态资源
    const idx = await fetch(`${BASE}/`);
    const idxText = await idx.text();
    ok(idx.status === 200 && idxText.includes('排队排查台'), 'GET / 返回排查页 HTML');
    const js = await fetch(`${BASE}/app.js`);
    ok(js.status === 200 && (await js.text()).includes('runGuidedDemo'), 'GET /app.js 可访问');
    const css = await fetch(`${BASE}/styles.css`);
    ok(css.status === 200, 'GET /styles.css 可访问');
    const apiMap = await api('/api');
    ok(apiMap.status === 200 && apiMap.json.endpoints['POST /api/orders'], 'GET /api 返回接口清单');
    const nf = await api('/api/does-not-exist');
    ok(nf.status === 404 && nf.json.ok === false, '未知 API 返回 404 JSON');

    // 盒号解析 / 校验
    console.log('\n— 盒号解析与入参校验 —');
    await api('/api/reset', { method: 'POST' });
    const dup = await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: 'X-1~X-3, X-2, X-4' } });
    ok(dup.status === 201, '区间+列表混合提交成功');
    ok(JSON.stringify(dup.json.order.boxNos) === JSON.stringify(['X-1', 'X-2', 'X-3', 'X-4']),
      '区间展开且同单去重、保序', JSON.stringify(dup.json.order.boxNos));
    const singleBad = await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNos: ['A', 'B'] } });
    ok(singleBad.status === 400, '单张订单包含多个盒号被拒绝(400)');
    const empty = await api('/api/orders', { method: 'POST', body: { boxes: '   ' } });
    ok(empty.status === 400, '空盒号提交被拒绝(400)');
    const badMode = await api('/api/config', { method: 'POST', body: { mode: 'banana' } });
    ok(badMode.status === 400, '非法策略被拒绝(400)');
    const badSpeed = await api('/api/config', { method: 'POST', body: { labelMs: 5 } });
    ok(badSpeed.status === 400, '越界制签时长被拒绝(400)');

    // 场景 A：慢节拍下的确定性越序
    console.log('\n— 场景 A：单张优先下暂停批单，单张越过先到批单 —');
    await api('/api/reset', { method: 'POST' });
    await api('/api/config', { method: 'POST', body: { mode: 'fifo', labelMs: 4000 } });
    const aB1 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['A1-01', 'A1-02', 'A1-03', 'A1-04', 'A1-05', 'A1-06'] } })).json.order;
    const aB2 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['A2-01', 'A2-02', 'A2-03', 'A2-04'] } })).json.order;
    const aB3 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['A3-01', 'A3-02', 'A3-03', 'A3-04', 'A3-05'] } })).json.order;
    const aS1 = (await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'AS-01' } })).json.order;
    const aS2 = (await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'AS-02' } })).json.order;
    await sleep(150);
    let d = (await api('/api/state')).json.state;
    let oB1 = d.orders.find((o) => o.id === aB1.id);
    let oB2 = d.orders.find((o) => o.id === aB2.id);
    ok(oB1.status === 'printing' && oB1.stationId === 1, '拓扑：批单 B1 占工位1');
    ok(oB2.status === 'printing' && oB2.stationId === 2, '拓扑：批单 B2 占工位2');
    ok(d.orders.find((o) => o.id === aB3.id).status === 'queued', '拓扑：更早批单 B3 排队');
    ok(d.orders.find((o) => o.id === aS1.id).status === 'queued', '拓扑：单张 S1 排队');
    ok(d.service.maxActiveStations === 2, '工位峰值占用=2（没有第 3 个工位）');

    const hBefore = (await api('/api/health')).json;
    const cfgSingle = await api('/api/config', { method: 'POST', body: { mode: 'single' } });
    ok(cfgSingle.status === 200 && cfgSingle.json.config.mode === 'single', '在线切换单张优先成功');
    const hAfter = (await api('/api/health')).json;
    ok(hBefore.pid === hAfter.pid, '切换策略前后 PID 不变（进程未重启）');
    ok(hAfter.uptimeMs >= hBefore.uptimeMs, '切换后 uptime 继续增长');
    ok(hAfter.stationCount === 2, '单张优先下工位仍为 2');

    const pauseRes = await api(`/api/orders/${aB1.id}/pause`, { method: 'POST' });
    ok(pauseRes.status === 200, '暂停在制批单 B1 成功');
    // 动作响应只含单笔 DTO；排查快照（工位/越序）通过 /api/state 全量拉取
    d = (await api('/api/state')).json.state;
    const pB1 = d.orders.find((o) => o.id === aB1.id);
    ok(pB1.status === 'paused' && pB1.stationId === null, 'B1 状态=已暂停且不再绑定工位');
    // 暂停处理会同步触发 pump：释放的工位1立即按单张优先派给 S1
    ok(d.stations[0].orderId === aS1.id, '暂停释放的工位1已立即改派给排队单张 S1');
    const s1AfterPause = d.orders.find((o) => o.id === aS1.id);
    const b3AfterPause = d.orders.find((o) => o.id === aB3.id);
    ok(s1AfterPause.status === 'printing' && s1AfterPause.stationId === 1,
      '暂停释放工位1后，排队单张 S1 立即派到工位1');
    ok(b3AfterPause.status === 'queued', '更早到达的批单 B3 当时仍在排队（被越过）');
    const ov = d.overtakes.find((t) => t.overtakerId === aS1.id && t.overtakenId === aB3.id);
    ok(!!ov && ov.overtakenStillQueued === true, '越序记录包含 S1(晚到单张) 越过仍在排队的 B3(早到批单)', JSON.stringify(d.overtakes));
    const pauseAgain = await api(`/api/orders/${aB1.id}/pause`, { method: 'POST' });
    ok(pauseAgain.status === 409, '对非制签单再次暂停返回 409');

    // 场景 B：暂停→恢复→出齐与盒号不变量（中速）
    console.log('\n— 场景 B：暂停断点续制，原盒号出齐且不重复 —');
    await api('/api/reset', { method: 'POST' });
    await api('/api/config', { method: 'POST', body: { mode: 'fifo', labelMs: 120 } });
    const p1 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: 'P-001~P-006' } })).json.order;
    const mid = await waitForState((st) => {
      const o = st.orders.find((x) => x.id === p1.id);
      return o && o.status === 'printing' && o.progress.done >= 2;
    }, 4000, 'P1 出到第 2 张');
    const p1Mid = mid.orders.find((o) => o.id === p1.id);
    const doneAtPause = p1Mid.progress.done;
    const pauseP1 = await api(`/api/orders/${p1.id}/pause`, { method: 'POST' });
    ok(pauseP1.status === 200, `在出签 ${doneAtPause} 张后暂停 P1`);
    const resumeP1 = await api(`/api/orders/${p1.id}/resume`, { method: 'POST' });
    ok(resumeP1.status === 200, '恢复 P1');
    const p1Done = await waitForState((st) => st.orders.find((o) => o.id === p1.id)?.status === 'done', 10000, 'P1 完成');
    const errsP1 = assertOrderIntegrity(p1Done, p1.id, ['P-001', 'P-002', 'P-003', 'P-004', 'P-005', 'P-006']);
    ok(errsP1.length === 0, 'P1 恢复后按原盒号顺序出齐 6 张、无重复、计时完整', errsP1.join('; '));

    // 场景 C：单张洪流中批单也能开工 + 全部完成 + FIFO 切回顺序
    console.log('\n— 场景 C：连续单张下批单开工；切回 FIFO 按到达派单 —');
    await api('/api/reset', { method: 'POST' });
    await api('/api/config', { method: 'POST', body: { mode: 'single', labelMs: 60 } });
    const cB1 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['C1-1', 'C1-2', 'C1-3'] } })).json.order;
    const cB2 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['C2-1', 'C2-2', 'C2-3'] } })).json.order;
    const cB3 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['C3-1', 'C3-2', 'C3-3'] } })).json.order;
    const cS1 = (await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'CS-1' } })).json.order;
    const cS2 = (await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'CS-2' } })).json.order;
    for (const b of ['CU-1', 'CU-2', 'CU-3']) {
      await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: b } });
      await sleep(60);
    }
    const allDoneC = await waitForState((st) => st.orders.every((o) => o.status === 'done'), 20000, '场景 C 全部完成');
    ok(allDoneC.summary.boxIntegrityOk === true, '场景 C：全局盒号完整性校验通过');
    ok(allDoneC.service.maxActiveStations <= 2, '场景 C：峰值工位 ≤ 2');
    const cB3Final = allDoneC.orders.find((o) => o.id === cB3.id);
    ok(cB3Final.status === 'done' && cB3Final.labels.length === 3, '连续单张送来后，排队批单 C-B3 仍开工并完成');
    ok(allDoneC.overtakes.some((t) => t.overtakenId === cB3.id), '场景 C：存在单张越过 C-B3 的越序记录');
    for (const [id, boxes] of [
      [cB1.id, ['C1-1', 'C1-2', 'C1-3']], [cB2.id, ['C2-1', 'C2-2', 'C2-3']], [cB3.id, ['C3-1', 'C3-2', 'C3-3']],
    ]) {
      const errs = assertOrderIntegrity(allDoneC, id, boxes);
      ok(errs.length === 0, `场景 C 订单 ${id} 盒号出齐且唯一`, errs.join('; '));
    }
    // 所有单张也恰好出一签
    for (const id of [cS1.id, cS2.id]) {
      const o = allDoneC.orders.find((x) => x.id === id);
      ok(o.labels.length === 1 && new Set(o.labels.map((l) => l.boxNo)).size === 1, `单张 ${id} 恰好出签一次`);
    }

    // 切回 FIFO：先清空在制，再填两个工位，投“批先到、单后到”验证顺序
    await api('/api/config', { method: 'POST', body: { mode: 'fifo' } });
    await waitForState((st) => st.stations.every((s) => s.status === 'idle'), 8000, '工位排空');
    const w1 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['W1-1', 'W1-2'] } })).json.order;
    const w2 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['W2-1', 'W2-2'] } })).json.order;
    await sleep(100);
    const qB = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['QB-1', 'QB-2'] } })).json.order;
    await sleep(40);
    const qS = (await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'QS-1' } })).json.order;
    const fifoState = await waitForState((st) => {
      const b = st.orders.find((o) => o.id === qB.id);
      return b && b.dispatchSeq !== null;
    }, 10000, 'QB 被派单');
    const qBDto = fifoState.orders.find((o) => o.id === qB.id);
    const qSDto = fifoState.orders.find((o) => o.id === qS.id);
    ok(qBDto.dispatchSeq !== null, 'FIFO：先到批单 QB 已派单');
    ok(qSDto.dispatchSeq === null || qBDto.dispatchSeq < qSDto.dispatchSeq,
      'FIFO：先到的批单 QB 派单序号早于后到的单张 QS',
      `QB#${qBDto.dispatchSeq} QS#${qSDto.dispatchSeq}`);
    await waitForState((st) => st.orders.every((o) => o.status === 'done'), 12000, 'FIFO 场景收尾完成');

    // 场景 D：本地样例
    console.log('\n— 场景 D：本地样例载入与暂停目标 —');
    const sample = await api('/api/sample/load', { method: 'POST' });
    ok(sample.status === 200 && sample.json.scenario.pauseTargetId === 'SB-B1', '样例接口返回暂停目标 SB-B1');
    d = sample.json.state;
    ok(d.orders.length === 5, '样例包含 5 笔订单');
    const sb1 = d.orders.find((o) => o.id === 'SB-B1');
    const sb2 = d.orders.find((o) => o.id === 'SB-B2');
    const sb3 = d.orders.find((o) => o.id === 'SB-B3');
    const sbS1 = d.orders.find((o) => o.id === 'SB-S1');
    ok(sb1.status === 'printing' && sb1.stationId === 1 && sb1.progress.done === 4 && sb1.boxCount === 8,
      '样例 SB-B1 正在工位1制签且已出 4/8');
    ok(sb2.status === 'printing' && sb2.stationId === 2 && sb2.progress.done === 2 && sb2.boxCount === 7,
      '样例 SB-B2 正在工位2制签且已出 2/7');
    ok(sb3.status === 'queued' && sb3.seq < sbS1.seq, '样例 SB-B3 早于单张到达且排队');
    const samplePause = await api('/api/orders/SB-B1/pause', { method: 'POST' });
    ok(samplePause.status === 200, '样例剧本：可暂停 SB-B1');
    const sampleState = (await api('/api/state')).json.state;
    const events = sampleState.events;
    ok(events.some((e) => e.type === 'pause' && e.orderId === 'SB-B1'), '事件流记录暂停事件');
    ok(events.some((e) => e.type === 'label' && e.message.includes('A-101')), '事件流包含历史出签记录');

    // 取消路径
    const cancelTarget = (await api('/api/orders', { method: 'POST', body: { kind: 'single', boxNo: 'CAN-1' } })).json.order;
    // 样例两工位被占用（SB-B1 已暂停释放工位1，但 pump 在暂停时按 fifo？样例 load 重置 mode=fifo，
    // 暂停 SB-B1 后 pump 选最早排队 SB-B3 → 工位1；工位2 SB-B2）。新单应排队。
    const cancelRes = await api(`/api/orders/${cancelTarget.id}/cancel`, { method: 'POST' });
    ok(cancelRes.status === 200, '取消排队单成功');
    const canceled = cancelRes.json.order;
    ok(canceled.status === 'cancelled', '订单状态=已取消');

    console.log(`\n════════ 结果：${passed} 通过 / ${failed} 失败 ════════`);
    if (failed > 0) {
      console.error('\n--- 服务日志末尾 ---\n' + serverLog.slice(-2000));
      process.exitCode = 1;
    }
  } catch (err) {
    failed += 1;
    console.error('\n💥 测试脚本异常：', err);
    console.error('\n--- 服务日志末尾 ---\n' + serverLog.slice(-3000));
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    if (!server.killed) server.kill('SIGKILL');
  }
}

main();
