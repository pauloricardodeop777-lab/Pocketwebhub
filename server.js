'use strict';
/*
 * Pocket Hub – servidor
 * Sem dependências: só precisa do Node 18+.   Uso:  node server.js
 *
 * Variáveis opcionais:
 *   PORT=3000            porta
 *   DATA_DIR=./data      onde as ROMs ficam guardadas
 *   MAX_ROM_MB=512       limite por ROM (upload e link remoto)\n *   MAX_TOTAL_MB=2048    limite total de armazenamento
 *   UPLOADS_PER_HOUR=15  limite de envios por IP por hora
 *   GITHUB_TOKEN, GITHUB_REPO  guarda os dados num repositório privado (ver github-store.js)
 *   TRUST_PROXY=1        use se estiver atrás de nginx/Cloudflare (lê X-Forwarded-For)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const https = require('https');
const dns = require('dns');
const net = require('net');
const store = require('./github-store');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ROM_DIR = path.join(DATA_DIR, 'roms');
const SAVE_DIR = path.join(DATA_DIR, 'saves');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_ROM = (Number(process.env.MAX_ROM_MB) || 512) * 1024 * 1024;
const MAX_TOTAL = (Number(process.env.MAX_TOTAL_MB) || (store.enabled ? 500 : 2048)) * 1024 * 1024;
const UPLOADS_PER_HOUR = Number(process.env.UPLOADS_PER_HOUR) || 15;
const EXTS = { gb: 'GB', gbc: 'GBC', gba: 'GBA', nes: 'Nintendo / NES', a26: '2600', a78: '7800', lnx: 'Lynx' };

fs.mkdirSync(ROM_DIR, { recursive: true });
fs.mkdirSync(SAVE_DIR, { recursive: true });

/* ---------- Índice (guardado em JSON) ---------- */
let index = [];
try { index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); } catch { index = []; }

let saving = Promise.resolve();
function saveIndex() {
  const job = saving.then(async () => {
    const json = JSON.stringify(index);
    if (store.enabled) await store.write('index.json', json);
    const tmp = INDEX_FILE + '.tmp';
    await fs.promises.writeFile(tmp, json);
    await fs.promises.rename(tmp, INDEX_FILE);
  });
  saving = job.catch((e) => console.error('Erro ao salvar índice:', e.message));
  return job; // quem chamou precisa saber se falhou
}

/* Datas e tamanhos dos saves (o GitHub não informa a data do arquivo) */
async function readMeta(owner) {
  const buf = await store.read(`saves/${owner}/meta.json`);
  return buf ? JSON.parse(buf) : {};
}
let metaQueue = Promise.resolve();
function updateMeta(owner, change) {
  const job = metaQueue.then(async () => {
    const meta = await readMeta(owner);
    change(meta);
    await store.write(`saves/${owner}/meta.json`, JSON.stringify(meta));
  });
  metaQueue = job.catch(() => {});
  return job;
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
  const owner = sha(token).slice(0, 32);
  const dir = path.join(SAVE_DIR, owner);
  const slot = parts[3];

  // GET /api/saves/:romId  -> lista de slots
  if (!slot) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Método não permitido.' });
    if (store.enabled) {
      const meta = await readMeta(owner);
      return send(res, 200, Object.entries(meta)
        .filter(([n]) => n.startsWith(romId + '_'))
        .map(([n, v]) => ({ slot: n.slice(romId.length + 1), ...v })));
    }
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
  const remote = `saves/${owner}/${romId}_${slot}.bin`;
  const key = `${romId}_${slot}`;

  if (req.method === 'GET') {
    await store.restore(remote, file);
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
    if (store.enabled) {
      // o limite precisa contar o que está no GitHub, não só o cache local
      const meta = await readMeta(owner);
      if (!meta[key] && Object.keys(meta).length >= MAX_SAVES_PER_OWNER) return send(res, 507, { error: 'Limite de saves atingido.' });
      await store.write(remote, body);
      await updateMeta(owner, (m) => { m[key] = { size: body.length, date: Date.now() }; });
    }
    await fs.promises.writeFile(file, body);
    return send(res, 200, { ok: true, slot, size: body.length, date: Date.now() });
  }

  if (req.method === 'DELETE') {
    if (store.enabled) {
      await store.remove(remote);
      await updateMeta(owner, (m) => { delete m[key]; });
    }
    await fs.promises.unlink(file).catch(() => {});
    return send(res, 200, { ok: true });
  }
  return send(res, 405, { error: 'Método não permitido.' });
}


