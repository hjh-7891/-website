/**
 * 心算挑战 —— 反作弊插件（服务端）
 *
 * 设计成可插拔：`functions/api/[[path]].js` 只负责路由，所有判定都在这里。
 * 关掉插件：在 Pages 环境变量里设 ANTICHEAT = off（默认开启）。
 * 严格模式：ANTICHEAT_STRICT = 1，此时没有开局凭证的成绩直接拒收。
 *
 * 规则分三层：
 *   1. 开局凭证（ticket）：开打时向 /api/ticket 领一个 HMAC 签名的凭证，里面带
 *      难度、服务端开始时间、一次性 nonce。结算时服务端验签 + 比对用时，
 *      脚本直接 POST 假成绩没有凭证，软模式下会被打上可疑标记。
 *   2. 物理规则：答题速度不能超过人类反应下限、错题数不能超过额度上限（含复活赛
 *      最多补回的 2 份）、单局题数不能异常。
 *   3. 频率限制：同一 IP、同一昵称的提交频率，防止脚本连刷。
 *
 * 命中规则时返回 { ok:false, status, reason }，前端把 reason 原样提示给用户。
 */

export const CONFIG = {
  minSecPerQuestion: 0.45,     /* 每题最快 0.45 秒，低于此值视为脚本 */
  maxSecPerQuestion: 180,      /* 每题最慢 3 分钟，超出说明挂着不答 */
  maxQuestionsPerRound: 500,
  reviveQuotaBonus: 2,         /* 复活赛每轮最多 2 次、每次回 1 份额度 */
  ticketPastTolerance: 6,      /* 服务端用时比客户端上报多 6 秒以内正常（网络/结算耗时） */
  ticketFutureTolerance: 3,    /* 客户端用时不能比服务端多算 */
  ipPerMinute: 6,
  ipPerHour: 40,
  namePerHour: 10,
  nonceTtl: 900
};

export const QUOTA = { primary: 4, junior: 5, senior: 6, university: 8 };

const SECRET_FALLBACK = 'xinli-math-2026-anticheat';

/* ---------------- 编解码与签名 ---------------- */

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

/* 常数时间比较，避免按字符泄露签名 */
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------------- 开局凭证 ---------------- */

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
  const [ver, tLevel, tStart, nonce, sig] = parts;
  if (ver !== 'v1') return { ok: false, reason: '开局凭证版本不认' };

  const expect = await sign(secretOf(env), [ver, tLevel, tStart, nonce].join('.'));
  if (!sameText(expect, sig)) return { ok: false, reason: '开局凭证签名无效' };

  if (level && tLevel !== level) return { ok: false, reason: '开局凭证的难度和提交的不一致' };

  const start = Number(tStart);
  if (!Number.isFinite(start)) return { ok: false, reason: '开局凭证里的时间不合法' };

  return { ok: true, level: tLevel, start: start, nonce: nonce };
}

/* ---------------- 频率限制 ---------------- */

async function bump(env, key, windowSec, max) {
  const now = Date.now();
  const span = windowSec * 1000;
  let list = [];
  try {
    const raw = await env.RANK.get(key);
    if (raw) list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];
  } catch (err) {
    list = [];
  }
  list = list.filter((t) => now - t < span && now - t > -5000);
  if (list.length >= max) {
    const wait = Math.max(1, Math.ceil((span - (now - list[0])) / 1000));
    return { blocked: true, wait: wait };
  }
  list.push(now);
  try {
    await env.RANK.put(key, JSON.stringify(list), { expirationTtl: Math.max(60, windowSec + 60) });
  } catch (err) { /* KV 写失败不阻断正常提交 */ }
  return { blocked: false, wait: 0 };
}

async function checkRate(env, ip, name) {
  if (env.RANK) {
    const perMin = await bump(env, 'ac:ipm:' + ip, 60, CONFIG.ipPerMinute);
    if (perMin.blocked) return { ok: false, status: 429, reason: '提交太频繁，请 ' + perMin.wait + ' 秒后再试' };
    const perHour = await bump(env, 'ac:iph:' + ip, 3600, CONFIG.ipPerHour);
    if (perHour.blocked) return { ok: false, status: 429, reason: '这一小时提交次数已到上限' };
    const perName = await bump(env, 'ac:name:' + name, 3600, CONFIG.namePerHour);
    if (perName.blocked) return { ok: false, status: 429, reason: '这个昵称提交太频繁，' + perName.wait + ' 秒后再试' };
  }
  return { ok: true };
}

