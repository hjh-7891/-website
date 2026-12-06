/* 本地模拟 Cloudflare Pages：静态文件 + functions 路由（内存 KV） */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const pubDir = process.argv[2];
const port = Number(process.argv[3] || 8099);
const root = path.dirname(pubDir);
const src = path.join(root, 'functions');

const tmp = path.join(os.tmpdir(), 'mock-cf-fn');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(path.join(tmp, 'api'), { recursive: true });
fs.mkdirSync(path.join(tmp, '_guard'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'api', 'index.mjs'), fs.readFileSync(path.join(src, 'api', '[[path]].js'), 'utf8'));
fs.writeFileSync(path.join(tmp, '_guard', 'anti-cheat.js'), fs.readFileSync(path.join(src, '_guard', 'anti-cheat.js'), 'utf8'));

const kv = new Map();
const env = {
  RANK: {
    get: async (k) => (kv.has(k) ? kv.get(k) : null),
    put: async (k, v) => { kv.set(k, v); }
  }
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

(async () => {
  const { onRequest } = await import('file://' + path.join(tmp, 'api', 'index.mjs').replace(/\\/g, '/'));

  http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:' + port);

    if (url.pathname.startsWith('/api/')) {
      const body = await new Promise((r) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => r(Buffer.concat(chunks).toString('utf8')));
      });
      const request = new Request('http://127.0.0.1:' + port + req.url, {
        method: req.method,
        headers: Object.assign({ 'content-type': 'application/json', 'cf-connecting-ip': req.socket.remoteAddress }, req.headers),
        body: req.method === 'POST' ? body : undefined
      });
      try {
        const out = await onRequest({ request, env });
        res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(await out.text());
      } catch (e) {
        res.writeHead(500); res.end(JSON.stringify({ ok: false, error: String(e && e.message) }));
      }
      return;
    }

    let file = path.join(pubDir, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  }).listen(port, () => console.log('mock cf on ' + port));
})();