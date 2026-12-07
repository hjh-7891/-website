/**
 * 心算挑战 —— 反作弊插件（浏览器端 · 完整版）
 *
 * 职责只有三件，判定全在服务端 functions/_guard/anti-cheat.js：
 *   1. 开打前领一张 HMAC 签名的开局凭证（难度 + 服务端开始时间 + 一次性 nonce）
 *   2. 逐题记录答题轨迹：每题用时 + 是否答对，结算时一起上交
 *   3. 结算时把凭证、用时、轨迹打包交给页面提交
 *
 * 领不到凭证、记不到轨迹都不影响玩：成绩照常提交，只是会被打上可疑标记。
 * 关闭：body 上加 data-anticheat="off"，或 AntiCheat.setEnabled(false)。
 */
(function (global) {
  'use strict';

  var VERSION = '2.0.0';
  var MAX_TRACE = 520;
  var enabled = true;
  var ticket = '';
  var level = '';
  var startAt = 0;
  var qStart = 0;
  var trace = [];
  var pending = null;

  function disabled() {
    if (document.body && document.body.getAttribute('data-anticheat') === 'off') return true;
    return !enabled;
  }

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

    /* 开局：重置轨迹、领凭证 */
    begin: function (lv) {
      level = lv;
      ticket = '';
      trace = [];
      qStart = 0;
      startAt = Date.now();
      pending = fetchTicket(lv).then(function (t) {
        if (level === lv) ticket = t;
        return t;
      });
      return pending;
    },

    /* 每道题出现时调用，作为这道题的计时起点 */
    markQuestion: function () {
      qStart = Date.now();
    },

    /* 每道题判定后调用：ok 为是否答对（超时传 false） */
    tick: function (ok) {
      if (!qStart) return;
      var ms = Date.now() - qStart;
      qStart = 0;
      if (ms < 0) ms = 0;
      if (trace.length >= MAX_TRACE) return;
      trace.push([ms, ok ? 1 : 0]);
    },

    /* 结算：等凭证就绪（最多 1.5 秒），返回要合并进提交体的字段 */
    fields: function (lv, elapsedSec) {
      var wait = pending || Promise.resolve('');
      return Promise.race([
        wait,
        new Promise(function (r) { setTimeout(r, 1500); })
      ]).then(function () {
        return {
          ticket: level === lv ? ticket : '',
          elapsed: Math.max(0, Math.round(Number(elapsedSec) || 0)),
          trace: trace.slice(),
          ac: VERSION
        };
      });
    },

    /* 给「再来一轮」用 */
    reset: function () {
      ticket = '';
      startAt = 0;
      qStart = 0;
      trace = [];
    },

    hasTicket: function () { return !!ticket; },
    traceLength: function () { return trace.length; },
    setEnabled: function (on) { enabled = !!on; }
  };

  global.AntiCheat = AntiCheat;
})(window);