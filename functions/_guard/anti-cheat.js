/**
 * 心算挑战 —— 反作弊插件（服务端 · 完整版）
 *
 * 可插拔：路由 functions/api/[[path]].js 只做转发，判定全在这里。
 * 开关（Cloudflare Pages 环境变量）：
 *   ANTICHEAT=off            整体关闭
 *   ANTICHEAT_STRICT=1       严格模式：没有开局凭证 / 没有答题轨迹直接拒收
 *   ANTICHEAT_SECRET=xxx     签名密钥（不配则用内置值，建议线上自配）
 *   ANTICHEAT_KVLOG=0        关掉审计日志与信誉档案，省 KV 写次数
 *
 * 六道关卡：
 *   1. 封禁名单   —— 昵称 / IP 黑名单，命中直接 403
 *   2. 数值规则   —— 题数上限、错题额度（含复活赛 2 份）、答题速度下限
 *   3. 频率限制   —— 同 IP 每分钟 / 每小时、同昵称每小时
 *   4. 开局凭证   —— HMAC 签名票据（难度 + 服务端开始时间 + 一次性 nonce），验签 + 核对用时 + 防重放
 *   5. 答题轨迹   —— 每题用时与对错序列，核对总时长、中位反应时间、正确数是否自相矛盾
 *   6. 信誉与审计 —— 记录每次拦截，累计违规的昵称自动进入观察名单
 */

export const CONFIG = {
  minSecPerQuestion: 0.45,      /* 每题最快 0.45 秒 */
  maxSecPerQuestion: 180,       /* 每题最慢 3 分钟 */
  maxQuestionsPerRound: 500,
  reviveQuotaBonus: 2,
  ticketPastTolerance: 6,       /* 服务端用时允许比上报多 6 秒 */
  ticketFutureTolerance: 3,     /* 上报用时不能比服务端多出 3 秒以上 */
  ipPerMinute: 6,
  ipPerHour: 40,
  namePerHour: 10,
  nonceTtl: 900,
  maxNameLen: 12,
  maxTraceItems: 520,
  traceSumTolerance: 0.3,       /* 轨迹总时长与上报用时的允许偏差 30% */
  traceMinMedianMs: 260,        /* 中位反应时间低于 260ms 且答题 > 2 视为机器 */
  repeatedHandful: 6,           /* 违规满 6 次进入观察名单 */
  auditKeep: 200
};

export const QUOTA = { primary: 4, junior: 5, senior: 6, university: 8 };
export const LEVELS = ['primary', 'junior', 'senior', 'university'];

const SECRET_FALLBACK = 'xinli-math-2026-anticheat';
const BAN_KEY = 'ac:bans';
const AUDIT_KEY = 'ac:audit';
const REP_KEY = 'ac:rep';

/* ================= 基础工具 ================= */

function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randNonce() {
  const buf = new Uint8Array(9);
  crypto.getRandomValues(buf);
  return b64u(buf);
}

function secretOf(env) {
  return String((env && env.ANTICHEAT_SECRET) || SECRET_FALLBACK);
}

async function sign(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return b64u(new Uint8Array(sig)).slice(0, 32);
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 昵称规范化：NFKC + 去零宽/控制字符 + 压缩空白，防「同名不同码位」冒充 */
export function normalizeName(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw);
  try { s = s.normalize('NFKC'); } catch (err) { /* 老环境没有 normalize */ }
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  return s.replace(/\s+/g, ' ').trim().slice(0, CONFIG.maxNameLen);
}

/** 用于限流/信誉的键：忽略大小写与空白 */
export function nameKey(name) {
  return normalizeName(name).toLowerCase().replace(/\s+/g, '');
}

function kvOn(env) {
  return !!env.RANK;
}
function logOn(env) {
  return kvOn(env) && String(env.ANTICHEAT_KVLOG || '') !== '0';
}

async function readJson(env, key, fallback) {
  try {
    const raw = await env.RANK.get(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v === null || v === undefined ? fallback : v;
  } catch (err) { return fallback; }
}

async function writeJson(env, key, value, ttl) {
  try {
    if (ttl) await env.RANK.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttl) });
    else await env.RANK.put(key, JSON.stringify(value));
  } catch (err) { /* KV 写失败不影响主流程 */ }
}

