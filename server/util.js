'use strict';

// 通用工具：盒号解析（支持列表 / 分隔文本 / 区间）、时间格式化、确定性伪随机。

const MAX_BOX_LEN = 64;
const MAX_BOXES_PER_ORDER = 500;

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

module.exports = {
  HttpError,
  BoxParseError,
  MAX_BOXES_PER_ORDER,
  normalizeBox,
  hashString,
  parseBoxInput,
  expandRange,
  fmtDuration,
  fmtClock,
  jsonBody,
};
