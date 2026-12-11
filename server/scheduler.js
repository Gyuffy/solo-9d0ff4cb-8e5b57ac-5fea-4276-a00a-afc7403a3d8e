'use strict';

// 盒签补打调度引擎（进程内、零依赖）。
//
// 模型约定（与排查页说明一致）：
// - 固定 2 个制签工位（STATION_COUNT），任何策略下都不增减工位。
// - 一个订单（单张=1 个盒号；整批=多个盒号，单笔最多 50000 盒）派到一个工位后，
//   按盒号顺序逐张出签，已开工的单会把原盒号全部出齐；每个盒号在同一单内只出现一次
//   （提交解析时按首次出现去重；重叠区间/重号只留首次）。
// - 派单策略：
//   fifo   —— 所有排队单严格按到达顺序（createdAt, seq）派单；暂停后恢复的单保留原到达序。
//   single —— 单张优先：排队的单张排在批单之前，同类仍按到达顺序；
//             为避免批单在连续单张洪流中被饿死，等待超过 fairnessWaitMs 的批单
//             进入公平通道，按到达顺序优先派单（页面事件流会标注）。
// - pause —— 暂停一笔正在制签的单：停止推进、保留断点进度、释放工位；
//   resume —— 该单回到排队集合，按当前策略重新派单，从断点盒继续，不重打。
// - 策略切换 / 改老化阈值是运行时配置变更，不重启进程、不清空订单、不中断在制单。
//
// 大规模（上万单、单笔 5 万盒）下的性能/内存设计：
// - 盒号用 BoxStore 紧凑存储（扁平文本 + Uint32Array 偏移），不保留每盒一个 JS 字符串；
// - arrivalIds 维护到达序，queuedIds 维护排队集合，派单选择只做一次线性比较（O(n)），
//   不再每次 pump 复制 + 全量 sort；
// - summary 计数增量维护，O(1) 得到全量实时汇总与最早排队单；
// - 越序前 30 条用带后缀判定的有界扫描 O(n) 生成并缓存，仅在首次派单/撤单时失效，
//   不再做 O(n²) 两两枚举；
// - /api/state 带分页/筛选参数时返回轻量分页 DTO（不含全量 boxNos/labels），
//   盒签状态通过 /api/orders/:id/labels 分段拉取。

const { hashString, BoxStore } = require('./util');

const STATION_COUNT = 2;
const TICK_MS = 50;
const EVENT_LIMIT = 300;
const OVERTAKE_LIMIT = 30;

const STATUS = {
  QUEUED: 'queued', // 排队中，未占工位
  PRINTING: 'printing', // 制签中，占用一个工位
  PAUSED: 'paused', // 已暂停（挂起，工位已释放，进度保留）
  DONE: 'done',
  CANCELLED: 'cancelled',
};

const STATUS_VALUES = Object.values(STATUS);

const MODE = {
  FIFO: 'fifo',
  SINGLE: 'single',
};

function zeroStatusCounts() {
  return { queued: 0, printing: 0, paused: 0, done: 0, cancelled: 0 };
}