/* ================= 封禁名单 ================= */

export async function listBans(env) {
  const bans = await readJson(env, BAN_KEY, []);
  const now = Date.now();
  return (Array.isArray(bans) ? bans : []).filter((b) => !b.until || b.until > now);
}

export async function ban(env, type, value, reason, ttlSec) {
  const now = Date.now();
  const bans = await readJson(env, BAN_KEY, []);
  const list = Array.isArray(bans) ? bans.filter((b) => !b.until || b.until > now) : [];
  const clean = String(value || '').trim();
  if (!clean) return { ok: false, reason: '封禁对象不能为空' };
  if (type !== 'name' && type !== 'ip') return { ok: false, reason: '只能封昵称或 IP' };
  const entry = {
    type: type,
    value: type === 'name' ? nameKey(clean) : clean,
    label: normalizeName(clean),
    reason: String(reason || '').slice(0, 60),
    until: ttlSec ? now + ttlSec * 1000 : 0,
    ts: new Date(now).toISOString()
  };
  const idx = list.findIndex((b) => b.type === entry.type && b.value === entry.value);
  if (idx >= 0) list[idx] = entry; else list.push(entry);
  await writeJson(env, BAN_KEY, list.slice(-200));
  return { ok: true, entry: entry, total: list.length };
}

export async function unban(env, type, value) {
  const bans = await readJson(env, BAN_KEY, []);
  const list = Array.isArray(bans) ? bans : [];
  const key = type === 'name' ? nameKey(value) : String(value || '').trim();
  const next = list.filter((b) => !(b.type === type && b.value === key));
  await writeJson(env, BAN_KEY, next);
  return { ok: true, removed: list.length - next.length, total: next.length };
}

/* 封禁剩余时间的口语化描述：永久 / 3 天 / 5 小时 / 不足 1 小时 */
export function banSpan(entry) {
  const until = Number(entry && entry.until) || 0;
  if (!until) return '永久';
  const left = until - Date.now();
  if (left <= 0) return '不足 1 分钟';
  const min = Math.ceil(left / 60000);
  if (min < 60) return min + ' 分钟';
  const hour = Math.ceil(left / 3600000);
  if (hour < 24) return hour + ' 小时';
  const day = Math.ceil(left / 86400000);
  return day + ' 天';
}

/* 对外的封禁公示：只给昵称、封禁类型、起始/解封时间，IP 打码 */
export async function listPublicBans(env) {
  const list = await listBans(env);
  const now = Date.now();
  return list
    .map((b) => {
      const since = Date.parse(b.ts) || now;
      const until = Number(b.until) || 0;
      const isIp = b.type === 'ip';
      return {
        name: isIp ? maskIp(b.value) : normalizeName(b.label || b.value).slice(0, 12),
        kind: isIp ? 'ip' : 'name',
        since: since,
        until: until,
        duration: until ? Math.max(0, until - since) : 0,
        permanent: !until
      };
    })
    .sort((a, b) => b.since - a.since)
    .slice(0, 100);
}

/* 1.2.3.4 -> 1.2.3.*，只留网段便于辨认，不公开完整 IP */
export function maskIp(ip) {
  const s = String(ip || '');
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return v4[1] + '.' + v4[2] + '.' + v4[3] + '.*';
  return s ? s.slice(0, 4) + '…' : '';
}

async function hitBan(env, name, ip) {
  if (!kvOn(env)) return null;
  const bans = await listBans(env);
  const nk = nameKey(name);
  for (const b of bans) {
    if (b.type === 'name' && b.value === nk) return b;
    if (b.type === 'ip' && b.value && b.value === ip) return b;
  }
  return null;
}

/* ================= 开局凭证 ================= */

export async function issueTicket(env, level) {
  const start = Date.now();
  const nonce = randNonce();
  const payload = ['v1', level, String(start), nonce].join('.');
  const sig = await sign(secretOf(env), payload);
  return { ticket: payload + '.' + sig, start: start, nonce: nonce };
}

