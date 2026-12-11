'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Scheduler, STATUS_VALUES } = require('./scheduler');
const {
  parseBoxInput,
  parsePaging,
  parseSegmentParams,
  HttpError,
  jsonBody,
  MAX_BATCH_ORDERS,
} = require('./util');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// 大单（单笔 50000 盒）可能以 boxNos 数组 / 大段区间文本提交，放宽请求体上限。
const MAX_BODY = 32 * 1024 * 1024;

const scheduler = new Scheduler();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const ENDPOINT_MAP = {
  'GET  /api/health': '服务存活、PID、运行时长、工位与策略概览、进程内存',
  'GET  /api/state': '排查快照；支持 ?status=queued&page=1&pageSize=50 分页筛选（带参时订单为轻量页，汇总/最早排队单/前30越序仍全量实时）',
  'GET  /api/orders': '订单分页列表：?status=&page=&pageSize=&offset=',
  'GET  /api/orders/:id': '单笔订单完整详情（含全部盒号与逐签时间线）',
  'GET  /api/orders/:id/labels': '分段查看盒签状态：?offset=0&limit=100（emitted/current/paused/pending）',
  'GET  /api/orders/:id/boxes': '分段查看盒号原文：?offset=0&limit=100',
  'POST /api/orders': '提交单笔（{kind,boxNo|boxes|boxNos|text|boxInput}）或整批 {orders:[订单体...]}；单笔去重后最多 50000 盒；批内任一非法整批 400 且不入队',
  'POST /api/orders/:id/pause': '暂停一笔制签中的单（保留断点、释放工位）',
  'POST /api/orders/:id/resume': '恢复已暂停的单（重新排队、断点续制）',
  'POST /api/orders/:id/cancel': '取消排队/制签/暂停中的单',
  'POST /api/config': '在线切换运行配置：{mode:"fifo"|"single", labelMs?:40..5000, fairnessWaitMs?:0..3600000}',
  'POST /api/sample/load': '载入本地样例场景（重置队列并预置一笔正在制签的批单）',
  'POST /api/reset': '清空全部订单与事件，策略恢复 fifo（进程不重启，PID 不变）',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        if (!settled) {
          settled = true;
          reject(new HttpError(413, `请求体过大（上限 ${MAX_BODY} 字节）`));
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (chunks.length === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function sendError(res, err) {
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  jsonBody(res, status, { ok: false, error: err.message || '服务器内部错误', status });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  // 防路径穿越
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    return jsonBody(res, 403, { ok: false, error: '禁止访问' });
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      //  SPA 式回退到 index（本应用只有单页）
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(fallback, (e2, data) => {
        if (e2) return jsonBody(res, 404, { ok: false, error: '资源不存在' });
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(data);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=30',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/**
 * 把任意单笔订单载荷解析为 { boxes, kind }。
 * 兼容 boxNo（单张）、boxNos（数组）、boxes/text/boxInput（数组或分隔文本/区间），
 * kind 省略时按去重后盒号数量推断。解析阶段即执行 50000 上限与全部合法性校验。
 */
function parseOrderSpec(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '订单体必须是 JSON 对象');
  }
  const rawInput = body.boxInput !== undefined
    ? body.boxInput
    : [body.boxNo, body.boxNos, body.boxes, body.text].filter((v) => v !== undefined);
  const input = rawInput.length === 1 && typeof rawInput[0] === 'string' ? rawInput[0] : rawInput;
  const boxes = parseBoxInput(input); // 内部完成规范化 / 区间展开 / 去重 / 上限校验
  let kind = body.kind;
  if (kind !== 'single' && kind !== 'batch') {
    kind = boxes.length === 1 ? 'single' : 'batch';
  }
  if (kind === 'single' && boxes.length !== 1) {
    throw new HttpError(400, '单张订单只能包含一个盒号；多个盒号请使用整批提交');
  }
  return { boxes, kind };
}

/**
 * 单笔建单响应。小单沿用完整 DTO（含 boxNos/labels，与旧接口逐字段一致）；
 * 超大单（> LARGE_ORDER_STREAM 盒）改为流式写出 boxNos：
 * 不在服务端物化 5 万字符串数组、也不拼整段 JSON，压低建单阶段的 RSS 高水位。
 * 响应 JSON 形状与 serializeOrder 的完整 DTO 等价（新增字段顺序不影响客户端）。
 */
const LARGE_ORDER_STREAM = 2000;

function writeJsonChunked(res, head, writeBoxes, tail) {
  return new Promise((resolve, reject) => {
    res.writeHead(201, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(head);
    let index = 0;
    const CHUNK = 1000;
    const writeChunk = () => {
      try {
        while (index < writeBoxes.total) {
          const end = Math.min(writeBoxes.total, index + CHUNK);
          const parts = [];
          for (let i = index; i < end; i += 1) {
            parts.push(JSON.stringify(writeBoxes.at(i)));
          }
          const chunk = (index === 0 ? '' : ',') + parts.join(',');
          index = end;
          const ok = res.write(chunk);
          if (!ok) {
            res.once('drain', writeChunk);
            return;
          }
        }
        res.end(tail);
        resolve();
      } catch (err) {
        reject(err);
      }
    };
    res.on('error', reject);
    writeChunk();
  });
}

async function sendCreatedOrder(res, order) {
  if (order.boxes.count <= LARGE_ORDER_STREAM) {
    return jsonBody(res, 201, { ok: true, order: scheduler.serializeOrder(order) });
  }
  // 大单价：以轻量 DTO 为主体（其中已含 boxCount/boxPreview/progress/actions），
  // 再流式补出完整 boxNos 与新单恒为空的 labels 等字段；全程不物化 5 万盒数组。
  const lite = scheduler.serializeOrderLite(order);
  const liteJson = JSON.stringify(lite);
  const head = `{"ok":true,"order":${liteJson.slice(0, -1)},"boxNos":[`;
  const tail = `],"labels":[],"printMsFinal":null,"totalMs":${Math.max(0, Math.round(Date.now() - order.createdAt))}}}`;
  return writeJsonChunked(res, head, { total: order.boxes.count, at: (i) => order.boxes.at(i) }, tail);
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (method === 'GET' && p === '/api/health') {
    return jsonBody(res, 200, { ok: true, ...scheduler.getHealth() });
  }

  if (method === 'GET' && p === '/api/state') {
    const paging = parsePaging(url, STATUS_VALUES);
    if (paging.hasPagingParams) {
      return jsonBody(res, 200, { ok: true, state: scheduler.getPageState(paging) });
    }
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'GET' && p === '/api') {
    return jsonBody(res, 200, { ok: true, endpoints: ENDPOINT_MAP });
  }

  // 订单分页列表（与 /api/state 的分页订单页同源）
  if (method === 'GET' && p === '/api/orders') {
    const paging = parsePaging(url, STATUS_VALUES);
    const now = Date.now();
    const page = scheduler.queryOrders(paging, now);
    return jsonBody(res, 200, {
      ok: true,
      orders: page.orders,
      pagination: page.pagination,
      summary: scheduler.buildSummary(now),
    });
  }

  // 单笔完整详情
  const orderDetailMatch = /^\/api\/orders\/([A-Za-z0-9_-]+)$/.exec(p);
  if (method === 'GET' && orderDetailMatch) {
    return jsonBody(res, 200, { ok: true, order: scheduler.getOrderDetail(orderDetailMatch[1]) });
  }

  // 盒签状态 / 盒号分段
  const segmentMatch = /^\/api\/orders\/([A-Za-z0-9_-]+)\/(labels|boxes)$/.exec(p);
  if (method === 'GET' && segmentMatch) {
    const [, id, which] = segmentMatch;
    const segPaging = parseSegmentParams(url);
    const segment = which === 'labels'
      ? scheduler.getLabelSegment(id, segPaging)
      : scheduler.getBoxSegment(id, segPaging);
    return jsonBody(res, 200, { ok: true, segment });
  }

  if (method === 'POST' && p === '/api/orders') {
    const body = await readBody(req);

    // 兼容两种批量形态：{orders: [spec,...]} 与裸数组 [spec,...]
    const batchSpecs = Array.isArray(body)
      ? body
      : (body && Array.isArray(body.orders) ? body.orders : null);

    if (batchSpecs !== null) {
      if (batchSpecs.length === 0) throw new HttpError(400, 'orders 数组不能为空');
      if (batchSpecs.length > MAX_BATCH_ORDERS) {
        throw new HttpError(400, `每批最多 ${MAX_BATCH_ORDERS} 笔订单，当前 ${batchSpecs.length} 笔`);
      }
      // 先解析并校验整批所有订单；任一非法 → 400，且一笔都不入队（原子提交）。
      const parsed = new Array(batchSpecs.length);
      for (let i = 0; i < batchSpecs.length; i += 1) {
        try {
          parsed[i] = parseOrderSpec(batchSpecs[i]);
        } catch (err) {
          const e = err instanceof HttpError || err.status
            ? err
            : new HttpError(400, err.message);
          e.message = `第 ${i + 1} 笔订单（orders[${i}]）非法：${e.message}`;
          throw e;
        }
      }
      const created = scheduler.createOrders(parsed);
      return jsonBody(res, 201, {
        ok: true,
        count: created.length,
        orders: created.map((o) => scheduler.serializeOrderLite(o)),
      });
    }

    // 单笔订单（沿用原响应：order 为完整 DTO，含 boxNos；超大单流式写出以控制内存峰值）
    const spec = parseOrderSpec(body);
    const order = scheduler.createOrder(spec.boxes, spec.kind, { source: 'manual' });
    return sendCreatedOrder(res, order);
  }

  const actionMatch = /^\/api\/orders\/([A-Za-z0-9_-]+)\/(pause|resume|cancel)$/.exec(p);
  if (method === 'POST' && actionMatch) {
    const [, id, action] = actionMatch;
    let order;
    if (action === 'pause') order = scheduler.pauseOrder(id);
    else if (action === 'resume') order = scheduler.resumeOrder(id);
    else order = scheduler.cancelOrder(id);
    // 动作响应保持轻量：只返回动作后的单笔轻量 DTO。排查页与压测客户端通过
    // GET /api/state?page=&status= 拉取分页快照；避免每次撤单/暂停都携带全量 state。
    return jsonBody(res, 200, { ok: true, order: scheduler.serializeOrderLite(order) });
  }

  if (method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    const config = scheduler.updateConfig(body || {});
    return jsonBody(res, 200, { ok: true, config });
  }

  if (method === 'POST' && p === '/api/sample/load') {
    const scenario = scheduler.loadSample();
    return jsonBody(res, 200, { ok: true, scenario, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/reset') {
    const config = scheduler.reset();
    return jsonBody(res, 200, { ok: true, config, state: scheduler.getState() });
  }

  return jsonBody(res, 404, { ok: false, error: `接口不存在：${method} ${p}` });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end();
      }
      serveStatic(req, res, url.pathname);
    } else {
      jsonBody(res, 405, { ok: false, error: 'Method Not Allowed' });
    }
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else res.end();
  }
});

// 长连接压测（8 路 keep-alive）下放宽连接相关超时，避免空闲 keep-alive 被过早关闭。
server.keepAliveTimeout = 15000;
server.headersTimeout = 20000;
server.requestTimeout = 30000;

server.listen(PORT, '0.0.0.0', () => {
  console.log('==============================================================');
  console.log(' 标本库盒签集中补打 · 排队排查台');
  console.log(` 服务进程 PID=${process.pid}  监听 http://0.0.0.0:${PORT}`);
  console.log(` 本机访问 http://localhost:${PORT}  （API 概览 /api）`);
  console.log(' 固定工位：2 ｜ 策略：fifo（可在线切换 single，进程不重启）');
  console.log('==============================================================');
});

const shutdown = (sig) => {
  console.log(`\n[server] 收到 ${sig}，关闭中…`);
  scheduler.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => console.error('[uncaught]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

module.exports = { server, scheduler };
