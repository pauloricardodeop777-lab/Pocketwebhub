'use strict';
/*
 * Cópia permanente dos dados num repositório PRIVADO do GitHub.
 * Ativa somente quando GITHUB_TOKEN e GITHUB_REPO existem.
 *   GITHUB_REPO=usuario/repositorio    GITHUB_TOKEN=...    GITHUB_BRANCH=main (opcional)
 * O disco local vira só um cache.
 */
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPO;
const BRANCH = process.env.GITHUB_BRANCH;
const API = process.env.GITHUB_API || 'https://api.github.com'; // trocado só em testes
const enabled = !!(TOKEN && REPO);
if (!enabled && (TOKEN || REPO)) throw new Error('Defina GITHUB_TOKEN e GITHUB_REPO juntos.');

function call(method, rel, { accept = 'application/vnd.github+json', body } = {}) {
  const ref = method === 'GET' && BRANCH ? '?ref=' + encodeURIComponent(BRANCH) : '';
  return fetch(`${API}/repos/${REPO}/contents/${rel}${ref}`, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, Accept: accept, 'User-Agent': 'PocketHub/1.0' },
    body: body && JSON.stringify({ ...body, branch: BRANCH }),
    signal: AbortSignal.timeout(120000),
  });
}
const fail = (r, what) => new Error(`GitHub respondeu ${r.status} ao ${what}`);

// Uma gravação por vez: commits simultâneos no mesmo branch dão conflito
let queue = Promise.resolve();
const serial = (job) => { const p = queue.then(job); queue = p.catch(() => {}); return p; };

/** Conteúdo do arquivo, ou null se não existir */
async function read(rel) {
  const r = await call('GET', rel, { accept: 'application/vnd.github.raw+json' });
  if (r.status === 404) return null;
  if (!r.ok) throw fail(r, 'ler ' + rel);
  return Buffer.from(await r.arrayBuffer());
}

async function shaOf(rel) {
  const r = await call('GET', rel, { accept: 'application/vnd.github.object+json' });
  if (r.status === 404) return undefined;
  if (!r.ok) throw fail(r, 'consultar ' + rel);
  return (await r.json()).sha;
}

const write = (rel, data) => serial(async () => {
  for (let i = 1; ; i++) {
    const r = await call('PUT', rel, { body: { message: 'salvar ' + rel, content: Buffer.from(data).toString('base64'), sha: await shaOf(rel) } });
    if (r.ok) return;
    if (i === 3 || ![409, 422].includes(r.status)) throw fail(r, 'gravar ' + rel);
  }
});

const remove = (rel) => serial(async () => {
  const sha = await shaOf(rel);
  if (!sha) return;
  const r = await call('DELETE', rel, { body: { message: 'remover ' + rel, sha } });
  if (!r.ok) throw fail(r, 'remover ' + rel);
});

/** Garante que o arquivo está no disco local */
async function restore(rel, dest) {
  if (await fs.promises.stat(dest).then(() => true, () => false)) return true;
  if (!enabled) return false;
  const data = await read(rel);
  if (!data) return false;
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.writeFile(dest + '.tmp', data);
  await fs.promises.rename(dest + '.tmp', dest);
  return true;
}

module.exports = { enabled, read, write, remove, restore };
