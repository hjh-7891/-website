/**
 * 心算挑战 —— 跨设备排行榜接口
 *
 * 路由（文件为 functions/api/[[path]].js，可捕获 /api/* 全部请求）：
 *   GET  /api/rank   取云端排行榜（按昵称累计积分排序）
 *   POST /api/score  提交一轮成绩，返回最新榜单与本局名次
 *   GET  /api/health 自检（KV 是否绑定成功）
 *   GET  /api/admin?key=密码&level=xxx   管理员：读原始成绩记录
 *   POST /api/admin  {key, action:'delete'|'clear', name, ts, level}  管理员：删一条 / 清空
 *
 * 依赖：Pages 项目里绑定一个 KV 命名空间，变量名必须是 RANK（代码读 env.RANK）。
 * 管理员密码读 env.ADMIN_PASS，没配就退回默认值 7891。
 * 存储：单 key `rounds` 存整个成绩数组（最多保留最近 600 轮），结构 [{name,score,correct,total,maxCombo,level,ts}]
 */

import {
  issueTicket, inspectSubmit, normalizeName, nameKey, recordAudit, bumpReputation,
  listBans, ban, unban, getAudit, clearAudit, listPublicBans
} from '../_guard/anti-cheat.js';

const KEY = 'rounds';
const MAX_ROUNDS = 600;
const MAX_NAME = 12;
const MAX_VER = 16;
const DEFAULT_ADMIN_PASS = '7891';
/* 每答对一题固定得分：250 分基准 × 类型比例 80% / 100% / 130% / 170% */
const LEVEL_VALUE = { primary: 200, junior: 250, senior: 325, university: 425 };
const LEVELS = ['primary', 'junior', 'senior', 'university'];
const MAX_COUNT = 2000;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store'
};

function json(body, status) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: JSON_HEADERS });
}
function ok(data) {
  return json({ ok: true, data: data }, 200);
}
function fail(error, status) {
  return json({ ok: false, error: error }, status || 400);
}

function safeString(value, maxLen) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLen);
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

