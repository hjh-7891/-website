/* 明文构建：把 build/src 下的页面与脚本原样复制到 public
 * 用法：node build.js
 * 说明：已取消源码保护（不再加密、不再屏蔽右键 / F12），
 *       public 下就是可直接阅读、可直接改的源码。
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'build', 'src');
const OUT = path.join(ROOT, 'public');

const FILES = ['math.html', 'index.html', 'info.html', 'admin.html', 'anti-cheat.js'];
const report = [];

/* 统一写 UTF-8 带 BOM：记事本、旧编辑器打开也不会乱码 */
function writeBom(file, text) {
  fs.writeFileSync(file, '\uFEFF' + text, 'utf8');
}

FILES.forEach((name) => {
  const from = path.join(SRC, name);
  const to = path.join(OUT, name);
  const text = fs.readFileSync(from, 'utf8').replace(/^\uFEFF/, '');
  writeBom(to, text);
  report.push([name, text.length]);
});

/* _headers 一起同步（charset 与安全响应头另行维护在 src 里没有，直接保留 public 现状） */
report.forEach((r) => console.log('  ' + r[0].padEnd(16) + String(r[1]).padStart(7) + ' 字符'));
console.log('done: ' + report.length + ' files（明文，无加密）');