/* ---------------- 主判定 ---------------- */

/* 单题平均用时过长：多半是页面挂着没答，成绩不可比较 */
function tooSlow(elapsed, total) {
  return Number.isFinite(elapsed) && elapsed > 0 && total > 0
    && elapsed / total > CONFIG.maxSecPerQuestion;
}

/**
 * @param env        Pages 环境（需要 RANK KV 才做频率/重放检查）
 * @param body       提交体 {name, level, correct, total, maxCombo, score, version, elapsed, ticket}
 * @param ctx        {ip}
 * @returns {ok, flag, reason} 或 {ok:false, status, reason}
 */
export async function inspectSubmit(env, body, ctx) {
  if (String(env.ANTICHEAT || '').toLowerCase() === 'off') {
    return { ok: true, flag: '', reason: '' };
  }

  const level = body.level;
  const correct = body.correct;
  const total = body.total;
  const elapsed = Number(body.elapsed);
  const strict = String(env.ANTICHEAT_STRICT || '') === '1';

  /* 1. 物理规则：题量、速度 */
  if (total > CONFIG.maxQuestionsPerRound) {
    return { ok: false, status: 400, reason: '单局题数异常（' + total + ' 题），成绩未收' };
  }

  const wrong = Math.max(0, total - correct);
  const quota = (QUOTA[level] || 5) + CONFIG.reviveQuotaBonus;
  if (wrong > quota) {
    return { ok: false, status: 400, reason: '错题数 ' + wrong + ' 超过该难度上限 ' + quota + '，成绩未收' };
  }

  if (Number.isFinite(elapsed) && elapsed > 0) {
    const fastest = correct * CONFIG.minSecPerQuestion;
    if (correct > 2 && elapsed < fastest) {
      return {
        ok: false, status: 400,
        reason: '答题速度超出人类极限（' + correct + ' 题只用了 ' + elapsed + ' 秒）'
      };
    }
  }

  /* 2. 频率限制 */
  const rate = await checkRate(env, ctx && ctx.ip ? ctx.ip : 'unknown', body.name);
  if (!rate.ok) return rate;

  /* 3. 开局凭证 */
  const ticket = String(body.ticket || '');
  if (!ticket) {
    if (tooSlow(elapsed, total)) {
      return { ok: false, status: 400, reason: '单题平均用时过长，数据异常，成绩未收' };
    }
    if (strict) {
      return { ok: false, status: 400, reason: '缺少开局凭证（没通过 /api/ticket 开局），严格模式下不收' };
    }
    return { ok: true, flag: 'no-ticket', reason: '未携带开局凭证' };
  }

  const v = await verifyTicket(env, ticket, level);
  if (!v.ok) return { ok: false, status: 400, reason: v.reason + '，成绩未收' };

  /* 服务端视角的本局用时，和上报的 elapsed 对比 */
  const serverElapsed = Math.round((Date.now() - v.start) / 1000);
  if (Number.isFinite(elapsed) && elapsed > 0) {
    if (serverElapsed + CONFIG.ticketPastTolerance < elapsed) {
      return { ok: false, status: 400, reason: '本局用时与开局凭证对不上（上报 ' + elapsed + ' 秒，实际 ' + serverElapsed + ' 秒）' };
    }
    if (serverElapsed - CONFIG.ticketFutureTolerance > elapsed) {
      return { ok: false, status: 400, reason: '提交时间比开局时间晚太多，成绩未收' };
    }
  }

  if (tooSlow(elapsed, total)) {
    return { ok: false, status: 400, reason: '单题平均用时过长，数据异常，成绩未收' };
  }

  /* 4. 凭证重放 */
  if (env.RANK && v.nonce) {
    const key = 'ac:nonce:' + v.nonce;
    const seen = await env.RANK.get(key);
    if (seen) {
      return { ok: false, status: 409, reason: '这一局的成绩已经提交过了' };
    }
    try {
      await env.RANK.put(key, String(Date.now()), { expirationTtl: CONFIG.nonceTtl });
    } catch (err) { /* 写失败就退化为不防重放，不影响正常成绩 */ }
  }

  return { ok: true, flag: '', reason: '' };
}

/* 汇总：一条记录是否可疑 */
export function isFlagged(round) {
  return !!(round && round.flag);
}