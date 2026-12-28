import { createServer } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import worker from './src/worker.js';

const url = file => new URL(file, import.meta.url);
if (existsSync(url('./.dev.vars'))) process.loadEnvFile(fileURLToPath(url('./.dev.vars')));
mkdirSync(url('./.local/'), { recursive: true });
const sqlite = new DatabaseSync(url('./.local/smart-trip.sqlite'));
sqlite.exec('PRAGMA journal_mode=WAL;');
for (const name of readdirSync(url('./migrations/')).filter(name => name.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(url('./migrations/' + name), 'utf8'));
}

const DB = {
  prepare(sql) {
    const stmt = sqlite.prepare(sql);
    return {
      bind(...values) {
        return {
          async first() { return stmt.get(...values) ?? null; },
          async all() { return { results: stmt.all(...values) }; },
          async run() { return stmt.run(...values); },
        };
      },
    };
  },
};
const port = Number(process.env.SMART_TRIP_PORT || 8787);
const origin = 'http://127.0.0.1:' + port;
const resources = {
  '/app.js': ['../app.js', 'text/javascript; charset=utf-8'],
  '/voice.js': ['../voice.js', 'text/javascript; charset=utf-8'],
  '/line-reminders.js': ['../line-reminders.js', 'text/javascript; charset=utf-8'],
  '/guidance.js': ['../guidance.js', 'text/javascript; charset=utf-8'],
  '/navigation.js': ['../navigation.js', 'text/javascript; charset=utf-8'],
  '/regional-nav.js': ['../regional-nav.js', 'text/javascript; charset=utf-8'],
  '/route-steps.js': ['../route-steps.js', 'text/javascript; charset=utf-8'],
  '/overlays.js': ['../overlays.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['../icons.js', 'text/javascript; charset=utf-8'],
  '/services.js': ['../services.js', 'text/javascript; charset=utf-8'],
  '/basemap.js': ['../basemap.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['../style.css', 'text/css; charset=utf-8'],
  '/mark.svg': ['../mark.svg', 'image/svg+xml; charset=utf-8'],
  '/images/credits.json': ['../images/credits.json', 'application/json; charset=utf-8'],
  '/leaflet/leaflet.css': ['../leaflet/leaflet.css', 'text/css; charset=utf-8'],
  '/leaflet/leaflet.js': ['../leaflet/leaflet.js', 'text/javascript; charset=utf-8'],
  ...Object.fromEntries(readdirSync(url('../images/')).filter(name => /^[a-z0-9]+[.]jpg$/i.test(name))
    .map(name => ['/images/' + name, ['../images/' + name, 'image/jpeg']])),
  '/': ['../index.html', 'text/html; charset=utf-8'],
  '/index.html': ['../index.html', 'text/html; charset=utf-8'],
  '/route-traffic.json': ['../route-traffic.json', 'application/json; charset=utf-8'],
  '/route-traffic-match.mjs': ['../route-traffic-match.mjs', 'text/javascript; charset=utf-8'],
  '/route-cameras.json': ['../route-cameras.json', 'application/json; charset=utf-8'],
};

createServer(async (req, res) => {
  try {
    const target = new URL(req.url, origin);
    if (target.pathname.startsWith('/api/')) {
      const init = { method: req.method, headers: req.headers };
      if (!['GET', 'HEAD'].includes(req.method)) {
        init.body = Readable.toWeb(req);
        init.duplex = 'half';
      }
      const response = await worker.fetch(new Request(target, init), { ...process.env, APP_ORIGIN: origin, DB });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const resource = Object.hasOwn(resources, target.pathname) && resources[target.pathname];
    if (!resource || !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(404).end();
      return;
    }
    let body = req.method === 'HEAD' ? null : await readFile(url(resource[0]));
    if (body && resource[1].startsWith('text/html')) {
      body = body.toString('utf8').replace(/<meta name="smart-trip-api" content="[^"]*">/,
        '<meta name="smart-trip-api" content="' + origin + '">');
    }
    res.writeHead(200, { 'Content-Type': resource[1], 'Cache-Control': 'no-store' }).end(body);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('本機服務處理失敗。');
  }
}).listen(port, '127.0.0.1', () => console.log('Smart Trip ' + origin));
