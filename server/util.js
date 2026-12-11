'use strict';

// 通用工具：盒号解析（支持列表 / 分隔文本 / 区间）、时间格式化、确定性伪随机。

const MAX_BOX_LEN = 64;
// 整库换架补签场景：单笔去重后最多支持 50000 盒（原 500 上限会拒绝大单）。
const MAX_BOXES_PER_ORDER = 50000;
// 一次 POST /api/orders 的 orders 数组中，最多包含多少笔订单（64 批 × 256 = 16384）。
const MAX_BATCH_ORDERS = 2000;
// 分页 / 分段的服务端上限，避免一次拉取过大的快照。
const MAX_PAGE_SIZE = 1000;
const MAX_LABEL_SEGMENT = 500;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class BoxParseError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/** 规范化单个盒号：去首尾空白、合并内部空白。保留大小写（盒号通常区分大小写）。 */
function normalizeBox(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw).trim().replace(/\s+/g, ' ');
  // 去掉常见的全角空格
  s = s.replace(/　/g, ' ').trim();
  return s;
}

/** 确定性哈希（FNV-1a 变体），用于给每个盒签生成稳定的制签时长波动。 */
function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0xffffffff; // [0,1)
}

/**
 * 解析区间端点，例如 "A-101" -> { prefix: "A-", num: 101, width: 3 }
 * 无法拆出尾部数字时返回 null。
 */
function parseNumericEndpoint(token) {
  const m = /^(.*?)(\d+)$/.exec(token);
  if (!m) return null;
  return { prefix: m[1], num: Number(m[2]), width: m[2].length };
}

/**
 * 解析一个显式区间表达式，如 "A-101~A-106"、"A-101..106"、"A-101…A-106"。
 * 注意：盒号本身常含连字符（如 A1-01），因此只认显式区间连接符
 * （~ / .. / … / — / –），不对单个 "-" 做区间猜测。
 * 不是区间表达式时返回 null（调用方按普通盒号处理）。
 */
function expandRange(token) {
  const m = /^(.*?)(?:~|\.\.|…|—|–)(.+)$/.exec(token);
  if (!m) return null;
  const startToken = m[1].trim();
  const endToken = m[2].trim();

  const a = parseNumericEndpoint(startToken);
  let b = parseNumericEndpoint(endToken);
  if (!a || !b) return null;

  // 终点只写了数字（如 C-301..304）时，补全与起点相同的前缀
  if (b.prefix === '' && a.prefix !== '') {
    b = { prefix: a.prefix, num: b.num, width: b.width };
  }
  if (a.prefix !== b.prefix) {
    throw new BoxParseError(`区间两端前缀不一致：“${startToken}” 与 “${endToken}”`);
  }
  if (b.num < a.num) {
    throw new BoxParseError(`区间终点小于起点：“${token}”`);
  }
  const count = b.num - a.num + 1;
  if (count > MAX_BOXES_PER_ORDER) {
    throw new BoxParseError(`区间 “${token}” 展开后有 ${count} 个盒号，超过每单 ${MAX_BOXES_PER_ORDER} 个上限`);
  }
  const width = Math.max(a.width, b.width);
  const out = [];
  for (let n = a.num; n <= b.num; n += 1) {
    out.push(`${a.prefix}${String(n).padStart(width, '0')}`);
  }
  return out;
}

/**
 * 把任意提交载荷中的盒号输入解析为去重后的盒号数组（保持首次出现顺序）。
 * 支持：数组、逗号/顿号/分号/空白/换行分隔的文本、区间表达式。
 */
function parseBoxInput(input) {
  const rawTokens = [];
  const pushValue = (v) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) {
      v.forEach(pushValue);
    } else {
      const s = String(v);
      // 先按常见分隔符切分；区间连接符（~ .. -）保留在 token 内
      const parts = s.split(/[\s,，;；、|]+/).filter(Boolean);
      parts.forEach((p) => rawTokens.push(p.trim()));
    }
  };
  if (Array.isArray(input)) input.forEach(pushValue);
  else pushValue(input);

  const boxes = [];
  const seen = new Set();
  const add = (box) => {
    const norm = normalizeBox(box);
    if (!norm) return;
    if (norm.length > MAX_BOX_LEN) {
      throw new BoxParseError(`盒号 “${norm.slice(0, 32)}…” 超过 ${MAX_BOX_LEN} 个字符`);
    }
    if (seen.has(norm)) return; // 同一单内盒号只保留一次
    seen.add(norm);
    boxes.push(norm);
  };

  for (const token of rawTokens) {
    const expanded = expandRange(token);
    if (expanded) expanded.forEach(add);
    else add(token);
  }

  if (boxes.length === 0) {
    throw new BoxParseError('没有解析到任何盒号，请至少填写一个盒号');
  }
  if (boxes.length > MAX_BOXES_PER_ORDER) {
    throw new BoxParseError(`每单最多 ${MAX_BOXES_PER_ORDER} 个盒号，当前 ${boxes.length} 个`);
  }
  return boxes;
}

