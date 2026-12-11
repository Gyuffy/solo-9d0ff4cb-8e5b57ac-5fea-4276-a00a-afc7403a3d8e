'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Scheduler } = require('./scheduler');
const { parseBoxInput, HttpError, jsonBody } = require('./util');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 512 * 1024;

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
  'GET  /api/health': '服务存活、PID、运行时长、工位与策略概览',
  'GET  /api/state': '完整排查快照：工位、订单（等待/制签时长）、事件流、越序记录',
  'POST /api/orders': '提交单张或整批；body: {kind:"single"|"batch", boxNo?, boxNos?|boxes?|text?}',
  'POST /api/orders/:id/pause': '暂停一笔制签中的单（保留断点、释放工位）',
  'POST /api/orders/:id/resume': '恢复已暂停的单（重新排队、断点续制）',
  'POST /api/orders/:id/cancel': '取消订单',
  'POST /api/config': '在线切换运行配置：{mode:"fifo"|"single", labelMs?:40..5000, fairnessWaitMs?}',
  'POST /api/sample/load': '载入本地样例场景（重置队列并预置一笔正在制签的批单）',
  'POST /api/reset': '清空全部订单与事件（进程不重启）',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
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

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (method === 'GET' && p === '/api/health') {
    const s = scheduler.getState();
    return jsonBody(res, 200, {
      ok: true,
      service: 'box-label-queue-diagnostic',
      pid: s.service.pid,
      bootedAt: s.service.bootedAt,
      uptimeMs: s.service.uptimeMs,
      stationCount: s.service.stationCount,
      activeStations: s.summary.activeStations,
      mode: s.config.mode,
      labelMs: s.config.labelMs,
      orders: s.summary.totalOrders,
    });
  }

  if (method === 'GET' && p === '/api/state') {
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'GET' && p === '/api') {
    return jsonBody(res, 200, { ok: true, endpoints: ENDPOINT_MAP });
  }

  if (method === 'POST' && p === '/api/orders') {
    const body = await readBody(req);
    // 兼容多种盒号载荷：boxNo（单张）、boxNos（数组）、boxes/text/boxInput（数组或分隔文本/区间）
    const rawInput = body.boxInput !== undefined
      ? body.boxInput
      : [body.boxNo, body.boxNos, body.boxes, body.text].filter((v) => v !== undefined);
    const boxes = parseBoxInput(
      rawInput.length === 1 && typeof rawInput[0] === 'string' ? rawInput[0] : rawInput,
    );
    let kind = body.kind;
    if (kind !== 'single' && kind !== 'batch') {
      kind = boxes.length === 1 ? 'single' : 'batch';
    }
    const order = scheduler.createOrder(boxes, kind, { source: 'manual' });
    return jsonBody(res, 201, { ok: true, order: scheduler.serializeOrder(order) });
  }

  const actionMatch = /^\/api\/orders\/([A-Za-z0-9_-]+)\/(pause|resume|cancel)$/.exec(p);
  if (method === 'POST' && actionMatch) {
    const [, id, action] = actionMatch;
    if (action === 'pause') scheduler.pauseOrder(id);
    else if (action === 'resume') scheduler.resumeOrder(id);
    else scheduler.cancelOrder(id);
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    const config = scheduler.updateConfig(body);
    return jsonBody(res, 200, { ok: true, config, state: scheduler.getState() });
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
