'use strict';
/*
 * Baixa o EmulatorJS (só o necessário para GB, GBC, GBA e Atari) para public/emulator/data,
 * para o site não depender do CDN.   Uso:  node setup-emulador.js
 *
 * Se algum arquivo obrigatório falhar, o site continua usando o CDN automaticamente.
 * Alternativa manual: baixe a versão "stable" em https://github.com/EmulatorJS/EmulatorJS/releases,
 * extraia a pasta "data" para public/emulator/data e crie nela um arquivo ready.txt.
 */
const fs = require('fs');
const path = require('path');

const BASE = 'https://cdn.emulatorjs.org/stable/data/';
const OUT = path.join(__dirname, 'public', 'emulator', 'data');

const REQUIRED = [
  'loader.js',
  'emulator.min.js',
  'emulator.min.css',
  'cores/gambatte-wasm.data',\n  'cores/fceumm-wasm.data',  // Nintendo / NES   // Game Boy / Game Boy Color
  'cores/mgba-wasm.data',       // Game Boy Advance
  'cores/stella2014-wasm.data', // Atari 2600
  'cores/prosystem-wasm.data',  // Atari 7800
  'cores/handy-wasm.data',      // Atari Lynx
  'compression/extract7z.js',
  'compression/extractzip.js',
];
const OPTIONAL = [
  'version.json',
  'compression/libunrar.js',
  'compression/libunrar.js.mem',
  'localization/en.json',
  'localization/pt-BR.json',
  'cores/reports/gambatte.json',\n  'cores/reports/fceumm.json',
  'cores/reports/mgba.json',
  'cores/reports/stella2014.json',
  'cores/reports/prosystem.json',
  'cores/reports/handy.json',
];

async function get(rel) {
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    try {
      const r = await fetch(BASE + rel);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      const dest = path.join(OUT, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      return buf.length;
    } catch (e) {
      if (tentativa === 3) throw e;
    }
  }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  try { fs.unlinkSync(path.join(OUT, 'ready.txt')); } catch {}
  let falhou = [];
  for (const rel of REQUIRED) {
    process.stdout.write(`Baixando ${rel} … `);
    try { console.log(Math.round((await get(rel)) / 1024) + ' KB'); }
    catch (e) { console.log('FALHOU (' + e.message + ')'); falhou.push(rel); }
  }
  for (const rel of OPTIONAL) {
    process.stdout.write(`Baixando ${rel} (opcional) … `);
    try { console.log(Math.round((await get(rel)) / 1024) + ' KB'); }
    catch (e) { console.log('não encontrado, seguindo'); }
  }
  if (falhou.length) {
    console.log('\nArquivos obrigatórios que falharam:', falhou.join(', '));
    console.log('O site vai continuar usando o CDN. Veja as instruções no topo deste arquivo.');
    process.exit(1);
  }
  fs.writeFileSync(path.join(OUT, 'ready.txt'), 'ok\n');
  console.log('\nPronto! O emulador agora é servido pelo seu próprio servidor.');
  console.log('Para voltar ao CDN, apague public/emulator/data/ready.txt (ou abra o site com ?cdn=1).');
})();
