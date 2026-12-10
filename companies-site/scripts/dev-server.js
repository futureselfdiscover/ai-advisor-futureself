// Local preview: node scripts/dev-server.js, then open http://localhost:3000
const http = require('http');
const handler = require('../api/page.js');
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let target = '/api/page';
  const m = u.pathname.match(/^\/companies\/([^/]+)$/);
  if (m) target += '?slug=' + encodeURIComponent(m[1]);
  else if (u.pathname === '/index.json') target += '?view=index';
  else if (u.pathname === '/sitemap.xml') target += '?view=sitemap';
  else if (u.pathname.startsWith('/brand/')) {
    const f = require('path').join(__dirname, '..', 'public', u.pathname);
    if (!require('fs').existsSync(f)) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('Content-Type', 'image/png'); return res.end(require('fs').readFileSync(f));
  }
  else if (u.pathname !== '/') { res.statusCode = 404; return res.end('not found'); }
  req.url = target;
  handler(req, res);
}).listen(process.env.PORT || 3000, () => console.log('http://localhost:' + (process.env.PORT || 3000)));
