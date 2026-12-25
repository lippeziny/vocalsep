# vocalsep

CLI e painel web para separar vocais e instrumentais usando o [vocalremover.org](https://vocalremover.org), com fila em lote, volumes por faixa, mix em WAV e rotação de IP (Cloudflare WARP) por arquivo.

## O que tem aqui

- `vr.py` — CLI: `vr ip`, `vr rotate`, `vr separate <arquivo> [--model 1|3|4] [--out DIR] [--rotate|--no-rotate] [--wav]`
- `web/` — servidor Node (sem dependências) + interface single-page:
  - upload em lote por drag-and-drop
  - escolha do modelo por arquivo (2, 4 ou 5 faixas)
  - fila sequencial com status ao vivo via SSE
  - por job: checkbox e volume de cada faixa, preview do mix no browser, download de vocais, música, mix renderizado em WAV e ZIP das faixas marcadas
  - ZIP em lote de todos os vocais ou de todas as músicas
- `web/worker.py` — ponte do servidor Node com o `vr.py`

## Como o site funciona (teardown)

A separação é toda no servidor do site (Deezer **Spleeter**, 2/4/5 stems). O browser só decodifica áudio para o waveform.

1. `GET https://api.vocalremover.org/split/get_server` → `{server: N}`; base `https://api{N}.vocalremover.org`
2. `POST /split/tracks` multipart com `file` e, se quiser mais faixas, `model` (`1`/`2` = vocal+música, `3` = + baixo, bateria, `4` = + baixo, bateria, guitarra)
3. Progresso por ActionCable: `wss://api{N}.vocalremover.org/cable`, canal `FileSpleeterChannel` com `{"id": <id>, "channel": "FileSpleeterChannel"}`; status `processing` / `ready` / `error` / `removed`
4. Download: `GET /split/listen/{stem}/{id}/{key}` (`?codec=wav` para WAV); stems `vocal`, `music`, `bass`, `drums`, `guitar`

O site fica atrás do Cloudflare: é preciso fingerprint de browser — o cliente usa `curl_cffi` com `impersonate="chrome131"` e headers `Origin`/`Referer`.

O limite grátis é por IP (1 trabalho por dia). O `vr` contorna trocando o endpoint WARP antes de cada job (`HOT_ROTATE=1 warp-cli registration new` + `connect`), evitando repetir `/64` já usados no dia.

## Instalação

Precisa de Node.js 20+ e Python 3.10+ (com `venv`). O resto o npm resolve:

```sh
npm install        # cria .venv e instala curl_cffi + websocket-client (postinstall)
npm start          # http://127.0.0.1:8765
```

O `npm install` e idempotente: se o `.venv` ja existe com as libs, nao faz nada. Para apontar outro Python: `PYTHON=/caminho/python3 npm install`. Para trocar o interpretador em runtime: `VR_PYTHON=/caminho/python npm start`.

Parar o painel: `kill $(cat web/server.pid)` (quando aberto via `./web/start.sh`) ou `Ctrl+C`.

Alternativa sem npm:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
./web/start.sh      # sobe em background e grava web/server.pid
```

Variaveis de ambiente: `PORT` (padrao `8765`), `NODE` (binario do node), `VR_PYTHON` (interpretador do venv), `https_proxy` (proxy do WARP, padrao `http://127.0.0.1:40000`).

A rotacao usa um `warp-cli` compativel em `~/.local/bin/warp-cli` com os subcomandos `registration new` e `connect` (por exemplo o conjunto `wgcf` + `wireproxy`). Sem ele, use `--no-rotate` / desligue o toggle "Trocar IP por arquivo".

## Uso da CLI

```sh
npm run vr -- ip
npm run vr -- rotate
npm run vr -- separate song.mp3 --model 3 --out ~/stems
npm run vr -- separate song.mp3 --no-rotate --wav
# ou direto: ./bin/vr separate song.mp3
```

Stems saem em `out/<nome>_vocal.mp3`, `out/<nome>_music.mp3` etc. Com `--wav`, `.wav`.

## API do painel

| Método | Rota | Descrição |
|---|---|---|
| POST | `/api/upload?name=foo.mp3` | corpo cru do arquivo; devolve `uploadId` |
| POST | `/api/jobs` | `{uploadId, model, rotate}`; enfileira |
| GET | `/api/jobs` | estado de todos os jobs |
| GET | `/api/events` | SSE com atualizações |
| GET | `/api/file/:jobId/:arquivo` | baixa/toca um stem (`?dl=1` força download) |
| POST | `/api/zip` | `{items:[{jobId,file}], name}`; gera ZIP no servidor |
| GET | `/api/zipfile/:nome` | baixa o ZIP gerado |
| GET | `/api/ip` | IP de saída atual e estado do WARP |

## Aviso

Ferramenta pessoal de estudo da API pública do site. O uso está sujeito aos termos do vocalremover.org; o limite grátis é por IP e a rotação só funciona enquanto os endpoints WARP não estiverem bloqueados.

## Licença

MIT — veja `LICENSE`.