class Scheduler {
  constructor() {
    this.bootedAt = Date.now();
    this.pid = process.pid;
    this.orders = new Map(); // id -> order
    this.arrivalIds = []; // 按到达序号（seq）排列的订单 id
    this.queuedIds = new Set(); // 当前 STATUS=QUEUED 的订单 id
    this.stations = [1, 2].map((id) => ({
      id,
      orderId: null,
      labelIndex: 0, // 正在制作的盒签在 order.boxes 中的下标
      labelWorkMs: 0, // 当前盒签已累计的有效制签时间
      labelDurationMs: 0, // 当前盒签计划/实际时长
      labelStartedAt: null,
    }));
    this.events = []; // 新事件追加在尾部
    this.seq = 0; // 订单到达序号（全局单调）
    this.eventSeq = 0;
    this.dispatchSeqCounter = 0; // 首次派单序号（用于观察越序）
    this.maxActiveStations = 0;
    // 全量实时汇总计数（随状态迁移增量更新）
    this.statusCounts = zeroStatusCounts();
    this.labelsEmitted = 0;
    this.completedCount = 0;
    this.completedPrintMs = 0;
    this.completedWaitMs = 0;
    this.boxIntegrityOk = true;
    // 越序缓存
    this._overtakesCache = null;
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
      // 允许 0（立即老化）到 1 小时；在线调整只影响之后的排队排序，不影响在制单。
      if (!Number.isFinite(v) || v < 0 || v > 3600000) {
        const e = new Error('fairnessWaitMs 需在 0 ~ 3600000 之间');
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

  getMemory() {
    const m = process.memoryUsage();
    return {
      rssBytes: m.rss,
      heapTotalBytes: m.heapTotal,
      heapUsedBytes: m.heapUsed,
      externalBytes: m.external,
      arrayBuffersBytes: m.arrayBuffers || 0,
    };
  }

  getHealth() {
    const now = Date.now();
    return {
      service: 'box-label-queue-diagnostic',
      pid: this.pid,
      bootedAt: this.bootedAt,
      uptimeMs: now - this.bootedAt,
      stationCount: STATION_COUNT,
      activeStations: this.stations.filter((s) => s.orderId !== null).length,
      mode: this.config.mode,
      labelMs: this.config.labelMs,
      orders: this.arrivalIds.length,
      memory: this.getMemory(),
    };
  }

  // ---------------------------------------------------------------- 建单

  /**
   * 创建订单。
   * @param {string[]|BoxStore} boxNos 已解析去重的盒号（保持首次出现顺序）
   * @param {'single'|'batch'} kind
   * @param {{source?:string, sample?:boolean, id?:string, createdAt?:number}} opts
   */
  createOrder(boxNos, kind, opts = {}) {
    const store = boxNos instanceof BoxStore ? boxNos : new BoxStore(boxNos || []);
    if (store.count === 0) {
      const e = new Error('盒号列表不能为空');
      e.status = 400;
      throw e;
    }
    if (kind === 'single' && store.count !== 1) {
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
      boxes: store, // 紧凑盒号存储（BoxStore）
      status: STATUS.QUEUED,
      source: opts.source || 'manual',
      sample: !!opts.sample,
      createdAt: opts.createdAt || now,
      dispatchedAt: null,
      finishedAt: null,
      stationId: null,
      dispatchSeq: null,
      labels: [], // 按完成顺序的出签记录；恒为盒号前缀 [0..done-1]
      activeWorkMs: 0, // 有效制签累计（不含暂停），含当前签已累计部分
      printMs: null, // 完成后定稿
      pausedAt: null,
      pausedMs: 0,
      pauseCursor: null, // 暂停瞬间的断点 {index, workMs, durationMs, startedAt}
      cancelReason: null,
    };
    this.orders.set(id, order);
    this.arrivalIds.push(id);
    this.queuedIds.add(id);
    this.statusCounts.queued += 1;
    this.addEvent(
      'submit',
      kind === 'single'
        ? `收到单张补打请求：盒号 ${store.at(0)}（订单 ${id}）`
        : `收到整批补打请求：${store.count} 个盒号（${store.at(0)} … ${store.at(store.count - 1)}，订单 ${id}）`,
      { orderId: id, data: { kind, boxCount: store.count } },
    );
    this.pump();
    return order;
  }

  /** 批量建单：调用方必须已完成全部解析/校验（原子性由路由层保证）。 */
  createOrders(items) {
    return items.map((it) => this.createOrder(it.boxes, it.kind, { source: 'manual' }));
  }

  _setStatus(o, next) {
    const prev = o.status;
    if (prev === next) return;
    this.statusCounts[prev] = Math.max(0, (this.statusCounts[prev] || 0) - 1);
    this.statusCounts[next] = (this.statusCounts[next] || 0) + 1;
    o.status = next;
  }

  // ---------------------------------------------------------------- 派单

  /** 计算某个盒签在当前配置下的制签时长（稳定波动，切换速度只影响之后开始的签）。 */
  labelDuration(order, index) {
    const boxNo = order.boxes.at(index) || '';
    const r = hashString(`${order.id}#${index}#${boxNo}`);
    const factor = 1 - this.config.jitter + r * this.config.jitter * 2; // 0.65 ~ 1.35
    return Math.max(60, Math.round(this.config.labelMs * factor));
  }

  /**
   * 候选排队单的排序键比较（返回负值表示 a 更优先）。
   * fifo：到达顺序（createdAt, seq）——恢复单保留原到达序。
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

  /** 从排队集合中线性选出当前策略下最靠前的单（O(queued)，不复制不排序）。 */
  pickQueued(now) {
    let best = null;
    for (const id of this.queuedIds) {
      const o = this.orders.get(id);
      if (!o || o.status !== STATUS.QUEUED) {
        this.queuedIds.delete(id);
        continue;
      }
      if (best === null || this.compareQueued(o, best, now) < 0) best = o;
    }
    return best;
  }

  /** 尝试把空闲工位分配给排队最靠前的单。 */
  pump(now = Date.now()) {
    for (let i = 0; i < STATION_COUNT; i += 1) {
      const free = this.stations.find((s) => s.orderId === null);
      if (!free) break;
      const pick = this.pickQueued(now);
      if (!pick) break;
      this.dispatch(pick, free, now);
    }
    const active = this.stations.filter((s) => s.orderId !== null).length;
    if (active > this.maxActiveStations) this.maxActiveStations = active;
  }

  dispatch(order, station, now) {
    const resumed = order.labels.length > 0 || order.pauseCursor !== null;
    this.queuedIds.delete(order.id);
    this._setStatus(order, STATUS.PRINTING);
    order.stationId = station.id;
    if (order.dispatchedAt === null) order.dispatchedAt = now; // 等待时长只计首次派单
    // 派单序号按“首次派单”排名，暂停后恢复不改变其到达/派单先后关系
    if (order.dispatchSeq === null) {
      order.dispatchSeq = ++this.dispatchSeqCounter;
      this.invalidateOvertakes(); // 新的首次派单可能产生越序
    }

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
        `（${order.boxes.count} 盒，从第 ${index + 1} 张${resumed ? '断点' : ''}开始）｜策略：${modeText}` +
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
    this._setStatus(o, STATUS.PAUSED);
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
      `已暂停批单 ${id}：停在第 ${o.labels.length + 1}/${o.boxes.count} 张（已出 ${o.labels.length} 张），` +
        '断点与原盒号保留，工位已释放，可接排队中的单',
      { orderId: id },
      { data: { done: o.labels.length, total: o.boxes.count } },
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
    this._setStatus(o, STATUS.QUEUED); // 回到排队集合，按当前策略重新参与派单
    this.queuedIds.add(o.id); // 保留原 createdAt/seq：FIFO 下仍按原到达序
    this.addEvent('resume', `恢复订单 ${id}：重新进入派单队列（已出 ${o.labels.length}/${o.boxes.count}，剩余盒号不变）`, {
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
    this.queuedIds.delete(o.id);
    this._setStatus(o, STATUS.CANCELLED);
    o.cancelReason = '值班员手动取消';
    o.stationId = null;
    o.pauseCursor = null;
    this.invalidateOvertakes(); // 已撤早到单不再参与越序统计
    this.addEvent('cancel', `已取消订单 ${id}（已出 ${o.labels.length}/${o.boxes.count} 张，已出签记录保留）`, {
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

  invalidateOvertakes() {
    this._overtakesCache = null;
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
        const boxNo = o.boxes.at(index);
        const workMs = Math.min(station.labelWorkMs, station.labelDurationMs + TICK_MS);
        o.labels.push({
          seq: index + 1,
          boxNo,
          stationId: station.id,
          startedAt: station.labelStartedAt,
          completedAt: now,
          workMs: Math.round(workMs),
        });
        this.labelsEmitted += 1;
        if (boxNo !== o.boxes.at(index)) this.boxIntegrityOk = false;
        this.addEvent('label', `工位 ${station.id} 出签：${boxNo}（订单 ${o.id}，${o.labels.length}/${o.boxes.count}）`, {
          orderId: o.id,
          stationId: station.id,
          data: { boxNo, index, done: o.labels.length, total: o.boxes.count },
        });

        station.labelIndex += 1;
        station.labelWorkMs = 0;

        if (station.labelIndex >= o.boxes.count) {
          // 整单出齐
          this._setStatus(o, STATUS.DONE);
          o.finishedAt = now;
          o.printMs = o.activeWorkMs;
          this.completedCount += 1;
          this.completedPrintMs += Math.round(o.activeWorkMs);
          this.completedWaitMs += Math.max(0, Math.round((o.dispatchedAt || now) - o.createdAt));
          o.stationId = null;
          station.orderId = null;
          station.labelIndex = 0;
          station.labelDurationMs = 0;
          station.labelStartedAt = null;
          if (o.labels.length !== o.boxes.count) this.boxIntegrityOk = false;
          this.addEvent(
            'done',
            `订单 ${o.id} 全部出齐：${o.boxes.count} 个盒号，制签累计 ${(o.printMs / 1000).toFixed(2)}s`,
            { orderId: o.id, stationId: station.id },
            { data: { boxCount: o.boxes.count, printMs: o.printMs } },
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
    this.arrivalIds = [];
    this.queuedIds.clear();
    this.events = [];
    this.seq = 0;
    this.eventSeq = 0;
    this.dispatchSeqCounter = 0;
    this.maxActiveStations = 0;
    this.statusCounts = zeroStatusCounts();
    this.labelsEmitted = 0;
    this.completedCount = 0;
    this.completedPrintMs = 0;
    this.completedWaitMs = 0;
    this.boxIntegrityOk = true;
    this._overtakesCache = null;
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

  /** 依据 orders 现状重建汇总计数（样例场景手工预置订单后调用）。 */
  _rebuildCounters() {
    this.statusCounts = zeroStatusCounts();
    this.labelsEmitted = 0;
    this.completedCount = 0;
    this.completedPrintMs = 0;
    this.completedWaitMs = 0;
    for (const o of this.orders.values()) {
      this.statusCounts[o.status] = (this.statusCounts[o.status] || 0) + 1;
      this.labelsEmitted += o.labels.length;
      if (o.status === STATUS.DONE) {
        this.completedCount += 1;
        this.completedPrintMs += Math.round(o.printMs || o.activeWorkMs || 0);
        this.completedWaitMs += Math.max(0, Math.round((o.dispatchedAt || o.createdAt) - o.createdAt));
      }
    }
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
        boxes: new BoxStore(boxes),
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
      this.arrivalIds.push(id);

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
        boxes: new BoxStore(boxes),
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
      this.arrivalIds.push(id);
      this.queuedIds.add(id);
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
    this._rebuildCounters();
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

  // ---------------------------------------------------------------- 快照 DTO

  /** 完整订单 DTO（含全量 boxNos 与 labels 时间线）；仅用于无分页的完整快照 / 单笔详情。 */
  serializeOrder(o, now = Date.now()) {
    const doneCount = o.labels.length;
    let currentLabel = null;
    let labelProgress = 0;
    if (o.status === STATUS.PRINTING) {
      const st = this.stations.find((s) => s.orderId === o.id);
      if (st) {
        currentLabel = {
          index: st.labelIndex,
          boxNo: o.boxes.at(st.labelIndex) || null,
          elapsedMs: Math.round(st.labelWorkMs),
          durationMs: st.labelDurationMs,
          progress: st.labelDurationMs > 0 ? Math.min(1, st.labelWorkMs / st.labelDurationMs) : 0,
        };
        labelProgress = currentLabel.progress;
      }
    } else if (o.status === STATUS.PAUSED && o.pauseCursor) {
      currentLabel = {
        index: o.pauseCursor.index,
        boxNo: o.boxes.at(o.pauseCursor.index) || null,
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
      boxNos: o.boxes.toArray(),
      boxCount: o.boxes.count,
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
      printMs: o.status === STATUS.DONE ? Math.round(o.printMs || o.activeWorkMs) : Math.round(o.activeWorkMs),
      printMsFinal: o.status === STATUS.DONE ? Math.round(o.printMs || o.activeWorkMs) : null,
      pausedMs: Math.round(pausedMs),
      totalMs: Math.round(totalMs),
      progress: {
        done: doneCount,
        total: o.boxes.count,
        ratio: o.boxes.count ? doneCount / o.boxes.count : 0,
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
   * 轻量订单 DTO（分页列表用）：不含全量盒号与逐签记录，只带前 6 个盒号预览与当前签进度。
   * 盒签明细走 getLabelSegment 分段获取。
   */
  serializeOrderLite(o, now = Date.now()) {
    const doneCount = o.labels.length;
    let currentLabel = null;
    let labelProgress = 0;
    if (o.status === STATUS.PRINTING) {
      const st = o.stationId ? this.stations[o.stationId - 1] : null;
      if (st && st.orderId === o.id) {
        currentLabel = {
          index: st.labelIndex,
          boxNo: o.boxes.at(st.labelIndex) || null,
          elapsedMs: Math.round(st.labelWorkMs),
          durationMs: st.labelDurationMs,
          progress: st.labelDurationMs > 0 ? Math.min(1, st.labelWorkMs / st.labelDurationMs) : 0,
        };
        labelProgress = currentLabel.progress;
      }
    } else if (o.status === STATUS.PAUSED && o.pauseCursor) {
      currentLabel = {
        index: o.pauseCursor.index,
        boxNo: o.boxes.at(o.pauseCursor.index) || null,
        elapsedMs: Math.round(o.pauseCursor.workMs),
        durationMs: o.pauseCursor.durationMs,
        progress: o.pauseCursor.durationMs > 0 ? Math.min(1, o.pauseCursor.workMs / o.pauseCursor.durationMs) : 0,
        paused: true,
      };
      labelProgress = currentLabel.progress;
    }

    const waitMs = o.dispatchedAt ? o.dispatchedAt - o.createdAt : now - o.createdAt;
    const pausedMs = o.pausedMs + (o.status === STATUS.PAUSED && o.pausedAt ? now - o.pausedAt : 0);
    const preview = o.boxes.segment(0, 6).items;

    return {
      id: o.id,
      seq: o.seq,
      kind: o.kind,
      kindLabel: o.kind === 'single' ? '单张' : '批单',
      boxPreview: preview,
      boxCount: o.boxes.count,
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
      printMs: o.status === STATUS.DONE ? Math.round(o.printMs || o.activeWorkMs) : Math.round(o.activeWorkMs),
      pausedMs: Math.round(pausedMs),
      progress: {
        done: doneCount,
        total: o.boxes.count,
        ratio: o.boxes.count ? doneCount / o.boxes.count : 0,
        currentLabel,
        labelProgress,
      },
      actions: {
        pause: o.status === STATUS.PRINTING,
        resume: o.status === STATUS.PAUSED,
        cancel: [STATUS.QUEUED, STATUS.PRINTING, STATUS.PAUSED].includes(o.status),
      },
    };
  }

  // ---------------------------------------------------------------- 越序

  /**
   * 计算越序派单记录（全量实时，最多返回前 30 条，顺序与旧版嵌套枚举一致：
   * 按更早到达单的 seq 升序、再按更晚到达单的 seq 升序）。
   *
   * 定义：到达序号更小（更早到达）的单 a，反而比到达更晚的单 b 更晚首次派单
   * （或在 b 已派单时 a 仍在排队），则 b 越过了 a。
   * 被取消的早到单（a.status=cancelled）不参与；晚到的越序者即使被取消仍按既有语义保留。
   *
   * 性能：用后缀最小派单序号做 O(1) 存在性判定，只对真正可能产生越序的 i 做有界内扫，
   * 全局产出达到 30 条即停；结果缓存，仅在首次派单 / 撤单时失效。
   */
  getOvertakes() {
    if (this._overtakesCache) return this._overtakesCache;
    const arr = this.arrivalIds.map((id) => this.orders.get(id)).filter(Boolean);
    const n = arr.length;
    const INF = Number.POSITIVE_INFINITY;
    const sufMinDispatch = new Array(n + 1).fill(INF);
    for (let i = n - 1; i >= 0; i -= 1) {
      const d = arr[i].dispatchSeq === null ? INF : arr[i].dispatchSeq;
      sufMinDispatch[i] = Math.min(sufMinDispatch[i + 1], d);
    }

    const result = [];
    const pushPair = (later, earlier, stillQueued) => {
      result.push({
        overtakerId: later.id,
        overtakerKind: later.kind,
        overtakerSeq: later.seq,
        overtakerDispatchSeq: later.dispatchSeq,
        overtakenId: earlier.id,
        overtakenKind: earlier.kind,
        overtakenSeq: earlier.seq,
        overtakenDispatchSeq: earlier.dispatchSeq, // null 表示被越过时仍在排队
        overtakenStillQueued: stillQueued,
      });
    };

    let stop = false;
    for (let i = 0; i < n && !stop; i += 1) {
      const a = arr[i];
      if (a.status === STATUS.CANCELLED) continue; // 排除已撤早到单
      const da = a.dispatchSeq;
      if (da === null) {
        // a 尚未首次派单：只有状态仍为 queued 才算“被越过时仍在排队”
        if (a.status !== STATUS.QUEUED) continue;
        if (sufMinDispatch[i + 1] === INF) continue; // 后面没有任何已派单的单
        for (let j = i + 1; j < n; j += 1) {
          const b = arr[j];
          if (b.dispatchSeq === null) continue;
          pushPair(b, a, true);
          if (result.length >= OVERTAKE_LIMIT) { stop = true; break; }
        }
      } else {
        // a 已派单但派单序号更晚：存在更晚到达且更早派单的 b
        if (!(sufMinDispatch[i + 1] < da)) continue;
        for (let j = i + 1; j < n; j += 1) {
          const b = arr[j];
          if (b.dispatchSeq !== null && b.dispatchSeq < da) {
            pushPair(b, a, false);
            if (result.length >= OVERTAKE_LIMIT) { stop = true; break; }
          }
        }
      }
    }
    this._overtakesCache = result;
    return result;
  }

  // ---------------------------------------------------------------- 汇总 / 工位

  serviceDto(now = Date.now()) {
    return {
      pid: this.pid,
      bootedAt: this.bootedAt,
      uptimeMs: now - this.bootedAt,
      stationCount: STATION_COUNT,
      maxActiveStations: this.maxActiveStations,
      processAlive: true,
    };
  }

  buildStations(now = Date.now()) {
    return this.stations.map((st) => {
      const o = st.orderId ? this.orders.get(st.orderId) : null;
      return {
        id: st.id,
        status: st.orderId ? 'busy' : 'idle',
        statusLabel: st.orderId ? '制签中' : '空闲',
        orderId: st.orderId,
        orderKind: o ? o.kind : null,
        orderSample: o ? !!o.sample : false,
        orderIdShort: o ? o.id : null,
        labelIndex: st.labelIndex,
        currentBox: o ? o.boxes.at(st.labelIndex) || null : null,
        doneLabels: o ? o.labels.length : 0,
        totalLabels: o ? o.boxes.count : 0,
        labelElapsedMs: Math.round(st.labelWorkMs),
        labelDurationMs: st.labelDurationMs,
        labelProgress: st.labelDurationMs > 0 ? Math.min(1, st.labelWorkMs / st.labelDurationMs) : 0,
        serverTime: now,
      };
    });
  }

  /** 全量实时汇总（计数增量维护；最早排队单按到达序全量扫描）。 */
  buildSummary(now = Date.now()) {
    let earliest = null;
    for (const id of this.arrivalIds) {
      const o = this.orders.get(id);
      if (o && o.status === STATUS.QUEUED) { earliest = o; break; }
    }
    return {
      totalOrders: this.arrivalIds.length,
      byStatus: { ...this.statusCounts },
      activeStations: this.stations.filter((s) => s.orderId !== null).length,
      totalLabelsEmitted: this.labelsEmitted,
      completedOrders: this.completedCount,
      avgWaitMs: this.completedCount ? Math.round(this.completedWaitMs / this.completedCount) : null,
      avgPrintMs: this.completedCount ? Math.round(this.completedPrintMs / this.completedCount) : null,
      boxIntegrityOk: this.boxIntegrityOk,
      earliestQueued: earliest ? this.serializeOrderLite(earliest, now) : null,
    };
  }

  // ---------------------------------------------------------------- 分页查询

  /**
   * 按状态筛选 + 分页查询订单（轻量 DTO）。
   * @param {{statuses?:string[]|null, pageSize?:number, offset?:number}} paging
   */
  queryOrders(paging = {}, now = Date.now()) {
    const statuses = paging.statuses || null;
    const pageSize = Math.max(1, Math.min(paging.pageSize || 50, 1000));
    const offset = Math.max(0, paging.offset || 0);

    let ids = this.arrivalIds;
    if (statuses) {
      const set = new Set(statuses);
      ids = this.arrivalIds.filter((id) => {
        const o = this.orders.get(id);
        return !!o && set.has(o.status);
      });
    }
    const total = ids.length;
    const pageIds = ids.slice(offset, offset + pageSize);
    const orders = pageIds.map((id) => this.serializeOrderLite(this.orders.get(id), now));
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      orders,
      pagination: {
        page: Math.floor(offset / pageSize) + 1,
        pageSize,
        offset,
        limit: pageSize,
        total,
        totalPages,
        hasPrev: offset > 0,
        hasNext: offset + pageSize < total,
      },
    };
  }

  /** 带分页/筛选参数的 /api/state：轻量订单页 + 全量统计/工位/事件/越序。 */
  getPageState(paging = {}) {
    const now = Date.now();
    const { orders, pagination } = this.queryOrders(paging, now);
    return {
      serverTime: now,
      service: this.serviceDto(now),
      config: this.getConfig(),
      stations: this.buildStations(now),
      orders,
      pagination,
      filters: { statuses: paging.statuses || null },
      events: [...this.events].reverse().slice(0, 160), // 最新在前
      overtakes: this.getOvertakes(),
      summary: this.buildSummary(now),
      memory: this.getMemory(),
    };
  }

  /** 完整快照（无分页参数时沿用旧接口形状：全量订单 DTO 含 boxNos/labels）。 */
  getState() {
    const now = Date.now();
    const orders = this.arrivalIds
      .map((id) => this.orders.get(id))
      .filter(Boolean)
      .map((o) => this.serializeOrder(o, now));

    return {
      serverTime: now,
      service: this.serviceDto(now),
      config: this.getConfig(),
      stations: this.buildStations(now),
      orders,
      events: [...this.events].reverse().slice(0, 160), // 最新在前
      overtakes: this.getOvertakes(),
      summary: this.buildSummary(now),
      memory: this.getMemory(),
    };
  }

  // ---------------------------------------------------------------- 单笔详情 / 分段

  getOrderDetail(id) {
    const o = this.orders.get(id);
    if (!o) throw this.notFound(id);
    return this.serializeOrder(o, Date.now());
  }

  /** 盒签状态分段：每段返回该区间每个盒号的状态（已出/制签中/暂停于/待制）。 */
  getLabelSegment(id, paging = {}) {
    const o = this.orders.get(id);
    if (!o) throw this.notFound(id);
    const total = o.boxes.count;
    let offset = Math.max(0, Math.floor(paging.offset || 0));
    const limit = Math.max(1, Math.min(paging.limit || 100, 500));
    if (offset > total) offset = total;
    const end = Math.min(total, offset + limit);
    const now = Date.now();

    let station = null;
    if (o.status === STATUS.PRINTING && o.stationId) station = this.stations[o.stationId - 1];
    const cursorIndex = o.pauseCursor ? o.pauseCursor.index : -1;

    const items = new Array(end - offset);
    for (let i = offset; i < end; i += 1) {
      const boxNo = o.boxes.at(i);
      const rec = o.labels[i];
      const item = { seq: i + 1, index: i, boxNo, state: 'pending' };
      if (rec && rec.seq === i + 1) {
        item.state = 'emitted';
        item.stationId = rec.stationId;
        item.startedAt = rec.startedAt;
        item.completedAt = rec.completedAt;
        item.workMs = rec.workMs;
      } else if (o.status === STATUS.PRINTING && station && station.labelIndex === i) {
        item.state = 'current';
        item.stationId = station.id;
        item.elapsedMs = Math.round(station.labelWorkMs);
        item.durationMs = station.labelDurationMs;
        item.progress = station.labelDurationMs > 0 ? Math.min(1, station.labelWorkMs / station.labelDurationMs) : 0;
        item.serverTime = now;
      } else if (o.status === STATUS.PAUSED && cursorIndex === i && o.pauseCursor) {
        item.state = 'paused';
        item.elapsedMs = Math.round(o.pauseCursor.workMs);
        item.durationMs = o.pauseCursor.durationMs;
        item.progress = o.pauseCursor.durationMs > 0 ? Math.min(1, o.pauseCursor.workMs / o.pauseCursor.durationMs) : 0;
      }
      items[i - offset] = item;
    }

    return {
      orderId: id,
      status: o.status,
      statusLabel: statusText(o.status),
      total,
      offset,
      limit,
      items,
      prevOffset: offset > 0 ? Math.max(0, offset - limit) : null,
      nextOffset: end < total ? end : null,
    };
  }

  /** 盒号原文分段（不含状态），供只需要盒号清单的调用方使用。 */
  getBoxSegment(id, paging = {}) {
    const o = this.orders.get(id);
    if (!o) throw this.notFound(id);
    const offset = Math.max(0, Math.floor(paging.offset || 0));
    const limit = Math.max(1, Math.min(paging.limit || 100, 500));
    const seg = o.boxes.segment(offset, limit);
    return {
      orderId: id,
      total: o.boxes.count,
      offset: seg.offset,
      limit,
      items: seg.items.map((boxNo, k) => ({ seq: seg.offset + k + 1, index: seg.offset + k, boxNo })),
      prevOffset: seg.offset > 0 ? Math.max(0, seg.offset - limit) : null,
      nextOffset: seg.end < o.boxes.count ? seg.end : null,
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

module.exports = { Scheduler, STATION_COUNT, STATUS, STATUS_VALUES, MODE, OVERTAKE_LIMIT, statusText };
