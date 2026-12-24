// Mock backend: every request waits as long as its URL asks for.
import http from 'node:http';

const body = JSON.stringify({ message: 'success', content: { items: Array.from({ length: 40 }, (_, id) => ({ id, name: `item ${id}` })) } });
const fresh = () => ({ requests: 0, connections: 0, peak: 0 });
let stats = fresh();
let active = 0;

const server = http.createServer((request, response) => {
  if (request.url === '/stats') {
    response.end(JSON.stringify(stats));
    stats = fresh();
    return;
  }
  stats.requests += 1;
  active += 1;
  stats.peak = Math.max(stats.peak, active);
  request.resume();
  setTimeout(() => {
    active -= 1;
    response.setHeader('content-type', 'application/json');
    response.end(body);
  }, Number(new URL(request.url, 'http://localhost').searchParams.get('ms')));
});
server.on('connection', () => {
  stats.connections += 1;
});
server.keepAliveTimeout = 60_000;
server.listen(0, '127.0.0.1', 4096, () => process.send(server.address().port));
process.on('disconnect', () => process.exit(0));
