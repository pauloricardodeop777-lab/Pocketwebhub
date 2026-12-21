'use strict';
/*
 * Pocket Hub – servidor
 * Sem dependências: só precisa do Node 18+.   Uso:  node server.js
 *
 * Variáveis opcionais:
 *   PORT=3000            porta
 *   DATA_DIR=./data      onde as ROMs ficam guardadas
 *   MAX_TOTAL_MB=2048    limite total de armazenamento
 *   UPLOADS_PER_HOUR=15  limite de envios por IP por hora
 *   TRUST_PROXY=1        use se estiver atrás de nginx/Cloudflare (lê X-Forwarded-For)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ROM_DIR = path.join(DATA_DIR, 'roms');
const SAVE_DIR = path.join(DATA_DIR, 'saves');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_ROM = 32 * 1024 * 1024;
const MAX_TOTAL = (Number(process.env.MAX_TOTAL_MB) || 2048) * 1024 * 1024;
const UPLOADS_PER_HOUR = Number(process.env.UPLOADS_PER_HOUR) || 15;
const EXTS = { gb: 'GB', gbc: 'GBC', gba: 'GBA', nes: 'Nintendo / NES', a26: '2600', a78: '7800', lnx: 'Lynx' };

fs.mkdirSync(ROM_DIR, { recursive: true });
fs.mkdirSync(SAVE_DIR, { recursive: true });

/* ---------- Índice (guardado em JSON) ---------- */
let index = [];
try { index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); } catch { index = []; }

let saving = Promise.resolve();
function saveIndex() {
  saving = saving.then(async () => {
    const tmp = INDEX_FILE + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(index));
    await fs.promises.rename(tmp, INDEX_FILE);
  }).catch((e) => console.error('Erro ao salvar índice:', e));
  return saving;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function sameHash(a, b) {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* ---------- Utilidades ---------- */
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared && declared > limit) { reject(Object.assign(new Error('grande'), { status: 413 })); return; }
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('grande'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= UPLOADS_PER_HOUR) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  return false;
}
setInterval(() => { const now = Date.now(); for (const [ip, l] of hits) if (!l.some((t) => now - t < 3600000)) hits.delete(ip); }, 600000).unref();

function clientIp(req) {
  if (process.env.TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'x';
}

const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const header = (req, k) => { try { return decodeURIComponent(req.headers[k] || ''); } catch { return ''; } };
const publicMeta = (m, token) => ({
  id: m.id, name: m.name, uploader: m.uploader, fileName: m.fileName,
  system: m.system, size: m.size, date: m.date,
  mine: !!token && sameHash(m.owner, sha(token)),
});


/* ---------- Saves (ligados ao código anônimo de cada pessoa) ---------- */
const MAX_SAVE = 8 * 1024 * 1024;
const MAX_SAVES_PER_OWNER = 80;
const SLOTS = new Set(['1', '2', '3', 'sram']);   // 1-3: estados · sram: save do jogo (bateria)
const saveHits = new Map();
function savesLimited(ip) {
  const now = Date.now();
  const list = (saveHits.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= 240) { saveHits.set(ip, list); return true; }
  list.push(now); saveHits.set(ip, list);
  return false;
}

async function saves(req, res, parts, token) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return send(res, 400, { error: 'Código inválido.' });
  const romId = parts[2];
  if (!/^[a-f0-9]{12}$/.test(romId || '') || !index.some((m) => m.id === romId)) return send(res, 404, { error: 'ROM não encontrada.' });
  const dir = path.join(SAVE_DIR, sha(token).slice(0, 32));
  const slot = parts[3];

  // GET /api/saves/:romId  -> lista de slots
  if (!slot) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Método não permitido.' });
    let names = [];
    try { names = await fs.promises.readdir(dir); } catch {}
    const out = [];
    for (const n of names) {
      const m = /^([a-f0-9]{12})_(1|2|3|sram)\.bin$/.exec(n);
      if (!m || m[1] !== romId) continue;
      const st = await fs.promises.stat(path.join(dir, n)).catch(() => null);
      if (st) out.push({ slot: m[2], size: st.size, date: st.mtimeMs });
    }
    return send(res, 200, out);
  }

  if (!SLOTS.has(slot) || parts.length > 4) return send(res, 404, { error: 'Slot inválido.' });
  const file = path.join(dir, `${romId}_${slot}.bin`);

  if (req.method === 'GET') {
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st) return send(res, 404, { error: 'Slot vazio.' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    const s = fs.createReadStream(file);
    s.on('error', () => res.destroy());
    return s.pipe(res);
  }

  if (req.method === 'PUT') {
    if (savesLimited(clientIp(req))) return send(res, 429, { error: 'Muitas gravações. Tente de novo mais tarde.' });
    let body;
    try { body = await readBody(req, MAX_SAVE); }
    catch (e) { return send(res, e.status || 400, { error: e.status === 413 ? 'Save grande demais.' : 'Falha no envio.' }); }
    if (!body.length) return send(res, 400, { error: 'Save vazio.' });
    await fs.promises.mkdir(dir, { recursive: true });
    const exists = await fs.promises.stat(file).then(() => true, () => false);
    if (!exists && (await fs.promises.readdir(dir)).length >= MAX_SAVES_PER_OWNER) return send(res, 507, { error: 'Limite de saves atingido.' });
    await fs.promises.writeFile(file, body);
    return send(res, 200, { ok: true, slot, size: body.length, date: Date.now() });
  }

  if (req.method === 'DELETE') {
    await fs.promises.unlink(file).catch(() => {});
    return send(res, 200, { ok: true });
  }
  return send(res, 405, { error: 'Método não permitido.' });
}

