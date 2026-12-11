'use strict';

// 盒签补打调度引擎（进程内、零依赖）。
//
// 模型约定（与排查页说明一致）：
// - 固定 2 个制签工位（STATION_COUNT），任何策略下都不增减工位。
// - 一个订单（单张=1 个盒号；整批=多个盒号）派到一个工位后，按盒号顺序逐张出签，
//   已开工的单会把原盒号全部出齐；每个盒号在同一单内只出现一次（提交时去重）。
// - 派单策略：
//   fifo   —— 所有排队单严格按到达顺序（createdAt, seq）派单；
//   single —— 单张优先：排队的单张排在批单之前，同类仍按到达顺序；
//             为避免批单在连续单张洪流中被饿死，等待超过 fairnessWaitMs 的批单
//             进入公平通道，按到达顺序优先派单（页面事件流会标注）。
// - pause —— 暂停一笔正在制签的单：停止推进、保留断点进度、释放工位；
//   resume —— 该单回到排队集合，按当前策略重新派单，从断点盒继续，不重打。
// - 策略切换是运行时配置变更，不重启进程、不清空订单；在制订单不受影响。

const { hashString } = require('./util');

const STATION_COUNT = 2;
const TICK_MS = 50;
const EVENT_LIMIT = 300;

const STATUS = {
  QUEUED: 'queued', // 排队中，未占工位
  PRINTING: 'printing', // 制签中，占用一个工位
  PAUSED: 'paused', // 已暂停（挂起，工位已释放，进度保留）
  DONE: 'done',
  CANCELLED: 'cancelled',
};

const MODE = {
  FIFO: 'fifo',
  SINGLE: 'single',
};