export async function verifyTicket(env, ticket, level) {
  const parts = String(ticket || '').split('.');
  if (parts.length !== 5) return { ok: false, reason: '开局凭证格式不对' };
  const ver = parts[0], tLevel = parts[1], tStart = parts[2], nonce = parts[3], sig = parts[4];
  if (ver !== 'v1') return { ok: false, reason: '开局凭证版本不认' };

  const expect = await sign(secretOf(env), [ver, tLevel, tStart, nonce].join('.'));
  if (!sameText(expect, sig)) return { ok: false, reason: '开局凭证签名无效' };
  if (level && tLevel !== level) return { ok: false, reason: '开局凭证的难度和提交的不一致' };
  if (LEVELS.indexOf(tLevel) < 0) return { ok: false, reason: '开局凭证里的难度不合法' };

  const start = Number(tStart);
  if (!Number.isFinite(start) || start <= 0) return { ok: false, reason: '开局凭证里的时间不合法' };
  if (start > Date.now() + 10000) return { ok: false, reason: '开局凭证的时间超前' };

  return { ok: true, level: tLevel, start: start, nonce: nonce };
}

/* ================= 频率限制 ================= */

async function bump(env, key, windowSec, max) {
  const now = Date.now();
  const span = windowSec * 1000;
  let list = await readJson(env, key, []);
  if (!Array.isArray(list)) list = [];
  list = list.filter((t) => typeof t === 'number' && now - t < span && now - t > -5000);
  if (list.length >= max) {
    const wait = Math.max(1, Math.ceil((span - (now - list[0])) / 1000));
    return { blocked: true, wait: wait };
  }
  list.push(now);
  try {
    await env.RANK.put(key, JSON.stringify(list), { expirationTtl: Math.max(60, windowSec + 60) });
  } catch (err) { /* 忽略 */ }
  return { blocked: false, wait: 0 };
}

async function checkRate(env, ip, nk) {
  if (!kvOn(env)) return { ok: true };
  const perMin = await bump(env, 'ac:ipm:' + ip, 60, CONFIG.ipPerMinute);
  if (perMin.blocked) return { ok: false, status: 429, reason: '提交太频繁，请 ' + perMin.wait + ' 秒后再试' };
  const perHour = await bump(env, 'ac:iph:' + ip, 3600, CONFIG.ipPerHour);
  if (perHour.blocked) return { ok: false, status: 429, reason: '这一小时提交次数已到上限' };
  const perName = await bump(env, 'ac:name:' + nk, 3600, CONFIG.namePerHour);
  if (perName.blocked) return { ok: false, status: 429, reason: '这个昵称提交太频繁，' + perName.wait + ' 秒后再试' };
  return { ok: true };
}

/* ================= 答题轨迹 ================= */

/**
 * trace 形如 [[毫秒, 1|0], ...]：每题用时、是否答对
 * 返回 {ok, flags:[], reason}
 */