/* ---------- Abrir por link (baixa o arquivo de outro site, só para jogar) ---------- */
const ALLOW_PRIVATE = !!process.env.ALLOW_PRIVATE_URLS;   // só para testes locais
const httpErr = (status, message) => Object.assign(new Error(message), { status });

function isPrivateIp(ip) {
  if (ALLOW_PRIVATE) return false;
  if (ip.includes(':')) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('::ffff:') || l.startsWith('64:ff9b:') || l.startsWith('2002:')) return true;
    return /^(fc|fd|fe[89ab]|ff)/.test(l);
  }
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}

// Resolve o endereço e recusa redes internas (proteção contra acesso a serviços privados do servidor)
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some((a) => isPrivateIp(a.address))) return cb(httpErr(400, 'Esse endereço não é permitido.'));
    if (options && options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

function fetchRemote(urlStr, hops) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(httpErr(400, 'Link inválido.')); }
    if (!['http:', 'https:'].includes(u.protocol)) return reject(httpErr(400, 'O link precisa começar com http:// ou https://'));
    if (u.username || u.password) return reject(httpErr(400, 'Link inválido.'));
    if (u.port && !['80', '443', '8080', '8443'].includes(u.port)) return reject(httpErr(400, 'Esse endereço não é permitido.'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isPrivateIp(host)) return reject(httpErr(400, 'Esse endereço não é permitido.'));

    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(deadline); fn(v); };
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: 15000, headers: { 'User-Agent': 'PocketHub/1.0', Accept: '*/*' } }, (r) => {
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location) {
        r.resume();
        if (hops >= 5) return finish(reject, httpErr(502, 'Redirecionamentos demais.'));
        let next;
        try { next = new URL(r.headers.location, u).href; } catch { return finish(reject, httpErr(502, 'Link inválido.')); }
        return fetchRemote(next, hops + 1).then((x) => finish(resolve, x), (e) => finish(reject, e));
      }
      if (r.statusCode !== 200) { r.resume(); return finish(reject, httpErr(502, `O site respondeu com erro ${r.statusCode}.`)); }
      const len = Number(r.headers['content-length']);
      if (len > MAX_ROM) { r.resume(); return finish(reject, httpErr(413, `Arquivo grande demais (máx. ${Math.round(MAX_ROM / 1024 / 1024)} MB).`)); }
      const chunks = []; let size = 0;
      r.on('data', (c) => {
        size += c.length;
        if (size > MAX_ROM) { req.destroy(); return finish(reject, httpErr(413, `Arquivo grande demais (máx. ${Math.round(MAX_ROM / 1024 / 1024)} MB).`)); }
        chunks.push(c);
      });
      r.on('end', () => finish(resolve, { buf: Buffer.concat(chunks), headers: r.headers, finalUrl: u.href }));
      r.on('error', () => finish(reject, httpErr(502, 'A conexão caiu durante o download.')));
    });
    const deadline = setTimeout(() => { req.destroy(); finish(reject, httpErr(504, 'O site demorou demais para responder.')); }, 40000);
    req.on('timeout', () => { req.destroy(); finish(reject, httpErr(504, 'O site demorou demais para responder.')); });
    req.on('error', (e) => finish(reject, e.status ? e : httpErr(502, 'Não foi possível baixar esse link.')));
  });
}

const fetchHits = new Map();
function fetchLimited(ip) {
  const now = Date.now();
  const list = (fetchHits.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= 40) { fetchHits.set(ip, list); return true; }
  list.push(now); fetchHits.set(ip, list);
  return false;
}