class Scheduler {
  constructor() {
    this.bootedAt = Date.now();
    this.pid = process.pid;
    this.orders = new Map(); // id -> order
    this.stations = [1, 2].map((id) => ({
      id,
      orderId: null,
      labelIndex: 0, // 正在制作的盒签在 order.boxNos 中的下标
      labelWorkMs: 0, // 当前盒签已累计的有效制签时间
      labelDurationMs: 0, // 当前盒签计划/实际时长
      labelStartedAt: null,
    }));
    this.events = []; // 新事件追加在尾部
    this.seq = 0; // 订单到达序号（全局单调）
    this.eventSeq = 0;
    this.dispatchSeqCounter = 0; // 首次派单序号（用于观察越序）
    this.maxActiveStations = 0;
    this.config = {
      mode: MODE.FIFO,
      labelMs: 380, // 每个盒签的基准制签时长（毫秒）
      jitter: 0.35, // 确定性波动 ±35%
      fairnessWaitMs: 7000, // 单张优先下批单老化阈值
    };
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    // 定时器不应阻止进程退出（HTTP server 本身会保持事件循环）
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  // ---------------------------------------------------------------- 事件

  addEvent(type, message, extra = {}) {
    const ev = {
      id: ++this.eventSeq,
      at: extra.at || Date.now(),
      type,
      message,
      orderId: extra.orderId || null,
      stationId: extra.stationId || null,
      data: extra.data || null,
    };
    this.events.push(ev);
    if (this.events.length > EVENT_LIMIT) this.events.splice(0, this.events.length - EVENT_LIMIT);
    return ev;
  }

  // ---------------------------------------------------------------- 配置

  updateConfig(patch = {}) {
    const before = this.config.mode;
    if (patch.mode !== undefined) {
      if (![MODE.FIFO, MODE.SINGLE].includes(patch.mode)) {
        const e = new Error('mode 只能是 "fifo"（顺序派单）或 "single"（单张优先）');
        e.status = 400;
        throw e;
      }
      this.config.mode = patch.mode;
    }
    if (patch.labelMs !== undefined) {
      const v = Number(patch.labelMs);
      if (!Number.isFinite(v) || v < 40 || v > 5000) {
        const e = new Error('labelMs 需在 40 ~ 5000 之间');
        e.status = 400;
        throw e;
      }
      this.config.labelMs = Math.round(v);
    }
    if (patch.fairnessWaitMs !== undefined) {
      const v = Number(patch.fairnessWaitMs);
      if (!Number.isFinite(v) || v < 1000 || v > 60000) {
        const e = new Error('fairnessWaitMs 需在 1000 ~ 60000 之间');
        e.status = 400;
        throw e;
      }
      this.config.fairnessWaitMs = Math.round(v);
    }
    if (patch.mode !== undefined && patch.mode !== before) {
      const label = patch.mode === MODE.SINGLE ? '单张优先' : '顺序派单（FIFO）';
      this.addEvent('config', `派单策略在线切换为「${label}」；服务进程继续运行（PID ${this.pid}，未重启），已开工的单不受影响`, {
        data: { from: before, to: patch.mode, pid: this.pid },
      });
      this.pump();
    }
    return this.getConfig();
  }

  getConfig() {
    return { ...this.config, stationCount: STATION_COUNT };
  }

  // ---------------------------------------------------------------- 建单

  /**
   * 创建订单。
   * @param {string[]} boxNos 已解析去重的盒号
   * @param {'single'|'batch'} kind
   * @param {{source?:string, sample?:boolean, id?:string, createdAt?:number}} opts
   */
  createOrder(boxNos, kind, opts = {}) {
    if (!Array.isArray(boxNos) || boxNos.length === 0) {
      const e = new Error('盒号列表不能为空');
      e.status = 400;
      throw e;
    }
    if (kind === 'single' && boxNos.length !== 1) {
      const e = new Error('单张订单只能包含一个盒号；多个盒号请使用整批提交');
      e.status = 400;
      throw e;
    }
    const now = Date.now();
    const seq = ++this.seq;
    const id = opts.id || `O${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;
    if (this.orders.has(id)) {
      const e = new Error(`订单号冲突：${id}`);
      e.status = 409;
      throw e;
    }
    const order = {
      id,
      seq,
      kind,
      boxNos: [...boxNos],
      status: STATUS.QUEUED,
      source: opts.source || 'manual',
      sample: !!opts.sample,
      createdAt: opts.createdAt || now,
      dispatchedAt: null,
      finishedAt: null,
      stationId: null,
      dispatchSeq: null,
      labels: [], // {seq, boxNo, stationId, startedAt, completedAt, workMs}
      activeWorkMs: 0, // 有效制签累计（不含暂停）
      printMs: null, // 完成后定稿
      pausedAt: null,
      pausedMs: 0,
      pauseCursor: null, // 暂停瞬间的断点 {index, workMs, durationMs, startedAt}
      cancelReason: null,
    };
    this.orders.set(id, order);
    this.addEvent(
      'submit',
      kind === 'single'
        ? `收到单张补打请求：盒号 ${boxNos[0]}（订单 ${id}）`
        : `收到整批补打请求：${boxNos.length} 个盒号（${boxNos[0]} … ${boxNos[boxNos.length - 1]}，订单 ${id}）`,
      { orderId: id, data: { kind, boxCount: boxNos.length } },
    );
    this.pump();
    return order;
  }

  // ---------------------------------------------------------------- 派单

  /** 计算某个盒签在当前配置下的制签时长（稳定波动，切换速度只影响之后开始的签）。 */
  labelDuration(order, index) {
    const r = hashString(`${order.id}#${index}#${order.boxNos[index]}`);
    const factor = 1 - this.config.jitter + r * this.config.jitter * 2; // 0.65 ~ 1.35
    return Math.max(60, Math.round(this.config.labelMs * factor));
  }

  /**
   * 候选排队单的排序键。
   * fifo：到达顺序。
   * single：单张优先；等待老化的批单走公平通道。
   */
  compareQueued(a, b, now) {
    if (this.config.mode === MODE.FIFO) {
      return a.createdAt - b.createdAt || a.seq - b.seq;
    }
    const aged = (o) => o.kind === 'batch' && now - o.createdAt >= this.config.fairnessWaitMs;
    const pa = aged(a) ? 0 : a.kind === 'single' ? 0 : 1;
    const pb = aged(b) ? 0 : b.kind === 'single' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.createdAt - b.createdAt || a.seq - b.seq;
  }

  /** 尝试把空闲工位分配给排队最靠前的单。 */
  pump(now = Date.now()) {
    let guard = 0;
    while (guard++ < STATION_COUNT + 2) {
      const free = this.stations.find((s) => s.orderId === null);
      if (!free) break;
      const candidates = [...this.orders.values()].filter((o) => o.status === STATUS.QUEUED);
      if (candidates.length === 0) break;
      candidates.sort((a, b) => this.compareQueued(a, b, now));
      const pick = candidates[0];
      this.dispatch(pick, free, now);
    }
    const active = this.stations.filter((s) => s.orderId !== null).length;
    if (active > this.maxActiveStations) this.maxActiveStations = active;
  }

  dispatch(order, station, now) {
    const resumed = order.labels.length > 0 || order.pauseCursor !== null;
    order.status = STATUS.PRINTING;
    order.stationId = station.id;
    if (order.dispatchedAt === null) order.dispatchedAt = now; // 等待时长只计首次派单
    // 派单序号按“首次派单”排名，暂停后恢复不改变其到达/派单先后关系
    if (order.dispatchSeq === null) order.dispatchSeq = ++this.dispatchSeqCounter;

    let index;
    let workMs = 0;
    let durationMs;
    let startedAt;
    if (order.pauseCursor) {
      // 从暂停断点继续（可能续做同一张未完成的盒签）
      const c = order.pauseCursor;
      index = c.index;
      workMs = c.workMs;
      durationMs = c.durationMs;
      startedAt = now; // 该签的有效工时按累计 workMs 计，墙钟起点仅用于展示
      order.pauseCursor = null;
    } else {
      index = order.labels.length;
      durationMs = this.labelDuration(order, index);
      startedAt = now;
    }
    station.orderId = order.id;
    station.labelIndex = index;
    station.labelWorkMs = workMs;
    station.labelDurationMs = durationMs;
    station.labelStartedAt = startedAt;

    const modeText = this.config.mode === MODE.SINGLE ? '单张优先' : '顺序派单';
    const fair =
      this.config.mode === MODE.SINGLE &&
      order.kind === 'batch' &&
      now - order.createdAt >= this.config.fairnessWaitMs;
    this.addEvent(
      'dispatch',
      `${resumed ? '恢复并' : ''}派单 → 工位 ${station.id}：${order.kind === 'single' ? '单张' : '批单'} ${order.id}` +
        `（${order.boxNos.length} 盒，从第 ${index + 1} 张${resumed ? '断点' : ''}开始）｜策略：${modeText}` +
        (fair ? '｜批单等待老化，公平通道优先' : ''),
      { orderId: order.id, stationId: station.id, data: { index, resumed, fair } },
    );
  }

  // ---------------------------------------------------------------- 控制

  pauseOrder(id) {
    const o = this.orders.get(id);
    if (!o) throw this.notFound(id);
    if (o.status !== STATUS.PRINTING) {
      const e = new Error(`订单 ${id} 当前为「${statusText(o.status)}」，只有制签中的单可以暂停`);
      e.status = 409;
      throw e;
    }
    const station = this.stations.find((s) => s.orderId === id);
    const now = Date.now();
    o.status = STATUS.PAUSED;
    o.pausedAt = now;
    if (station) {
      // 保留断点，释放工位
      o.pauseCursor = {
        index: station.labelIndex,
        workMs: station.labelWorkMs,
        durationMs: station.labelDurationMs,
        startedAt: station.labelStartedAt,
      };
      station.orderId = null;
      station.labelIndex = 0;
      station.labelWorkMs = 0;
      station.labelDurationMs = 0;
      station.labelStartedAt = null;
    }
    o.stationId = null;
    this.addEvent(
      'pause',
      `已暂停批单 ${id}：停在第 ${o.labels.length + 1}/${o.boxNos.length} 张（已出 ${o.labels.length} 张），` +
        `断点与原盒号保留，工位已释放，可接排队中的单`,
      { orderId: id },
      { data: { done: o.labels.length, total: o.boxNos.length } },
    );
    this.pump(now);
    return o;
  }

  resumeOrder(id) {
    const o = this.orders.get(id);
    if (!o) throw this.notFound(id);
    if (o.status !== STATUS.PAUSED) {
      const e = new Error(`订单 ${id} 当前为「${statusText(o.status)}」，只有已暂停的单可以恢复`);
      e.status = 409;
      throw e;
    }
    const now = Date.now();
    if (o.pausedAt) o.pausedMs += now - o.pausedAt;
    o.pausedAt = null;
    o.status = STATUS.QUEUED; // 回到排队集合，按当前策略重新参与派单
    this.addEvent('resume', `恢复订单 ${id}：重新进入派单队列（已出 ${o.labels.length}/${o.boxNos.length}，剩余盒号不变）`, {
      orderId: id,
    });
    this.pump(now);
    return o;
  }

  cancelOrder(id) {
    const o = this.orders.get(id);
    if (!o) throw this.notFound(id);
    if (o.status === STATUS.DONE || o.status === STATUS.CANCELLED) {
      const e = new Error(`订单 ${id} 已结束（${statusText(o.status)}），无需取消`);
      e.status = 409;
      throw e;
    }
    const station = this.stations.find((s) => s.orderId === id);
    if (station) {
      station.orderId = null;
      station.labelIndex = 0;
      station.labelWorkMs = 0;
      station.labelDurationMs = 0;
      station.labelStartedAt = null;
    }
    if (o.status === STATUS.PAUSED && o.pausedAt) {
      o.pausedMs += Date.now() - o.pausedAt;
      o.pausedAt = null;
    }
    o.status = STATUS.CANCELLED;
    o.cancelReason = '值班员手动取消';
    o.stationId = null;
    o.pauseCursor = null;
    this.addEvent('cancel', `已取消订单 ${id}（已出 ${o.labels.length}/${o.boxNos.length} 张，已出签记录保留）`, {
      orderId: id,
    });
    this.pump();
    return o;
  }

  notFound(id) {
    const e = new Error(`订单不存在：${id}`);
    e.status = 404;
    return e;
  }

  // ---------------------------------------------------------------- 引擎节拍

  tick() {
    const now = Date.now();
    let dt = now - this.lastTickAt;
    this.lastTickAt = now;
    if (dt > 1000) dt = TICK_MS; // 休眠/卡顿后避免一次跳太多
    try {
      for (const station of this.stations) {
        if (!station.orderId) continue;
        const o = this.orders.get(station.orderId);
        if (!o || o.status !== STATUS.PRINTING) {
          station.orderId = null;
          continue;
        }
        station.labelWorkMs += dt;
        o.activeWorkMs += dt;
        if (station.labelWorkMs < station.labelDurationMs) continue;

        // 当前盒签完成出签
        const index = station.labelIndex;
        const boxNo = o.boxNos[index];
        const workMs = Math.min(station.labelWorkMs, station.labelDurationMs + TICK_MS);
        o.labels.push({
          seq: index + 1,
          boxNo,
          stationId: station.id,
          startedAt: station.labelStartedAt,
          completedAt: now,
          workMs: Math.round(workMs),
        });
        this.addEvent('label', `工位 ${station.id} 出签：${boxNo}（订单 ${o.id}，${o.labels.length}/${o.boxNos.length}）`, {
          orderId: o.id,
          stationId: station.id,
          data: { boxNo, index, done: o.labels.length, total: o.boxNos.length },
        });

        station.labelIndex += 1;
        station.labelWorkMs = 0;

        if (station.labelIndex >= o.boxNos.length) {
          // 整单出齐
          o.status = STATUS.DONE;
          o.finishedAt = now;
          o.printMs = o.activeWorkMs;
          o.stationId = null;
          station.orderId = null;
          station.labelIndex = 0;
          station.labelDurationMs = 0;
          station.labelStartedAt = null;
          this.addEvent(
            'done',
            `订单 ${o.id} 全部出齐：${o.boxNos.length} 个盒号，制签累计 ${(o.printMs / 1000).toFixed(2)}s`,
            { orderId: o.id, stationId: station.id },
            { data: { boxCount: o.boxNos.length, printMs: o.printMs } },
          );
          this.pump(now);
        } else {
          // 同一工位、同一订单继续下一张（已开工的单按原盒号出齐）
          station.labelDurationMs = this.labelDuration(o, station.labelIndex);
          station.labelStartedAt = now;
        }
      }
    } catch (err) {
      // 引擎异常不能杀掉进程
      this.addEvent('error', `引擎节拍异常：${err.message}`, { data: { stack: err.stack } });
    }
  }

  // ---------------------------------------------------------------- 重置 / 样例

  reset() {
    this.orders.clear();
    this.events = [];
    this.seq = 0;
    this.eventSeq = 0;
    this.dispatchSeqCounter = 0;
    this.maxActiveStations = 0;
    for (const s of this.stations) {
      s.orderId = null;
      s.labelIndex = 0;
      s.labelWorkMs = 0;
      s.labelDurationMs = 0;
      s.labelStartedAt = null;
    }
    this.config.mode = MODE.FIFO;
    this.addEvent('reset', '队列已清空，调度恢复为顺序派单（服务进程保持运行）');
    return this.getConfig();
  }

  /**
   * 载入本地样例场景（预置一份自洽的历史快照，立即呈现“一笔批单正在制签”）。
   * 场景：
   *   SB-B1 批单 8 盒，占用工位1，已出 4 张（演练时暂停它）
   *   SB-B2 批单 7 盒，占用工位2，已出 2 张（持续制签，稍后自然完成）
   *   SB-B3 批单 4 盒，到达早于单张，排队中（被超越的“先到批单”）
   *   SB-S1 / SB-S2 单张，排队中（开启单张优先后可越过 SB-B3）
   */
  loadSample() {
    this.reset();
    const now = Date.now();
    const dur = (key, i) => Math.round(430 + hashString(`${key}#${i}`) * 270); // 430~700ms

    const seedPrinting = (id, key, kind, boxes, stationId, ageMs, waitMs, doneCount, progress) => {
      const dispatchedAt = now - ageMs + waitMs;
      const cursorIndex = doneCount;
      const allDur = boxes.map((_, i) => dur(key, i));
      const curDuration = cursorIndex < boxes.length ? allDur[cursorIndex] : 0;
      const curWork = cursorIndex < boxes.length ? Math.round(curDuration * progress) : 0;
      const curStartedAt = now - curWork;

      const labels = [];
      let nextStart = curStartedAt; // 第 doneCount 张的开始时刻（当前张）
      for (let i = doneCount - 1; i >= 0; i -= 1) {
        const completedAt = nextStart;
        const startedAt = completedAt - allDur[i];
        labels.unshift({
          seq: i + 1,
          boxNo: boxes[i],
          stationId,
          startedAt,
          completedAt,
          workMs: allDur[i],
        });
        nextStart = startedAt;
      }

      const order = {
        id,
        seq: ++this.seq,
        kind,
        boxNos: [...boxes],
        status: STATUS.PRINTING,
        source: 'sample',
        sample: true,
        createdAt: now - ageMs,
        dispatchedAt,
        finishedAt: null,
        stationId,
        dispatchSeq: this.dispatchSeqCounter + 1,
        labels,
        activeWorkMs: labels.reduce((sum, l) => sum + l.workMs, 0) + curWork,
        printMs: null,
        pausedAt: null,
        pausedMs: 0,
        pauseCursor: null,
        cancelReason: null,
      };
      this.dispatchSeqCounter += 1;
      this.orders.set(id, order);

      const station = this.stations[stationId - 1];
      station.orderId = id;
      station.labelIndex = cursorIndex;
      station.labelWorkMs = curWork;
      station.labelDurationMs = curDuration;
      station.labelStartedAt = curStartedAt;

      // 补历史事件，让事件流与快照时间线一致
      this.events.push({ id: ++this.eventSeq, at: order.createdAt, type: 'submit',
        message: `[样例] 收到整批补打请求：${boxes.length} 个盒号（订单 ${id}）`, orderId: id, stationId: null, data: { sample: true } });
      this.events.push({ id: ++this.eventSeq, at: dispatchedAt, type: 'dispatch',
        message: `[样例] 派单 → 工位 ${stationId}：批单 ${id}（${boxes.length} 盒）｜策略：顺序派单`, orderId: id, stationId, data: { sample: true } });
      for (const l of labels) {
        this.events.push({ id: ++this.eventSeq, at: l.completedAt, type: 'label',
          message: `[样例] 工位 ${stationId} 出签：${l.boxNo}（订单 ${id}，${l.seq}/${boxes.length}）`, orderId: id, stationId, data: { sample: true } });
      }
      return order;
    };

    const seedQueued = (id, key, kind, boxes, ageMs) => {
      const order = {
        id,
        seq: ++this.seq,
        kind,
        boxNos: [...boxes],
        status: STATUS.QUEUED,
        source: 'sample',
        sample: true,
        createdAt: now - ageMs,
        dispatchedAt: null,
        finishedAt: null,
        stationId: null,
        dispatchSeq: null,
        labels: [],
        activeWorkMs: 0,
        printMs: null,
        pausedAt: null,
        pausedMs: 0,
        pauseCursor: null,
        cancelReason: null,
      };
      this.orders.set(id, order);
      this.events.push({ id: ++this.eventSeq, at: order.createdAt, type: 'submit',
        message: kind === 'single'
          ? `[样例] 收到单张补打请求：盒号 ${boxes[0]}（订单 ${id}）`
          : `[样例] 收到整批补打请求：${boxes.length} 个盒号（${boxes[0]} … ${boxes[boxes.length - 1]}，订单 ${id}）`,
        orderId: id, stationId: null, data: { sample: true } });
      return order;
    };

    // 到达顺序即编号顺序：B1 -> B2 -> B3 -> S1 -> S2
    seedPrinting('SB-B1', 'sb-b1', 'batch',
      ['A-101', 'A-102', 'A-103', 'A-104', 'A-105', 'A-106', 'A-107', 'A-108'],
      1, 6200, 90, 4, 0.55);
    seedPrinting('SB-B2', 'sb-b2', 'batch',
      ['B-201', 'B-202', 'B-203', 'B-204', 'B-205', 'B-206', 'B-207'],
      2, 4700, 70, 2, 0.5);
    seedQueued('SB-B3', 'sb-b3', 'batch',
      ['C-301', 'C-302', 'C-303', 'C-304'], 2600);
    seedQueued('SB-S1', 'sb-s1', 'single', ['D-401'], 1700);
    seedQueued('SB-S2', 'sb-s2', 'single', ['D-402'], 900);

    this.maxActiveStations = 2;
    this.addEvent('sample', '本地样例已载入：SB-B1 正在工位1制签（8 盒已出 4），SB-B2 正在工位2制签（7 盒已出 2）；' +
      'SB-B3 批单与 SB-S1/SB-S2 单张排队。可按引导步骤排查。', { data: { scenario: 'box-label-baseline' } });

    return {
      scenario: 'box-label-baseline',
      loadedAt: now,
      pauseTargetId: 'SB-B1',
      secondStationOrderId: 'SB-B2',
      earlierBatchId: 'SB-B3',
      queuedSingleIds: ['SB-S1', 'SB-S2'],
      stationOrders: { 1: 'SB-B1', 2: 'SB-B2' },
    };
  }

  // ---------------------------------------------------------------- 快照

  serializeOrder(o, now = Date.now()) {
    const doneCount = o.labels.length;
    let printMsLive = o.labels.reduce((sum, l) => sum + (l.workMs || 0), 0);
    let currentLabel = null;
    let labelProgress = 0;
    if (o.status === STATUS.PRINTING) {
      const st = this.stations.find((s) => s.orderId === o.id);
      if (st) {
        printMsLive += st.labelWorkMs;
        currentLabel = {
          index: st.labelIndex,
          boxNo: o.boxNos[st.labelIndex] || null,
          elapsedMs: Math.round(st.labelWorkMs),
          durationMs: st.labelDurationMs,
          progress: st.labelDurationMs > 0 ? Math.min(1, st.labelWorkMs / st.labelDurationMs) : 0,
        };
        labelProgress = currentLabel.progress;
      }
    } else if (o.status === STATUS.PAUSED && o.pauseCursor) {
      printMsLive += o.pauseCursor.workMs;
      currentLabel = {
        index: o.pauseCursor.index,
        boxNo: o.boxNos[o.pauseCursor.index] || null,
        elapsedMs: Math.round(o.pauseCursor.workMs),
        durationMs: o.pauseCursor.durationMs,
        progress: o.pauseCursor.durationMs > 0 ? Math.min(1, o.pauseCursor.workMs / o.pauseCursor.durationMs) : 0,
        paused: true,
      };
      labelProgress = currentLabel.progress;
    }

    const waitMs = o.dispatchedAt ? o.dispatchedAt - o.createdAt : now - o.createdAt;
    const pausedMs = o.pausedMs + (o.status === STATUS.PAUSED && o.pausedAt ? now - o.pausedAt : 0);
    const endTs = o.finishedAt || (o.status === STATUS.CANCELLED ? (o.pausedAt || now) : null);
    const totalMs = (endTs || now) - o.createdAt;

    return {
      id: o.id,
      seq: o.seq,
      kind: o.kind,
      kindLabel: o.kind === 'single' ? '单张' : '批单',
      boxNos: o.boxNos,
      boxCount: o.boxNos.length,
      status: o.status,
      statusLabel: statusText(o.status),
      source: o.source,
      sample: o.sample,
      createdAt: o.createdAt,
      dispatchedAt: o.dispatchedAt,
      finishedAt: o.finishedAt,
      stationId: o.stationId,
      dispatchSeq: o.dispatchSeq,
      waitMs: Math.max(0, Math.round(waitMs)),
      printMs: o.status === STATUS.DONE ? Math.round(o.printMs || o.activeWorkMs) : Math.round(printMsLive),
      printMsFinal: o.status === STATUS.DONE ? Math.round(o.printMs || o.activeWorkMs) : null,
      pausedMs: Math.round(pausedMs),
      totalMs: Math.round(totalMs),
      progress: {
        done: doneCount,
        total: o.boxNos.length,
        ratio: o.boxNos.length ? doneCount / o.boxNos.length : 0,
        currentLabel,
        labelProgress,
      },
      labels: o.labels.map((l) => ({ ...l })),
      actions: {
        pause: o.status === STATUS.PRINTING,
        resume: o.status === STATUS.PAUSED,
        cancel: [STATUS.QUEUED, STATUS.PRINTING, STATUS.PAUSED].includes(o.status),
      },
    };
  }

  /**
   * 计算越序派单记录：到达序号更小（更早到达）的单 a，反而比到达更晚的单 b 更晚派单
   * （或在 b 已派单时 a 仍在排队），则 b 越过了 a。
   * 被取消的早到单不再参与（它不会再派单）。
   */
  computeOvertakes(ordersDto) {
    const result = [];
    const byArrival = [...ordersDto].sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < byArrival.length; i += 1) {
      const earlier = byArrival[i];
      for (let j = i + 1; j < byArrival.length; j += 1) {
        const later = byArrival[j];
        if (later.dispatchSeq === null) continue; // 晚到的单还没派，谈不上越序
        const earlierWaiting = earlier.dispatchSeq === null && earlier.status === STATUS.QUEUED;
        const earlierDispatchedLater = earlier.dispatchSeq !== null && later.dispatchSeq < earlier.dispatchSeq;
        if (!earlierWaiting && !earlierDispatchedLater) continue;
        if (earlier.status === STATUS.CANCELLED) continue;
        result.push({
          overtakerId: later.id,
          overtakerKind: later.kind,
          overtakerSeq: later.seq,
          overtakerDispatchSeq: later.dispatchSeq,
          overtakenId: earlier.id,
          overtakenKind: earlier.kind,
          overtakenSeq: earlier.seq,
          overtakenDispatchSeq: earlier.dispatchSeq, // null 表示被越过时仍在排队
          overtakenStillQueued: earlierWaiting,
        });
      }
    }
    // 只保留最有代表性的前 30 条
    return result.slice(0, 30);
  }

