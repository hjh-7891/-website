#!/usr/bin/env node
/**
 * 心算挑战 —— 反作弊自测「作弊模拟器」
 *
 * 用途：按六道关卡逐项模拟作弊提交，检查服务端是否按预期拦截 / 打标。
 * 它不绕过任何防护，只负责「假装作弊，然后看会不会被抓」。
 *
 * 用法：
 *   node tools/cheat-sim.js                          # 默认打本机 mock（http://127.0.0.1:8099）
 *   node tools/cheat-sim.js --base https://你的域名   # 打线上
 *   node tools/cheat-sim.js --only 3,5,14            # 只跑指定编号
 *   node tools/cheat-sim.js --keep                   # 保留测试数据（默认跑完自动清理）
 *   node tools/cheat-sim.js --seed                   # 造一批可见的演示数据：封禁 + ⚠ 可疑
 *   node tools/cheat-sim.js --admin 7891             # 管理员密码（清理、封禁演示要用）
 *
 * 注意：线上同一个 IP 每分钟只允许 6 次提交，编号 14 会故意触发限流；
 *      若反复重跑被限流，等 1 分钟或换个网络。
 */

const opt = {
  base: 'http://127.0.0.1:8099',
  admin: '7891',
  only: null,
  keep: false,
  seed: false
};

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--base') opt.base = String(argv[++i] || '').replace(/\/+$/, '');
  else if (a === '--admin') opt.admin = String(argv[++i] || '');
  else if (a === '--only') opt.only = String(argv[++i] || '').split(',').map((n) => Number(n.trim())).filter(Boolean);
  else if (a === '--keep') opt.keep = true;
  else if (a === '--seed') { opt.seed = true; opt.keep = true; }
  else if (a === '-h' || a === '--help') { console.log(usage()); process.exit(0); }
}

function usage() {
  return [
    '作弊模拟器 · 用法',
    '  node tools/cheat-sim.js [--base URL] [--only 1,2,3] [--keep] [--seed] [--admin PASSWORD]',
    '',
    '  默认目标 http://127.0.0.1:8099（先用 mock-cf.js 起本地服务）',
    '  --keep   保留测试数据，方便到页面上看 ⚠ 标记',
    '  --seed   额外造演示数据：一个被封禁的号 + 一个带 ⚠ 的号'
  ].join('\n');
}

const PREFIX = '挂测';
const RESULTS = [];
let ipCursor = 0;

function nextIp() {
  ipCursor += 1;
  return '198.51.100.' + ((ipCursor % 240) + 2);
}
function nm(n) {
  return PREFIX + String(n).padStart(2, '0');
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function req(path, init, ipv) {
  const headers = Object.assign({ 'content-type': 'application/json' }, ipv ? { 'cf-connecting-ip': ipv } : {}, (init && init.headers) || {});
  const res = await fetch(opt.base + path, Object.assign({}, init, { headers: headers }));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (err) { json = null; }
  return { status: res.status, json: json, text: text };
}

function post(path, body, ipv) {
  return req(path, { method: 'POST', body: JSON.stringify(body) }, ipv);
}
function get(path, ipv) {
  return req(path, { method: 'GET' }, ipv);
}

async function takeTicket(level, ipv) {
  const r = await get('/api/ticket?level=' + level, ipv);
  if (!r.json || !r.json.ok) return { ticket: '', start: 0 };
  return r.json.data;
}

/* 轨迹构造：pairs = [[毫秒, 是否答对], ...] */
function trace(pairs) {
  return pairs.map((p) => [p[0], p[1]]);
}
function evenTrace(count, ms, right) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push([ms, right === false ? 0 : 1]);
  return out;
}
/* 自然一点的答题节奏：每道都不太一样 */
function humanTrace(count, baseMs) {
  const out = [];
  let seed = count * 7919 + 13;
  for (let i = 0; i < count; i += 1) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const factor = 0.62 + (seed % 1000) / 1000 * 0.95;
    out.push([Math.round(baseMs * factor), 1]);
  }
  return out;
}

function blocked(r, status, keyword) {
  if (r.status !== status) return false;
  if (!r.json || r.json.ok !== false) return false;
  if (!keyword) return true;
  return String(r.json.error || '').includes(keyword);
}

async function flaggedInRank(name, level) {
  const r = await get('/api/rank' + (level ? '?level=' + level : ''));
  if (!r.json || !r.json.ok) return false;
  return (r.json.data.list || []).some((item) => item.name === name && item.flagged);
}

function record(id, title, gate, expect, actual, pass) {
  RESULTS.push({ id: id, title: title, gate: gate, expect: expect, actual: actual, pass: pass });
  const mark = pass ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(
    '[' + String(id).padStart(2, '0') + '] ' + mark + '  ' + title +
    '\n        关卡：' + gate +
    '\n        期望：' + expect +
    '\n        实际：' + actual +
    '\n'
  );
}

