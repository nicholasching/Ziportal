import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import markRunning from './running.cjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/notes.js', ['notes.js', 'text/javascript']],
]);
const release = markRunning();
const server = createServer((request, response) => {
  const host = '127.0.0.1:' + request.socket.localPort;
  if (
    request.headers.host !== host ||
    (request.headers.origin && request.headers.origin !== 'http://' + host) ||
    request.headers['sec-fetch-site'] === 'cross-site'
  ) {
    return response.writeHead(403).end();
  }
  if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  const asset = assets.get(request.url.split('?')[0]);
  if (!asset) return response.writeHead(404).end();
  const [file, mime] = asset;
  try {
    const bytes = readFileSync(new URL('./renderer/' + file, import.meta.url));
    response.writeHead(200, {
      'Content-Type': mime + '; charset=utf-8',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch {
    response.writeHead(500).end();
  }
});

let closing = false;
function stop() {
  if (closing) return;
  closing = true;
  process.stdin.pause();
  server.close(() => release());
  server.closeAllConnections();
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
process.stdin.setEncoding('utf8').on('data', (value) => {
  if (value.trim().toLowerCase() === 'q') stop();
});
server.listen(0, '127.0.0.1', () => {
  console.log('Atlas: http://127.0.0.1:' + server.address().port + '/');
  console.log('Press Ctrl+C or enter q to stop.');
});