export function inspectTrace(trace, total, correct, elapsedSec) {
  const flags = [];
  if (!Array.isArray(trace) || !trace.length) {
    return { ok: true, flags: ['no-trace'], reason: '没有答题轨迹' };
  }
  if (trace.length > CONFIG.maxTraceItems) {
    return { ok: false, reason: '答题轨迹条数异常（' + trace.length + ' 条）' };
  }

  let sum = 0;
  let rights = 0;
  const gaps = [];
  for (let i = 0; i < trace.length; i += 1) {
    const item = trace[i];
    const ms = Number(Array.isArray(item) ? item[0] : item);
    if (!Number.isFinite(ms) || ms < 0 || ms > CONFIG.maxSecPerQuestion * 1000) {
      return { ok: false, reason: '答题轨迹里有不合法的用时（第 ' + (i + 1) + ' 题）' };
    }
    sum += ms;
    gaps.push(ms);
    if (Array.isArray(item) && Number(item[1]) === 1) rights += 1;
  }

  if (Math.abs(trace.length - total) > 1) {
    return { ok: false, reason: '轨迹条数 ' + trace.length + ' 与总题数 ' + total + ' 对不上' };
  }
  if (rights > correct + 1 || rights < correct - 1) {
    return { ok: false, reason: '轨迹里的答对数 ' + rights + ' 与上报的 ' + correct + ' 不一致' };
  }

  if (elapsedSec > 0) {
    const diff = Math.abs(sum / 1000 - elapsedSec);
    if (diff / Math.max(1, elapsedSec) > CONFIG.traceSumTolerance) {
      return { ok: false, reason: '轨迹累计用时 ' + Math.round(sum / 1000) + ' 秒与本局用时 ' + elapsedSec + ' 秒差太多' };
    }
  }

  gaps.sort((a, b) => a - b);
  const mid = gaps.length % 2 ? gaps[(gaps.length - 1) / 2] : (gaps[gaps.length / 2 - 1] + gaps[gaps.length / 2]) / 2;
  if (gaps.length > 2 && mid < CONFIG.traceMinMedianMs) {
    return { ok: false, reason: '每题的停留时间中位数只有 ' + Math.round(mid) + ' 毫秒，不像是人在答题' };
  }

  /* 每题用时几乎一模一样，多半是脚本按固定间隔伪装 */
  if (gaps.length >= 8) {
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const dev = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) * (b - mean), 0) / gaps.length);
    if (mean > 0 && dev / mean < 0.03) flags.push('robotic');
  }

  return { ok: true, flags: flags, reason: '' };
}

/* ================= 审计与信誉 ================= */

export async function recordAudit(env, entry) {
  if (!logOn(env)) return;
  const list = await readJson(env, AUDIT_KEY, []);
  const arr = Array.isArray(list) ? list : [];
  arr.push({
    ts: new Date().toISOString(),
    name: normalizeName(entry.name),
    ip: String(entry.ip || '').slice(0, 45),
    level: entry.level || '',
    kind: entry.kind || 'block',
    reason: String(entry.reason || '').slice(0, 120),
    score: Number(entry.score) || 0,
    correct: Number(entry.correct) || 0
  });
  await writeJson(env, AUDIT_KEY, arr.slice(-CONFIG.auditKeep));
}

export async function getAudit(env, limit) {
  const list = await readJson(env, AUDIT_KEY, []);
  const arr = Array.isArray(list) ? list : [];
  return arr.slice(-Math.max(1, Math.min(limit || 50, CONFIG.auditKeep))).reverse();
}

export async function clearAudit(env) {
  await writeJson(env, AUDIT_KEY, []);
  return { ok: true };
}

export async function bumpReputation(env, nk) {
  if (!logOn(env) || !nk) return 0;
  const rep = await readJson(env, REP_KEY, {});
  const map = rep && typeof rep === 'object' ? rep : {};
  map[nk] = (Number(map[nk]) || 0) + 1;
  /* 只留最近的 500 个昵称，避免无界增长 */
  const keys = Object.keys(map);
  if (keys.length > 500) {
    keys.sort((a, b) => map[a] - map[b]);
    keys.slice(0, keys.length - 500).forEach((k) => { delete map[k]; });
  }
  await writeJson(env, REP_KEY, map);
  return map[nk];
}

export async function getReputation(env, name) {
  const rep = await readJson(env, REP_KEY, {});
  const map = rep && typeof rep === 'object' ? rep : {};
  return Number(map[nameKey(name)]) || 0;
}

/* ================= 主判定 ================= */

function tooSlow(elapsed, total) {
  return Number.isFinite(elapsed) && elapsed > 0 && total > 0
    && elapsed / total > CONFIG.maxSecPerQuestion;
}

/**
 * @param env   Pages 环境
 * @param body  {name, level, correct, total, elapsed, ticket, trace}
 * @param ctx   {ip}
 * @returns {ok, flags:string[], reason} | {ok:false, status, reason, kind}
 */