  getState() {
    const now = Date.now();
    const orders = [...this.orders.values()]
      .map((o) => this.serializeOrder(o, now))
      .sort((a, b) => a.seq - b.seq);

    const stations = this.stations.map((st) => {
      const o = st.orderId ? this.orders.get(st.orderId) : null;
      return {
        id: st.id,
        status: st.orderId ? 'busy' : 'idle',
        statusLabel: st.orderId ? '制签中' : '空闲',
        orderId: st.orderId,
        orderKind: o ? o.kind : null,
        orderIdShort: o ? o.id : null,
        labelIndex: st.labelIndex,
        currentBox: o ? o.boxNos[st.labelIndex] || null : null,
        doneLabels: o ? o.labels.length : 0,
        totalLabels: o ? o.boxNos.length : 0,
        labelElapsedMs: Math.round(st.labelWorkMs),
        labelDurationMs: st.labelDurationMs,
        labelProgress: st.labelDurationMs > 0 ? Math.min(1, st.labelWorkMs / st.labelDurationMs) : 0,
      };
    });

    const byStatus = { queued: 0, printing: 0, paused: 0, done: 0, cancelled: 0 };
    let completedPrintMs = 0;
    let completedWaitMs = 0;
    let completedCount = 0;
    let labelTotal = 0;
    let labelUniqueOk = true;
    for (const o of orders) {
      byStatus[o.status] = (byStatus[o.status] || 0) + 1;
      labelTotal += o.labels.length;
      if (o.status === 'done') {
        completedCount += 1;
        completedPrintMs += o.printMsFinal || o.printMs;
        completedWaitMs += o.waitMs;
      }
      // 不变量：已出签盒号与提交盒号集合一致且无重复
      const emitted = o.labels.map((l) => l.boxNo);
      if (new Set(emitted).size !== emitted.length) labelUniqueOk = false;
      if (o.status === 'done') {
        const expected = new Set(o.boxNos);
        if (emitted.length !== o.boxNos.length || emitted.some((b) => !expected.has(b))) labelUniqueOk = false;
      }
    }

    return {
      serverTime: now,
      service: {
        pid: this.pid,
        bootedAt: this.bootedAt,
        uptimeMs: now - this.bootedAt,
        stationCount: STATION_COUNT,
        maxActiveStations: this.maxActiveStations,
        processAlive: true,
      },
      config: this.getConfig(),
      stations,
      orders,
      events: [...this.events].reverse().slice(0, 160), // 最新在前
      overtakes: this.computeOvertakes(orders),
      summary: {
        totalOrders: orders.length,
        byStatus,
        activeStations: stations.filter((s) => s.status === 'busy').length,
        totalLabelsEmitted: labelTotal,
        completedOrders: completedCount,
        avgWaitMs: completedCount ? Math.round(completedWaitMs / completedCount) : null,
        avgPrintMs: completedCount ? Math.round(completedPrintMs / completedCount) : null,
        boxIntegrityOk: labelUniqueOk,
      },
    };
  }

  shutdown() {
    clearInterval(this.timer);
  }
}

function statusText(s) {
  switch (s) {
    case STATUS.QUEUED: return '排队中';
    case STATUS.PRINTING: return '制签中';
    case STATUS.PAUSED: return '已暂停';
    case STATUS.DONE: return '已完成';
    case STATUS.CANCELLED: return '已取消';
    default: return s;
  }
}

module.exports = { Scheduler, STATION_COUNT, STATUS, MODE, statusText };