/**
 * 紧凑盒号存储：上万单 × 每单 5 万盒时，普通字符串数组会占用大量 V8 堆内存。
 * BoxStore 把已去重保序的盒号序列编码为若干 run：
 *   - 连续等宽零填充数字区间（区间展开的常态，如 B0-000001..B0-050000）压缩为
 *     一个 {t:'r', prefix, start, width, count} 描述符，5 万盒只占百字节；
 *   - 无法并入数字区间的显式盒号归入 {t:'l', boxes:[...]} 字面量组。
 * 随机取号经 run 起点二分定位；顺序/分段访问同样 O(段长)。
 * 相比「每盒一个 JS 字符串 + 偏移数组」，32×50000 盒的常驻内存从约 20MiB 降到 KB 级。
 */
class BoxStore {
  constructor(boxes) {
    const list = Array.isArray(boxes) ? boxes : [];
    this.count = list.length;
    this.runs = encodeBoxRuns(list);
    this.runStart = new Array(this.runs.length + 1);
    let acc = 0;
    for (let i = 0; i < this.runs.length; i += 1) {
      this.runStart[i] = acc;
      acc += runLength(this.runs[i]);
    }
    this.runStart[this.runs.length] = acc;
  }

  /** 取下标 i 的盒号（越界返回 null）。 */
  at(i) {
    if (!Number.isInteger(i) || i < 0 || i >= this.count) return null;
    let k = 0;
    if (this.runs.length > 1) {
      let lo = 0;
      let hi = this.runs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.runStart[mid] <= i) { k = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
    }
    const run = this.runs[k];
    const local = i - this.runStart[k];
    if (run.t === 'l') return run.boxes[local];
    const n = run.start + local;
    return `${run.prefix}${String(n).padStart(run.width, '0')}`;
  }

  /** 物化为普通字符串数组（仅在需要完整快照 / 建单响应时使用）。 */
  toArray() {
    const out = new Array(this.count);
    for (let i = 0; i < this.count; i += 1) out[i] = this.at(i);
    return out;
  }

  /** 返回 [offset, offset+limit) 区间的盒号数组与实际范围。 */
  segment(offset, limit) {
    const start = Math.max(0, Math.min(Number(offset) || 0, this.count));
    const end = Math.min(this.count, start + Math.max(0, Number(limit) || 0));
    const items = new Array(end - start);
    for (let i = start; i < end; i += 1) items[i - start] = this.at(i);
    return { offset: start, end, items };
  }
}

function runLength(run) {
  return run.t === 'l' ? run.boxes.length : run.count;
}

/** 解析盒号尾部连续数字："B0-000001" -> {prefix:"B0-", num:1, width:6}；无尾数字返回 null。 */
function parseTrailingNumber(token) {
  const m = /^(.*?)(\d+)$/.exec(token);
  if (!m) return null;
  return { prefix: m[1], num: Number(m[2]), width: m[2].length };
}

/** 把去重保序的盒号数组重新编码为最大程度合并的 run 序列。 */
function encodeBoxRuns(list) {
  const runs = [];
  let literals = [];
  let range = null; // 当前数字区间 run

  const flushLiterals = () => {
    if (literals.length) {
      runs.push({ t: 'l', boxes: literals });
      literals = [];
    }
  };
  const flushRange = () => {
    if (range) {
      runs.push(range);
      range = null;
    }
  };

  for (const box of list) {
    const ep = parseTrailingNumber(box);
    if (range) {
      // 与当前区间同前缀、同宽度、序号恰好 +1 则并入
      if (ep && ep.prefix === range.prefix && ep.width === range.width &&
          ep.num === range.start + range.count) {
        range.count += 1;
        continue;
      }
      flushRange();
    }
    if (ep) {
      flushLiterals();
      range = { t: 'r', prefix: ep.prefix, start: ep.num, width: ep.width, count: 1 };
    } else {
      flushRange();
      literals.push(box);
    }
  }
  flushRange();
  flushLiterals();
  return runs;
}