async function readRounds(env) {
  const raw = await env.RANK.get(KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

async function writeRounds(env, list) {
  await env.RANK.put(KEY, JSON.stringify(list));
}

/* 版本号比较：'2.5.0' → [2,5,0]，缺省当 0，排在最后 */
function verParts(v) {
  return String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
}
function verCmp(a, b) {
  const pa = verParts(a);
  const pb = verParts(b);
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/* 按昵称聚合（可限定难度）：先按版本从高到低，同版本再比最高单局 */
function aggregate(rounds, level) {
  const map = new Map();
  rounds.forEach((r) => {
    if (!r || LEVELS.indexOf(r.level) < 0) return;
    if (level && r.level !== level) return;
    const name = safeString(r.name, MAX_NAME);
    if (!name) return;
    if (!map.has(name)) {
      map.set(name, { name: name, score: 0, rounds: 0, best: 0, bestCombo: 0, ver: '', flagged: false, flags: {} });
    }
    const item = map.get(name);
    if (r.flag) {
      item.flagged = true;
      String(r.flag).split(',').forEach((f) => { if (f) item.flags[f] = true; });
    }
    const score = toInt(r && r.score, 0);
    item.score += score;
    item.rounds += 1;
    if (score > item.best) item.best = score;
    const combo = toInt(r && r.maxCombo, 0);
    if (combo > item.bestCombo) item.bestCombo = combo;
    const ver = safeString(r && r.version, MAX_VER);
    if (verCmp(ver, item.ver) > 0) item.ver = ver;
  });
  return Array.from(map.values()).sort((a, b) => {
    const v = verCmp(b.ver, a.ver);
    if (v !== 0) return v;
    if (b.best !== a.best) return b.best - a.best;
    if (b.rounds !== a.rounds) return b.rounds - a.rounds;
    if (b.bestCombo !== a.bestCombo) return b.bestCombo - a.bestCombo;
    return a.name.localeCompare(b.name, 'zh');
  });
}

function rankOf(list, name) {
  const index = list.findIndex((item) => item.name === name);
  return index < 0 ? 0 : index + 1;
}

function adminPass(env) {
  return String(env.ADMIN_PASS || DEFAULT_ADMIN_PASS);
}

function checkAdmin(env, key) {
  return String(key === undefined || key === null ? '' : key) === adminPass(env);
}

/* 原始记录列表：按时间倒序，带序号方便前端定位 */
function rawList(rounds, level) {
  const list = rounds
    .map((r, i) => Object.assign({}, r, { i: i }))
    .filter((r) => (level ? r.level === level : true))
    .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  return list;
}

export async function onRequest(context) {
  const request = context.request;
  const env = context.env || {};
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': url.origin,
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type'
      }
    });
  }

  try {
    if (path === '/api/health') {
      if (!env.RANK) return fail('服务端未绑定 KV 命名空间：变量名必须是 RANK', 500);
      const rounds = await readRounds(env);
      return ok({ kv: 'ok', rounds: rounds.length });
    }

    if (!env.RANK) {
      return fail('服务端未绑定 KV 命名空间：变量名必须是 RANK', 500);
    }

    /* 开局凭证：反作弊插件发的一次性签名票据 */
    if (path === '/api/ticket') {
      if (request.method !== 'GET') return fail('请用 GET 领开局凭证', 405);
      const level = url.searchParams.get('level') || '';
      if (LEVELS.indexOf(level) < 0) return fail('未知难度类型', 400);
      if (String(env.ANTICHEAT || '').toLowerCase() === 'off') {
        return ok({ ticket: '', start: Date.now(), disabled: true });
      }
      const t = await issueTicket(env, level);
      return ok({ ticket: t.ticket, start: t.start });
    }

    /* 作弊公示：不需要密码，只暴露昵称与封禁时间，IP 已打码 */
    if (path === '/api/bans') {
      if (request.method !== 'GET') return fail('请用 GET 取封禁名单', 405);
      const list = await listPublicBans(env);
      return ok({ now: Date.now(), count: list.length, list: list });
    }

    /* 某个昵称的全部游玩记录：只给分数/难度/时间，按分数从高到低 */
    if (path === '/api/player') {
      if (request.method !== 'GET') return fail('请用 GET 查游玩记录', 405);
      const wanted = normalizeName(url.searchParams.get('name'));
      if (!wanted) return fail('请提供昵称', 400);
      const level = url.searchParams.get('level') || '';
      if (level && LEVELS.indexOf(level) < 0) return fail('未知难度类型', 400);
      const rounds = await readRounds(env);
      const key = nameKey(wanted);
      const mine = rounds.filter((r) => r && nameKey(r.name) === key && (!level || r.level === level));
      const list = mine
        .map((r) => ({
          ts: String(r.ts || ''),
          level: r.level,
          score: toInt(r.score, 0),
          correct: toInt(r.correct, 0),
          total: toInt(r.total, 0),
          maxCombo: toInt(r.maxCombo, 0),
          version: safeString(r.version, MAX_VER),
          flag: String(r.flag || '')
        }))
        .sort((a, b) => (b.score - a.score) || String(b.ts).localeCompare(String(a.ts)))
        .slice(0, 300);
      const best = list.length ? list[0].score : 0;
      const sum = list.reduce((acc, r) => acc + r.score, 0);
      return ok({
        name: wanted,
        level: level || 'all',
        rounds: mine.length,
        best: best,
        avg: list.length ? Math.round(sum / list.length) : 0,
        list: list
      });
    }

    if (path === '/api/rank') {
      if (request.method !== 'GET') return fail('请用 GET 取排行榜', 405);
      const level = url.searchParams.get('level') || '';
      if (level && LEVELS.indexOf(level) < 0) return fail('未知难度类型', 400);
      const rounds = await readRounds(env);
      return ok({
        level: level || 'all',
        list: aggregate(rounds, level).slice(0, 20),
        rounds: rounds.length
      });
    }

    if (path === '/api/score') {
      if (request.method !== 'POST') return fail('请用 POST 提交成绩', 405);

      let body = null;
      try {
        body = await request.json();
      } catch (err) {
        return fail('请求体不是合法 JSON', 400);
      }

      const name = normalizeName(body && body.name).slice(0, MAX_NAME);
      const level = LEVELS.indexOf(body && body.level) >= 0 ? body.level : '';
      const correct = toInt(body && body.correct, -1);
      const total = toInt(body && body.total, -1);
      const maxCombo = toInt(body && body.maxCombo, -1);
      const score = toInt(body && body.score, -1);
      const version = safeString(body && body.version, MAX_VER).replace(/^v/i, '').replace(/[^0-9.]/g, '');

      if (!name) return fail('请填写昵称', 400);
      if (!level) return fail('未知难度类型', 400);
      if (correct < 0 || correct > MAX_COUNT) return fail('答对题数超出范围', 400);
      if (total < correct || total > MAX_COUNT) return fail('总题数不合法', 400);
      if (maxCombo < 0 || maxCombo > MAX_COUNT) return fail('连击数超出范围', 400);
      /* 每题分值固定，总分必须正好等于「答对数 × 该类型的每题分值」 */
      const expected = correct * LEVEL_VALUE[level];
      if (score !== expected) return fail('分数与答对数不符（每题 ' + LEVEL_VALUE[level] + ' 分）', 400);

      /* 反作弊插件：封禁、速度、错题额度、频率、开局凭证、答题轨迹 */
      const elapsed = toInt(body && body.elapsed, -1);
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const guard = await inspectSubmit(env, {
        name: name, level: level, correct: correct, total: total,
        score: score, elapsed: elapsed, ticket: body && body.ticket,
        trace: body && body.trace
      }, { ip: ip });
      if (!guard.ok) {
        await recordAudit(env, {
          name: name, ip: ip, level: level, kind: guard.kind || 'block',
          reason: guard.reason, score: score, correct: correct
        });
        await bumpReputation(env, name.toLowerCase());
        return fail(guard.reason, guard.status || 400);
      }

      const rounds = await readRounds(env);
      rounds.push({
        name: name,
        score: score,
        correct: correct,
        total: total,
        maxCombo: maxCombo,
        level: level,
        version: version || '0.0.0',
        elapsed: elapsed,
        flag: (guard.flags || []).join(','),
        ts: new Date().toISOString()
      });

      const trimmed = rounds.length > MAX_ROUNDS ? rounds.slice(rounds.length - MAX_ROUNDS) : rounds;
      await writeRounds(env, trimmed);

      const list = aggregate(trimmed, level).slice(0, 20);
      return ok({ rank: rankOf(list, name), level: level, list: list, saved: true });
    }

    if (path === '/api/admin') {
      if (request.method === 'GET') {
        if (!checkAdmin(env, url.searchParams.get('key'))) return fail('管理员密码不正确', 401);

        /* 反作弊面板的数据入口 */
        const view = url.searchParams.get('view') || '';
        if (view === 'bans') return ok({ view: 'bans', list: await listBans(env) });
        if (view === 'audit') return ok({ view: 'audit', list: await getAudit(env, toInt(url.searchParams.get('limit'), 50)) });

        const level = url.searchParams.get('level') || '';
        if (level && LEVELS.indexOf(level) < 0) return fail('未知难度类型', 400);
        const rounds = await readRounds(env);
        return ok({
          level: level || 'all',
          total: rounds.length,
          list: rawList(rounds, level)
        });
      }

      if (request.method !== 'POST') return fail('请用 GET 或 POST 访问管理接口', 405);

      let body = null;
      try {
        body = await request.json();
      } catch (err) {
        return fail('请求体不是合法 JSON', 400);
      }

      if (!checkAdmin(env, body && body.key)) return fail('管理员密码不正确', 401);

      const action = String((body && body.action) || '');
      const rounds = await readRounds(env);

      if (action === 'delete') {
        const name = safeString(body && body.name, MAX_NAME);
        const ts = String((body && body.ts) || '');
        const target = rounds.findIndex((r) => r && r.name === name && String(r.ts) === ts);
        if (target < 0) return fail('没有找到这条记录，可能已被删掉', 404);
        const removed = rounds.splice(target, 1)[0];
        await writeRounds(env, rounds);
        return ok({ deleted: removed, left: rounds.length });
      }

      if (action === 'clear') {
        const level = String((body && body.level) || '');
        if (level && LEVELS.indexOf(level) < 0) return fail('未知难度类型', 400);
        const kept = level ? rounds.filter((r) => !r || r.level !== level) : [];
        await writeRounds(env, kept);
        return ok({ cleared: rounds.length - kept.length, left: kept.length });
      }

      /* ---- 反作弊相关操作 ---- */

      if (action === 'ban') {
        const r = await ban(env, String(body.type || 'name'), body.value, body.reason, toInt(body.ttl, 0));
        if (!r.ok) return fail(r.reason, 400);
        return ok(r);
      }

      if (action === 'unban') {
        const r = await unban(env, String(body.type || 'name'), body.value);
        return ok(r);
      }

      if (action === 'clearFlags') {
        /* 把指定昵称（不填则全部）的可疑标记清掉 */
        const target = body && body.name ? normalizeName(body.name) : '';
        let n = 0;
        rounds.forEach((r) => {
          if (!r || !r.flag) return;
          if (target && r.name !== target) return;
          delete r.flag;
          n += 1;
        });
        await writeRounds(env, rounds);
        return ok({ cleared: n });
      }

      if (action === 'banSuspicious') {
        /* 一键封禁所有带可疑标记的昵称 */
        const names = [...new Set(rounds.filter((r) => r && r.flag).map((r) => r.name))].filter(Boolean);
        for (const n of names) await ban(env, 'name', n, '榜单可疑成绩', 0);
        return ok({ banned: names, total: names.length });
      }

      if (action === 'clearAudit') {
        await clearAudit(env);
        return ok({ cleared: true });
      }

      return fail('未知操作：' + (action || '(空)'), 400);
    }

    return fail('接口不存在', 404);
  } catch (err) {
    return fail('服务端异常：' + String(err && err.message ? err.message : err), 500);
  }
}