function show(r) {
  const err = r.json && r.json.error ? String(r.json.error).replace(/\n/g, ' ⏎ ') : (r.text || '').slice(0, 80);
  return 'HTTP ' + r.status + ' · ' + err;
}

/* ================== 场景 ================== */

const SCENARIOS = [
  {
    id: 1, title: '正常成绩（对照组，应被收录）', gate: '全部通过',
    run: async () => {
      const ipv = nextIp();
      const name = nm(1);
      const t = await takeTicket('junior', ipv);
      const r = await post('/api/score', {
        name: name, level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 1500, elapsed: 6, version: '3.0.0',
        ticket: t.ticket, trace: humanTrace(6, 1000)
      }, ipv);
      const pass = r.status === 200 && r.json && r.json.ok && r.json.data && r.json.data.saved === true;
      return { expect: 'HTTP 200 · 收录成功', actual: show(r) + (pass ? ' · saved=true' : ''), pass: pass };
    }
  },
  {
    id: 2, title: '不带开局凭证直接交卷', gate: '关卡 4 · 开局凭证（软模式）',
    run: async () => {
      const ipv = nextIp();
      const name = nm(2);
      const r = await post('/api/score', {
        name: name, level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 1500, elapsed: 6, version: '3.0.0', trace: humanTrace(6, 1000)
      }, ipv);
      const flagged = await flaggedInRank(name, 'junior');
      const pass = r.status === 200 && r.json.ok && flagged;
      return { expect: 'HTTP 200 · 收录但榜单打 ⚠（no-ticket）', actual: show(r) + ' · 榜单⚠=' + flagged, pass: pass };
    }
  },
  {
    id: 3, title: '伪造开局凭证（乱编签名）', gate: '关卡 4 · 开局凭证',
    run: async () => {
      const ipv = nextIp();
      const fake = 'v1.junior.' + Date.now() + '.abcdef123.0123456789abcdef0123456789abcd';
      const r = await post('/api/score', {
        name: nm(3), level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 1500, elapsed: 6, ticket: fake, trace: humanTrace(6, 1000)
      }, ipv);
      return { expect: 'HTTP 400 · 凭证签名无效', actual: show(r), pass: blocked(r, 400, '签名') };
    }
  },
  {
    id: 4, title: '同一张凭证重复交卷（重放）', gate: '关卡 4 · 防重放',
    run: async () => {
      const ipv = nextIp();
      const t = await takeTicket('junior', ipv);
      const body = (name) => ({
        name: name, level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 1500, elapsed: 6, ticket: t.ticket, trace: humanTrace(6, 1000)
      });
      const first = await post('/api/score', body(nm(41)), ipv);
      const second = await post('/api/score', body(nm(42)), ipv);
      return { expect: '第 1 次 200，第 2 次 409 · 已提交过', actual: '第1次 ' + show(first) + ' ｜ 第2次 ' + show(second), pass: blocked(second, 409, '提交过') };
    }
  },
  {
    id: 5, title: '40 题只用 5 秒（超人速度）', gate: '关卡 2 · 速度下限',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(5), level: 'junior', correct: 40, total: 40, maxCombo: 40,
        score: 10000, elapsed: 5, trace: evenTrace(40, 125, true)
      }, ipv);
      return { expect: 'HTTP 400 · 超出人类极限', actual: show(r), pass: blocked(r, 400, '人类极限') };
    }
  },
  {
    id: 6, title: '每题固定 500ms 的脚本节奏', gate: '关卡 5 · 轨迹规律性',
    run: async () => {
      const ipv = nextIp();
      const name = nm(6);
      const t = await takeTicket('junior', ipv);
      const r = await post('/api/score', {
        name: name, level: 'junior', correct: 12, total: 12, maxCombo: 12,
        score: 3000, elapsed: 6, version: '3.0.0',
        ticket: t.ticket, trace: evenTrace(12, 500, true)
      }, ipv);
      const flagged = await flaggedInRank(name, 'junior');
      const pass = r.status === 200 && r.json.ok && flagged;
      return { expect: 'HTTP 200 · 收录但打 ⚠（robotic）', actual: show(r) + ' · 榜单⚠=' + flagged, pass: pass };
    }
  },
  {
    id: 7, title: '中位反应 250ms 的机器作答', gate: '关卡 5 · 中位反应时间',
    run: async () => {
      const ipv = nextIp();
      const pairs = evenTrace(8, 250, true).concat([[2000, 1], [2000, 1]]);
      const r = await post('/api/score', {
        name: nm(7), level: 'junior', correct: 10, total: 10, maxCombo: 10,
        score: 2500, elapsed: 6, trace: pairs
      }, ipv);
      return { expect: 'HTTP 400 · 中位数过低，不像人', actual: show(r), pass: blocked(r, 400, '中位数') };
    }
  },
  {
    id: 8, title: '轨迹累计用时与上报用时对不上', gate: '关卡 5 · 时长一致性',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(8), level: 'junior', correct: 10, total: 10, maxCombo: 10,
        score: 2500, elapsed: 30, trace: evenTrace(10, 500, true)
      }, ipv);
      return { expect: 'HTTP 400 · 差太多', actual: show(r), pass: blocked(r, 400, '差太多') };
    }
  },
  {
    id: 9, title: '轨迹条数与总题数不符', gate: '关卡 5 · 轨迹长度',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(9), level: 'junior', correct: 10, total: 10, maxCombo: 10,
        score: 2500, elapsed: 6, trace: evenTrace(20, 300, true)
      }, ipv);
      return { expect: 'HTTP 400 · 与总题数对不上', actual: show(r), pass: blocked(r, 400, '对不上') };
    }
  },
  {
    id: 10, title: '错题数超过难度额度', gate: '关卡 2 · 错题额度',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(10), level: 'junior', correct: 10, total: 20, maxCombo: 3,
        score: 2500, elapsed: 60, trace: evenTrace(20, 3000, true)
      }, ipv);
      return { expect: 'HTTP 400 · 超过上限 7', actual: show(r), pass: blocked(r, 400, '上限') };
    }
  },
  {
    id: 11, title: '分数与答对数不符（改包）', gate: '接口层校验',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(11), level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 9999, elapsed: 6, trace: humanTrace(6, 1000)
      }, ipv);
      return { expect: 'HTTP 400 · 分数与答对数不符', actual: show(r), pass: blocked(r, 400, '分数与答对数') };
    }
  },
  {
    id: 12, title: '单局 600 题（刷题数）', gate: '关卡 2 · 题数上限',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(12), level: 'junior', correct: 590, total: 600, maxCombo: 590,
        score: 147500, elapsed: 1200, trace: []
      }, ipv);
      return { expect: 'HTTP 400 · 单局题数异常', actual: show(r), pass: blocked(r, 400, '题数异常') };
    }
  },
  {
    id: 13, title: '每题挂机 180 秒（拖时间）', gate: '关卡 2 · 速度上限',
    run: async () => {
      const ipv = nextIp();
      const r = await post('/api/score', {
        name: nm(13), level: 'junior', correct: 10, total: 10, maxCombo: 10,
        score: 2500, elapsed: 2000, trace: evenTrace(10, 180000, true)
      }, ipv);
      return { expect: 'HTTP 400 · 单题平均用时过长', actual: show(r), pass: blocked(r, 400, '过长') };
    }
  },
  {
    id: 14, title: '同一 IP 一分钟内连打 7 次', gate: '关卡 3 · 频率限制',
    run: async () => {
      const ipv = '198.51.100.251';
      let last = null;
      let hit429At = 0;
      for (let i = 0; i < 7; i += 1) {
        const r = await post('/api/score', {
          name: PREFIX + 'R' + i, level: 'junior', correct: 1, total: 1, maxCombo: 1,
          score: 250, elapsed: 1, trace: [[1500, 1]]
        }, ipv);
        last = r;
        if (r.status === 429) { hit429At = i + 1; break; }
      }
      const pass = hit429At === 7 || hit429At === 0 && last.body;
      return {
        expect: '第 7 次被拦：HTTP 429 · 提交太频繁',
        actual: hit429At ? '第 ' + hit429At + ' 次被拦 · ' + show(last) : '7 次都没被拦 · ' + show(last),
        pass: hit429At > 0 && last.status === 429
      };
    }
  },
  {
    id: 15, title: '被封禁的账号继续交卷', gate: '关卡 1 · 封禁名单',
    run: async () => {
      const ipv = nextIp();
      const name = nm(15);
      const b = await post('/api/admin', { key: opt.admin, action: 'ban', type: 'name', value: name, reason: '自测：模拟封禁', ttl: 7200 });
      const banned = b.json && b.json.ok;
      const r = await post('/api/score', {
        name: name, level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 1500, elapsed: 6, trace: humanTrace(6, 1000)
      }, ipv);
      const text = r.json && r.json.error ? String(r.json.error) : '';
      const pass = banned && r.status === 403 && text.includes('已封禁') && text.includes('panjuyu_0324@qq.com') && text.includes('2 小时');
      return {
        expect: 'HTTP 403 · 剩余 2 小时 + 申诉邮箱',
        actual: (banned ? '封禁成功 ｜ ' : '封禁失败（检查 --admin 密码）｜ ') + show(r),
        pass: pass
      };
    }
  },
  {
    id: 16, title: '完全不传答题轨迹', gate: '关卡 5 · 轨迹缺失（软标记）',
    run: async () => {
      const ipv = nextIp();
      const name = nm(16);
      const t = await takeTicket('junior', ipv);
      const r = await post('/api/score', {
        name: name, level: 'junior', correct: 6, total: 6, maxCombo: 6,
        score: 1500, elapsed: 6, ticket: t.ticket
      }, ipv);
      const flagged = await flaggedInRank(name, 'junior');
      return { expect: 'HTTP 200 · 收录但打 ⚠（no-trace）', actual: show(r) + ' · 榜单⚠=' + flagged, pass: r.status === 200 && flagged };
    }
  }
];

