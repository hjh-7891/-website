/**
 * 心算挑战 —— 反作弊插件（浏览器端）
 *
 * 只做两件事：
 *   1. 开打前向 /api/ticket 领一张带签名的开局凭证（难度 + 服务端开始时间 + 一次性 nonce）；
 *   2. 结算提交时把凭证和本局实际用时一起带上。
 *
 * 真正的判定全在服务端 functions/_guard/anti-cheat.js，前端改不了规则。
 * 领不到凭证也不影响玩：成绩照常提交，只是会被打上可疑标记。
 *
 * 关闭方式：body 上加 data-anticheat="off"，或在 math.html 里把 ANTI_CHEAT_ENABLED 设为 false。
 */
(function (global) {
  'use strict';

  var VERSION = '1.0.0';
  var enabled = true;
  var ticket = '';
  var level = '';
  var startAt = 0;
  var pending = null;

  function disabled() {
    if (document.body && document.body.getAttribute('data-anticheat') === 'off') return true;
    return !enabled;
  }

  /* 用 fetch 领凭证，4 秒超时，失败静默降级 */
  function fetchTicket(lv) {
    if (disabled()) return Promise.resolve('');
    if (!/^https?:$/.test(global.location.protocol)) return Promise.resolve('');

    var url = '/api/ticket?level=' + encodeURIComponent(lv) + '&t=' + Date.now();
    var timer = null;

    return new Promise(function (resolve) {
      var done = false;
      function finish(v) { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(v); }
      timer = setTimeout(function () { finish(''); }, 4000);

      fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' })
        .then(function (res) { return res.json(); })
        .then(function (body) {
          finish(body && body.ok && body.data && body.data.ticket ? String(body.data.ticket) : '');
        })
        .catch(function () { finish(''); });
    });
  }

  var AntiCheat = {
    version: VERSION,

    /* 开局：领凭证。重复调用以最后一次为准，旧凭证自然作废 */
    begin: function (lv) {
      level = lv;
      ticket = '';
      startAt = Date.now();
      pending = fetchTicket(lv).then(function (t) {
        if (level === lv) ticket = t;
        return t;
      });
      return pending;
    },

    /* 结算：等凭证就绪（最多 1.5 秒），返回要合并进提交体里的字段 */
    fields: function (lv, elapsedSec) {
      var wait = pending || Promise.resolve('');
      return Promise.race([
        wait,
        new Promise(function (r) { setTimeout(r, 1500); })
      ]).then(function () {
        return {
          ticket: level === lv ? ticket : '',
          elapsed: Math.max(0, Math.round(Number(elapsedSec) || 0)),
          ac: VERSION
        };
      });
    },

    /* 给「再来一轮」用：清掉上一局的凭证，等新的一局 begin */
    reset: function () {
      ticket = '';
      startAt = 0;
    },

    hasTicket: function () { return !!ticket; },
    setEnabled: function (on) { enabled = !!on; }
  };

  global.AntiCheat = AntiCheat;
})(window);