async function remoteFetch(req, res, url) {
  if (req.method !== 'GET') return send(res, 405, { error: 'Método não permitido.' });
  if (fetchLimited(clientIp(req))) return send(res, 429, { error: 'Muitos downloads por link. Tente de novo mais tarde.' });
  const target = url.searchParams.get('url') || '';
  const extParam = (url.searchParams.get('ext') || '').toLowerCase();
  let r;
  try { r = await fetchRemote(target, 0); }
  catch (e) { return send(res, e.status || 502, { error: e.message || 'Não foi possível baixar esse link.' }); }
  if (/text\/html/i.test(String(r.headers['content-type'] || ''))) {
    return send(res, 415, { error: 'Esse link abre uma página, não o arquivo. Use o link direto de download.' });
  }
  if (r.buf.length < 0x150) return send(res, 400, { error: 'O arquivo baixado é pequeno demais para ser um jogo.' });

  let name = '';
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(r.headers['content-disposition'] || ''));
  if (m) { try { name = decodeURIComponent(m[1]); } catch { name = m[1]; } }
  if (!name) { try { name = decodeURIComponent(new URL(r.finalUrl).pathname.split('/').pop() || ''); } catch {} }
  name = clean(name, 120);
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (!EXTS[ext]) {
    if (!EXTS[extParam]) return send(res, 400, { error: 'Não consegui descobrir o tipo do jogo. Escolha o sistema.' });
    name = (name.replace(/\.[^.]*$/, '') || 'jogo') + '.' + extParam;
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream', 'Content-Length': r.buf.length,
    'X-File-Name': encodeURIComponent(name), 'Cache-Control': 'no-store',
  });
  res.end(r.buf);
}

/* ---------- API ---------- */
async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','roms',id,'file']
  const token = req.headers['x-owner-token'] || '';

  if (parts[1] === 'saves') return saves(req, res, parts, token);
  if (parts[1] === 'fetch') return remoteFetch(req, res, url);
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
    catch (e) { return send(res, e.status || 400, { error: e.status === 413 ? `Arquivo grande demais (máx. ${Math.round(MAX_ROM / 1024 / 1024)} MB).` : 'Falha no envio.' }); }
    if (body.length < 0x150) return send(res, 400, { error: 'Arquivo pequeno demais para ser uma ROM.' });
    if (used + body.length > MAX_TOTAL) return send(res, 507, { error: 'A biblioteca está cheia.' });

    const id = crypto.randomBytes(6).toString('hex');
    await fs.promises.writeFile(path.join(ROM_DIR, id + '.bin'), body);
    if (store.enabled) await store.write(`roms/${id}.bin`, body);
    const meta = { id, name, uploader, fileName, system: EXTS[ext], size: body.length, date: Date.now(), owner: sha(token) };
    index.push(meta);
    try { await saveIndex(); }
    catch (e) { index = index.filter((m) => m !== meta); throw e; }
    return send(res, 201, publicMeta(meta, token));
  }

  const id = parts[2];
  if (!/^[a-f0-9]{12}$/.test(id || '')) return send(res, 404, { error: 'ROM não encontrada.' });
  const meta = index.find((m) => m.id === id);
  if (!meta) return send(res, 404, { error: 'ROM não encontrada.' });

  // GET /api/roms/:id/file
  if (parts[3] === 'file' && req.method === 'GET') {
    const file = path.join(ROM_DIR, id + '.bin');
    if (!(await store.restore(`roms/${id}.bin`, file))) return send(res, 404, { error: 'ROM não encontrada.' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': meta.size, 'Cache-Control': 'public, max-age=31536000, immutable' });
    const s = fs.createReadStream(file);
    s.on('error', () => res.destroy());
    return s.pipe(res);
  }

  // DELETE /api/roms/:id
  if (parts.length === 3 && req.method === 'DELETE') {
    if (!sameHash(meta.owner, sha(token))) return send(res, 403, { error: 'Só quem enviou pode remover.' });
    index = index.filter((m) => m.id !== id);
    try { await saveIndex(); }
    catch (e) { index.push(meta); throw e; }
    if (store.enabled) await store.remove(`roms/${id}.bin`).catch((e) => console.error(e.message));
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

async function start() {
  if (store.enabled) {
    // Se a leitura falhar, não sobe: um índice vazio poderia apagar a biblioteca salva
    const buf = await store.read('index.json');
    index = buf ? JSON.parse(buf) : [];
    console.log(`GitHub conectado: ${index.length} jogo(s) na biblioteca.`);
  }
  server.listen(PORT, () => {
    console.log(`Pocket Hub rodando em http://localhost:${PORT}`);
    console.log(`ROMs guardadas em: ${DATA_DIR}`);
  });
}
start().catch((e) => { console.error('Não foi possível iniciar:', e.message); process.exit(1); });