export async function inspectSubmit(env, body, ctx) {
  const ip = (ctx && ctx.ip) || 'unknown';
  const strict = String(env.ANTICHEAT_STRICT || '') === '1';

  if (String(env.ANTICHEAT || '').toLowerCase() === 'off') {
    return { ok: true, flags: [], reason: '' };
  }

  const level = body.level;
  const correct = Number(body.correct) || 0;
  const total = Number(body.total) || 0;
  const elapsed = Number(body.elapsed);
  const nk = nameKey(body.name);

  /* 关卡 1：封禁名单 */
  const banned = await hitBan(env, body.name, ip);
  if (banned) {
    return {
      ok: false, status: 403, kind: 'ban',
      reason: '该账号已封禁，剩余时间：' + banSpan(banned) + '。\n如有异议请联系 panjuyu_0324@qq.com'
    };
  }

  /* 关卡 2：数值规则 */
  if (total > CONFIG.maxQuestionsPerRound) {
    return { ok: false, status: 400, kind: 'count', reason: '单局题数异常（' + total + ' 题），成绩未收' };
  }
  const wrong = Math.max(0, total - correct);
  const quota = (QUOTA[level] || 5) + CONFIG.reviveQuotaBonus;
  if (wrong > quota) {
    return { ok: false, status: 400, kind: 'quota', reason: '错题数 ' + wrong + ' 超过该难度上限 ' + quota + '，成绩未收' };
  }
  if (Number.isFinite(elapsed) && elapsed > 0 && correct > 2 && elapsed < correct * CONFIG.minSecPerQuestion) {
    return {
      ok: false, status: 400, kind: 'speed',
      reason: '答题速度超出人类极限（' + correct + ' 题只用了 ' + elapsed + ' 秒）'
    };
  }

  /* 关卡 3：频率 */
  const rate = await checkRate(env, ip, nk);
  if (!rate.ok) {
    await recordAudit(env, { name: body.name, ip: ip, level: level, kind: 'rate', reason: rate.reason, score: body.score, correct: correct });
    return { ok: false, status: rate.status, kind: 'rate', reason: rate.reason };
  }

  const flags = [];

  /* 关卡 4：开局凭证 */
  const ticket = String(body.ticket || '');
  if (!ticket) {
    if (strict) {
      return { ok: false, status: 400, kind: 'ticket', reason: '缺少开局凭证（没通过 /api/ticket 开局），严格模式下不收' };
    }
    flags.push('no-ticket');
  } else {
    const v = await verifyTicket(env, ticket, level);
    if (!v.ok) return { ok: false, status: 400, kind: 'ticket', reason: v.reason + '，成绩未收' };

    const serverElapsed = Math.round((Date.now() - v.start) / 1000);
    if (Number.isFinite(elapsed) && elapsed > 0) {
      if (serverElapsed + CONFIG.ticketPastTolerance < elapsed) {
        return { ok: false, status: 400, kind: 'ticket', reason: '本局用时与开局凭证对不上（上报 ' + elapsed + ' 秒，实际 ' + serverElapsed + ' 秒）' };
      }
      if (serverElapsed - CONFIG.ticketFutureTolerance > elapsed) {
        return { ok: false, status: 400, kind: 'ticket', reason: '提交时间比开局时间晚太多，成绩未收' };
      }
    }

    if (kvOn(env) && v.nonce) {
      const key = 'ac:nonce:' + v.nonce;
      const seen = await env.RANK.get(key);
      if (seen) return { ok: false, status: 409, kind: 'replay', reason: '这一局的成绩已经提交过了' };
      try { await env.RANK.put(key, String(Date.now()), { expirationTtl: CONFIG.nonceTtl }); } catch (err) { /* 忽略 */ }
    }
  }

  /* 关卡 5：答题轨迹 */
  const t = inspectTrace(body.trace, total, correct, Number.isFinite(elapsed) ? elapsed : 0);
  if (!t.ok) return { ok: false, status: 400, kind: 'trace', reason: t.reason };
  t.flags.forEach((f) => flags.push(f));

  if (tooSlow(elapsed, total)) {
    return { ok: false, status: 400, kind: 'slow', reason: '单题平均用时过长，数据异常，成绩未收' };
  }

  /* 关卡 6：信誉档案 */
  let rep = 0;
  if (logOn(env)) {
    rep = await getReputation(env, body.name);
    if (rep >= CONFIG.repeatedHandful) flags.push('repeat-offender');
  }

  return { ok: true, flags: flags, reason: '', reputation: rep };
}

export function isFlagged(round) {
  return !!(round && round.flag);
}