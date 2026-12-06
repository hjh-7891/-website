/* 源码保护打包：把 build/src 下的页面与脚本加密成 public 下的乱码文件
 * 用法：node build-protect.js
 * 说明：可读源码在 build/src/，改代码改那里，再跑本脚本生成 public。
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'build', 'src');
const OUT = path.join(ROOT, 'public');
const KEY = 'xinli-math-2026-protect';

/* ---------- RC4 ---------- */
function rc4(key, buf) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) S[i] = i;
  const k = Buffer.from(key, 'utf8');
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + S[i] + k[i % k.length]) & 255;
    const t = S[i]; S[i] = S[j]; S[j] = t;
  }
  const out = Buffer.alloc(buf.length);
  let i = 0; j = 0;
  for (let n = 0; n < buf.length; n += 1) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    const t = S[i]; S[i] = S[j]; S[j] = t;
    out[n] = buf[n] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}

function pack(text) {
  return rc4(KEY, Buffer.from(text, 'utf8')).toString('base64');
}

/* ---------- 浏览器端解密器（内联到每个页面） ---------- */
const DECODER = `function _d(s){var k=${JSON.stringify(KEY)},S=new Uint8Array(256),i,j=0;for(i=0;i<256;i++)S[i]=i;for(i=0;i<256;i++){j=(j+S[i]+k.charCodeAt(i%k.length))&255;var t=S[i];S[i]=S[j];S[j]=t;}var b=atob(s),o=new Uint8Array(b.length);i=0;j=0;for(var n=0;n<b.length;n++){i=(i+1)&255;j=(j+S[i])&255;var u=S[i];S[i]=S[j];S[j]=u;o[n]=b.charCodeAt(n)^S[(S[i]+S[j])&255];}return new TextDecoder('utf-8').decode(o);}`;

/* ---------- 运行时防查看 ---------- */
const SHIELD = `<script>(function(){document.addEventListener("contextmenu",function(e){e.preventDefault();},false);document.addEventListener("dragstart",function(e){e.preventDefault();},false);document.addEventListener("selectstart",function(e){if(e.target&&/^(INPUT|TEXTAREA)$/.test(e.target.tagName))return;e.preventDefault();},false);document.addEventListener("keydown",function(e){var k=String(e.key||"").toLowerCase(),c=e.ctrlKey||e.metaKey;if(e.key==="F12"||(c&&e.shiftKey&&["i","j","c","k"].indexOf(k)>=0)||(c&&(k==="u"||k==="s"||k==="p"))){e.preventDefault();e.stopPropagation();return false;}},true);})();</script>`;

/* ---------- 压缩：去注释、去行首缩进、合并空行 ---------- */
function squeeze(html) {
  return html
    .replace(/<!--(?!\[if)[\s\S]*?-->/g, '')
    .replace(/^[ \t]+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function titleOf(html) {
  const m = html.match(/<title>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim() : '数学练习挑战';
}

function shell(title, payload) {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + title + '</title>'
    + '<style>html,body{margin:0;height:100%;background:#f7f3ea;color:#4a453d;'
    + 'font:14px/1.6 system-ui,-apple-system,"Microsoft YaHei",sans-serif}'
    + '#b{display:flex;align-items:center;justify-content:center;height:100%}</style>'
    + '</head><body><div id="b">正在载入…</div>'
    + SHIELD
    + '<script>(function(){'
    + DECODER
    + 'function go(){'
    + 'var h=_d("' + payload + '");'
    + 'var doc=new DOMParser().parseFromString(h,"text/html");'
    + 'document.title=doc.title||document.title;'
    + 'var head=document.head;head.innerHTML="";'
    + 'Array.prototype.forEach.call(doc.head.childNodes,function(n){if(n.nodeName==="SCRIPT")return;head.appendChild(document.importNode(n,true));});'
    + 'var body=document.body;body.innerHTML="";'
    + 'Array.prototype.forEach.call(doc.body.attributes,function(a){body.setAttribute(a.name,a.value);});'
    + 'Array.prototype.forEach.call(doc.body.childNodes,function(n){if(n.nodeName==="SCRIPT")return;body.appendChild(document.importNode(n,true));});'
    + 'var list=Array.prototype.slice.call(doc.querySelectorAll("script"));'
    + '(function next(i){'
    + 'if(i>=list.length)return;'
    + 'var old=list[i],s=document.createElement("script");'
    + 'Array.prototype.forEach.call(old.attributes,function(a){s.setAttribute(a.name,a.value);});'
    + 'if(old.src){s.onload=s.onerror=function(){next(i+1);};body.appendChild(s);}'
    + 'else{s.text=old.textContent;body.appendChild(s);next(i+1);}'
    + '})(0);'
    + '}'
    + 'if(document.readyState==="loading")window.addEventListener("DOMContentLoaded",go);else go();'
    + '})();</scr' + 'ipt></body></html>';
}

/* ---------- 处理 ---------- */
const pages = ['math.html', 'index.html', 'info.html', 'admin.html'];
const report = [];

/* 反作弊插件先读出来：页面引用它的地方直接内联，
   这样整页不依赖第二个文件，少传一个文件也不会挂 */
const acSrcRaw = fs.readFileSync(path.join(SRC, 'anti-cheat.js'), 'utf8');

pages.forEach((name) => {
  const src = fs.readFileSync(path.join(SRC, name), 'utf8');
  let body = squeeze(src);
  /* 引用 anti-cheat.js 的标签改成内联 */
  body = body.replace(/<script\s+src="anti-cheat\.js[^"]*"\s*><\/script>/gi,
    function () { return '<script>' + acSrcRaw.replace(/<\/script>/gi, '<\\/script>') + '</script>'; });
  /* 注入防查看脚本（页面自身还没有时） */
  if (body.indexOf('contextmenu') < 0) body = body.replace(/<\/body>/i, SHIELD + '</body>');
  const out = shell(titleOf(src), pack(body));
  fs.writeFileSync(path.join(OUT, name), out, 'utf8');
  report.push([name, src.length, out.length]);
});

/* ---------- 浏览器端反作弊脚本也打包 ---------- */
const acSrc = fs.readFileSync(path.join(SRC, 'anti-cheat.js'), 'utf8');
const acOut = '(function(){' + DECODER
  + 'var s="' + pack(acSrc) + '";(new Function(_d(s)))();})();\n';
fs.writeFileSync(path.join(OUT, 'anti-cheat.js'), acOut, 'utf8');
report.push(['anti-cheat.js', acSrc.length, acOut.length]);

report.forEach((r) => console.log('  ' + r[0].padEnd(16) + String(r[1]).padStart(7) + ' -> ' + String(r[2]).padStart(7)));
console.log('protected: ' + report.length + ' files');