/** 毫秒时长格式化为 “1.23s / 12.4s / 1m05s / 1h02m”。 */
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`;
  const totalSec = Math.round(s);
  const m = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (m < 60) return `${m}m${String(sec).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}

/** 时间戳格式化为 HH:MM:SS（本地时区）。 */
function fmtClock(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function jsonBody(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

/**
 * 解析分页 / 筛选查询参数：
 *   status=queued 或 status=queued,printing（也兼容 statuses）
 *   page=1&pageSize=50（或 limit）；也支持 offset 直接定位。
 * 任何分页/筛选参数出现时，/api/state 走轻量分页快照而非全量快照。
 */
function parsePaging(url, validStatuses) {
  const sp = url.searchParams;
  const statusRaw = sp.get('statuses') ?? sp.get('status');
  let statuses = null;
  if (statusRaw !== null && statusRaw !== '' && statusRaw !== 'all' && statusRaw !== '*') {
    statuses = [...new Set(
      statusRaw.split(',').map((s) => s.trim()).filter(Boolean),
    )];
    if (validStatuses) {
      for (const s of statuses) {
        if (!validStatuses.includes(s)) {
          throw new HttpError(400, `非法状态筛选：${s}（可选 all 或 ${validStatuses.join('/')}）`);
        }
      }
    }
    if (statuses.length === 0) statuses = null;
  }

  const positiveInt = (v, dflt) => {
    if (v === null || v === '') return dflt;
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.floor(n);
  };

  // 兼容常见分页参数命名：page/pageNum/pageNo，pageSize/limit/size/perPage/page_size。
  const pageRaw = sp.get('page') ?? sp.get('pageNum') ?? sp.get('pageNo') ?? sp.get('p');
  let pageSize = positiveInt(
    sp.get('pageSize') ?? sp.get('page_size') ?? sp.get('limit') ?? sp.get('size') ?? sp.get('perPage'),
    50,
  );
  if (pageSize < 1) pageSize = 50;
  if (pageSize > MAX_PAGE_SIZE) pageSize = MAX_PAGE_SIZE;

  let offset = null;
  if (sp.get('offset') !== null && sp.get('offset') !== '') {
    const o = positiveInt(sp.get('offset'), 0);
    offset = Math.max(0, o);
  }
  let page = positiveInt(pageRaw, 1);
  if (page < 1) page = 1;
  if (offset === null) offset = (page - 1) * pageSize;
  else page = Math.floor(offset / pageSize) + 1;

  const hasPagingParams = ['page', 'pageNum', 'pageNo', 'p', 'pageSize', 'page_size', 'pageSize',
    'limit', 'size', 'perPage', 'offset', 'status', 'statuses']
    .some((k) => sp.get(k) !== null);

  return { statuses, page, pageSize, offset, hasPagingParams };
}

/** 解析分段参数 offset/limit（盒签状态分段查看）；兼容 page/pageSize、segment/size 等写法。 */
function parseSegmentParams(url, defaultLimit = 100) {
  const sp = url.searchParams;
  const toInt = (v, dflt) => {
    if (v === null || v === '') return dflt;
    const n = Number(v);
    return Number.isFinite(n) ? Math.floor(n) : dflt;
  };
  let offset = Math.max(0, toInt(sp.get('offset') ?? sp.get('start'), 0));
  let limit = toInt(
    sp.get('limit') ?? sp.get('pageSize') ?? sp.get('page_size') ?? sp.get('size') ?? sp.get('segmentSize'),
    defaultLimit,
  );
  if (limit < 1) limit = defaultLimit;
  if (limit > MAX_LABEL_SEGMENT) limit = MAX_LABEL_SEGMENT;
  // 兼容页码式分段：page / segment（1 基），且未显式给 offset
  const pageParam = sp.get('page') ?? sp.get('segment');
  if (pageParam !== null && sp.get('offset') === null && sp.get('start') === null) {
    const page = Math.max(1, toInt(pageParam, 1));
    offset = (page - 1) * limit;
  }
  return { offset, limit };
}

module.exports = {
  HttpError,
  BoxParseError,
  MAX_BOXES_PER_ORDER,
  MAX_BATCH_ORDERS,
  MAX_PAGE_SIZE,
  MAX_LABEL_SEGMENT,
  BoxStore,
  normalizeBox,
  hashString,
  parseBoxInput,
  expandRange,
  fmtDuration,
  fmtClock,
  jsonBody,
  parsePaging,
  parseSegmentParams,
};