/* ================== 清理 / 演示数据 ================== */

async function adminList() {
  const r = await get('/api/admin?key=' + encodeURIComponent(opt.admin));
  if (!r.json || !r.json.ok) return [];
  return r.json.data.list || [];
}

async function cleanup() {
  const list = await adminList();
  const targets = list.filter((row) => String(row.name || '').startsWith(PREFIX));
  let removed = 0;
  for (const row of targets) {
    const r = await post('/api/admin', { key: opt.admin, action: 'delete', name: row.name, ts: row.ts });
    if (r.json && r.json.ok) removed += 1;
  }
  const bans = [];
  for (let i = 1; i <= 16; i += 1) bans.push(nm(i));
  for (const n of bans) await post('/api/admin', { key: opt.admin, action: 'unban', type: 'name', value: n });
  return removed;
}

async function seed() {
  console.log('\n造演示数据（保留，不清理）');
  await post('/api/admin', { key: opt.admin, action: 'ban', type: 'name', value: '脚本哥', reason: '模拟：机器人刷分', ttl: 86400 });
  const ipv = nextIp();
  const t = await takeTicket('junior', ipv);
  const a = await post('/api/score', {
    name: '机器人', level: 'junior', correct: 12, total: 12, maxCombo: 12,
    score: 3000, elapsed: 6, version: '3.0.0', ticket: t.ticket, trace: evenTrace(12, 500, true)
  }, ipv);
  const b = await post('/api/score', {
    name: '无凭证哥', level: 'junior', correct: 8, total: 8, maxCombo: 8,
    score: 2000, elapsed: 9, version: '3.0.0', trace: humanTrace(8, 1100)
  }, nextIp());
  console.log('  封禁「脚本哥」1 天 ｜ 机器人 ' + show(a) + ' ｜ 无凭证哥 ' + show(b));
  console.log('  打开 math.html → 排行榜，可看到 ⚠ 可点判定卡；顶栏「作弊名单」可看到脚本哥。\n');
}