/* ---------- API ---------- */
async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','roms',id,'file']
  const token = req.headers['x-owner-token'] || '';

  if (parts[1] === 'saves') return saves(req, res, parts, token);
  if (parts[1] === 'health') return send(res, 200, { ok: true, roms: index.length });
  if (parts[1] !== 'roms') return send(res, 404, { error: 'Rota não encontrada.' });

  // GET /api/roms
  if (parts.length === 2 && req.method === 'GET') {
    return send(res, 200, [...index].sort((a, b) => b.date - a.date).map((m) => publicMeta(m, token)));
  }

  // POST /api/roms  (corpo = bytes da ROM)
  if (parts.length === 2 && req.method === 'POST') {
    if (rateLimited(clientIp(req))) return send(res, 429, { error: 'Muitos envios. Tente de novo mais tarde.' });
    const fileName = clean(header(req, 'x-filename'), 120);
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    const name = clean(header(req, 'x-rom-name'), 60);
    const uploader = clean(header(req, 'x-uploader'), 24) || 'anônimo';
    if (!EXTS[ext]) return send(res, 400, { error: 'Formato inválido. Use .gb, .gbc, .gba, .a26, .a78, .lnx ou .nes.' });
    if (!name) return send(res, 400, { error: 'Dê um nome ao jogo.' });
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return send(res, 400, { error: 'Token inválido.' });

    const used = index.reduce((n, m) => n + m.size, 0);
    let body;
    try { body = await readBody(req, MAX_ROM); }
    catch (e) { return send(res, e.status || 400, { error: e.status === 413 ? 'Arquivo grande demais (máx. 32 MB).' : 'Falha no envio.' }); }
    if (body.length < 0x150) return send(res, 400, { error: 'Arquivo pequeno demais para ser uma ROM.' });
    if (used + body.length > MAX_TOTAL) return send(res, 507, { error: 'A biblioteca está cheia.' });

    const id = crypto.randomBytes(6).toString('hex');
    await fs.promises.writeFile(path.join(ROM_DIR, id + '.bin'), body);
    const meta = { id, name, uploader, fileName, system: EXTS[ext], size: body.length, date: Date.now(), owner: sha(token) };
    index.push(meta);
    await saveIndex();
    return send(res, 201, publicMeta(meta, token));
  }

  const id = parts[2];
  if (!/^[a-f0-9]{12}$/.test(id || '')) return send(res, 404, { error: 'ROM não encontrada.' });
  const meta = index.find((m) => m.id === id);
  if (!meta) return send(res, 404, { error: 'ROM não encontrada.' });

  // GET /api/roms/:id/file
  if (parts[3] === 'file' && req.method === 'GET') {
    const file = path.join(ROM_DIR, id + '.bin');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': meta.size, 'Cache-Control': 'public, max-age=31536000, immutable' });
    const s = fs.createReadStream(file);
    s.on('error', () => res.destroy());
    return s.pipe(res);
  }

  // DELETE /api/roms/:id
  if (parts.length === 3 && req.method === 'DELETE') {
    if (!sameHash(meta.owner, sha(token))) return send(res, 403, { error: 'Só quem enviou pode remover.' });
    index = index.filter((m) => m.id !== id);
    await saveIndex();
    await fs.promises.unlink(path.join(ROM_DIR, id + '.bin')).catch(() => {});
    return send(res, 200, { ok: true });
  }

  return send(res, 405, { error: 'Método não permitido.' });
}

/* ---------- Arquivos estáticos ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.data': 'application/octet-stream',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.7z': 'application/x-7z-compressed', '.zip': 'application/zip', '.mem': 'application/octet-stream',
};

function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel.includes('\0')) { res.writeHead(400); return res.end(); }
  let file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Proibido'); }
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) { file = path.join(file, 'index.html'); return fs.stat(file, (e2, s2) => (e2 ? notFound(res) : stream(req, res, file, s2, rel))); }
    if (err) return notFound(res);
    stream(req, res, file, st, rel);
  });
}
function notFound(res) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Não encontrado'); }
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
function stream(req, res, file, st, rel) {
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const cache = rel.startsWith('/emulator/') ? 'public, max-age=604800' : 'no-cache';
  const gzip = req.method === 'GET' && COMPRESSIBLE.has(ext) && st.size > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const headers = { 'Content-Type': type, 'Cache-Control': cache, Vary: 'Accept-Encoding' };
  if (gzip) headers['Content-Encoding'] = 'gzip'; else headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  const s = fs.createReadStream(file);
  s.on('error', () => res.destroy());
  if (gzip) s.pipe(zlib.createGzip({ level: 6 })).pipe(res); else s.pipe(res);
}

/* ---------- Servidor ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Erro interno.' }); else res.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`Pocket Hub rodando em http://localhost:${PORT}`);
  console.log(`ROMs guardadas em: ${DATA_DIR}`);
});
