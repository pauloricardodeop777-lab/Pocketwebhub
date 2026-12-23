# Pocket Hub

Site com duas telas: Emulador e Loja de jogos. A loja tem filtros por console.

Site para jogar Game Boy, Game Boy Color, Game Boy Advance e Atari (2600, 7800 e Lynx) no navegador,
com biblioteca de ROMs guardada no seu servidor.

## Como rodar (precisa do Node 18 ou mais novo)

    npm run emulador     # opcional: baixa o emulador para o seu servidor
    npm start            # abre em http://localhost:3000

Sem rodar `npm run emulador`, o site usa o emulador do CDN do EmulatorJS (precisa de internet).
Não precisa de `npm install`: o servidor não tem dependências.

## Controles

- **Tela (celular/tablet):** direcional com setas, A, B, Start, Select (e L/R no GBA).
- **Números do controle remoto (ou teclado numérico):** 2 = cima, 8 = baixo, 4 = esquerda, 6 = direita,
  5 = A, 0 = B, 7 = Select, 9 = Start, 1 = L, 3 = R. Úteis em TVs onde as setas movem o mouse.
- **Teclado:** setas = direcional, OK/Enter = A, Backspace ou Z = B,
  S ou Espaço = Start, A ou Shift = Select.
- **Botão Voltar da TV (ou Esc):** alterna entre "modo jogo" e "modo menu" (setas navegam pela página).
- **Botões coloridos da TV:** vermelho = Select, verde = Start, amarelo = L, azul = R.
- Controles físicos (USB/Bluetooth) funcionam pelo próprio emulador.

## Servidor

ROMs ficam em `data/roms/` e a lista em `data/index.json`. Faça backup dessa pasta.

| Variável | Padrão | Para que serve |
|---|---|---|
| PORT | 3000 | porta |
| DATA_DIR | ./data | onde guardar as ROMs |
| MAX_ROM_MB | 512 | limite por arquivo de ROM (upload e link remoto) |
| MAX_TOTAL_MB | 2048 | limite total de armazenamento |
| UPLOADS_PER_HOUR | 15 | envios por IP por hora |
| TRUST_PROXY | (vazio) | defina como 1 atrás de nginx/Cloudflare |

## Saves

Logo abaixo da tela ficam três botões:

- **Menu de pausa** (ou tecla P): pausa o jogo e abre o menu de saves.
- **Salvar rápido / Carregar rápido:** grava e volta o Estado 1 com um toque.

No menu de pausa:

- **Save do jogo:** o save de dentro do jogo (bateria). Salve pelo menu do próprio jogo e depois toque em Salvar aqui.
- **Estados 1 a 3:** foto exata do jogo naquele momento.
- **Arquivos:** baixar/abrir estado (.state) e save (.sav) no seu aparelho.
- **Código dos seus saves:** liga seus saves do servidor a você. Use o mesmo código em outro aparelho para acessar os mesmos saves.

Jogos da biblioteca guardam os saves no servidor (`data/saves/`, inclua no backup).
Jogos abertos do seu aparelho guardam os saves no próprio navegador.

API: `GET /api/roms`, `POST /api/roms`, `GET /api/roms/:id/file`, `DELETE /api/roms/:id`, `GET /api/saves/:romId`, `GET|PUT|DELETE /api/saves/:romId/:slot` (slots 1, 2, 3 e sram).
Quem envia recebe um token anônimo (guardado no navegador) e só ele consegue remover a própria ROM.

## Colocar online

Qualquer hospedagem que rode Node serve (Render, Railway, Fly.io, VPS). Use HTTPS.
Em hospedagens com disco temporário, monte um volume persistente em DATA_DIR,
senão as ROMs somem a cada deploy.

## Aviso legal

Emuladores são legais, mas distribuir ROMs de jogos comerciais sem autorização é infração de direitos autorais.
Se o site for público, deixe claro que só é permitido enviar jogos que a pessoa possui, homebrews e domínio público,
e tenha um jeito de remover conteúdo denunciado.

## BIOS (opcional)

Os jogos rodam sem BIOS. Se quiser usar as suas, coloque em `public/bios/` com os nomes
`gb_bios.bin`, `gbc_bios.bin` e `gba_bios.bin`. O site detecta sozinho.
Use só arquivos extraídos do seu próprio aparelho. Em um site público, não deixe as BIOS
na pasta, porque qualquer pessoa conseguiria baixá-las.

## Atari

Formatos aceitos: `.a26` (Atari 2600), `.a78` (Atari 7800) e `.lnx` (Atari Lynx).
No Atari 2600 o botão de tiro é o **B** (0 no controle). Start e Select fazem Reset e Select do console.
O Lynx pode exigir a BIOS `lynxboot.img` em alguns jogos.


### Pesquisa sem acentos
A pesquisa da loja ignora acentos e diferenças entre maiúsculas/minúsculas. Por exemplo, `Pokemon` encontra títulos escritos como `Pokémon`, e `cafe` encontra `café`.

### Velocidade do emulador
O padrão inicial da velocidade máxima é 100%. Os botões ajustam em passos de 10%, entre 100% e 500%. A preferência escolhida fica salva no navegador.