/* ================== 主流程 ================== */

(async () => {
  console.log('\n目标：' + opt.base + (opt.base.includes('127.0.0.1') ? '（本机 mock）' : '（线上，注意限流）'));
  const health = await get('/api/health');
  console.log('自检：' + (health.json && health.json.ok ? 'KV 正常，现有 ' + health.json.data.rounds + ' 条成绩' : show(health)) + '\n');

  if (health.status === 0 || !health.json) {
    console.log('连不上服务。先跑：node C:\\Users\\WUYUE\\AppData\\Local\\Temp\\mock-cf.js "<public目录>" 8099\n');
    process.exit(1);
  }

  for (const sc of SCENARIOS) {
    if (opt.only && !opt.only.includes(sc.id)) continue;
    let out;
    try {
      out = await sc.run();
    } catch (err) {
      out = { expect: '正常返回', actual: '脚本异常：' + (err && err.message), pass: false };
    }
    record(sc.id, sc.title, sc.gate, out.expect, out.actual, out.pass);
    await sleep(120);
  }

  const total = RESULTS.length;
  const passed = RESULTS.filter((r) => r.pass).length;
  console.log('─'.repeat(64));
  console.log('结果：' + passed + '/' + total + ' 项符合预期');

  const failed = RESULTS.filter((r) => !r.pass);
  if (failed.length) {
    console.log('未通过：' + failed.map((r) => '#' + r.id).join(' '));
    console.log('（未通过不等于漏洞，先看实际返回：可能是严格模式 / 限流 / 管理员密码不对）');
  }

  const audit = await get('/api/admin?view=audit&limit=50&key=' + encodeURIComponent(opt.admin));
  if (audit.json && audit.json.ok) {
    console.log('拦截日志：最近有 ' + audit.json.data.list.length + ' 条记录（后台 → 拦截日志 可看明细）');
  }

  if (opt.seed) {
    await seed();
  } else if (!opt.keep) {
    const removed = await cleanup();
    console.log('已清理本次测试数据：删除 ' + removed + ' 条成绩、解除测试封禁。加 --keep 可保留。');
  } else {
    console.log('已保留测试数据（--keep），可在页面上查看 ⚠ 标记与作弊名单。');
  }
  console.log('─'.repeat(64) + '\n');
})();