#!/bin/sh
# sobe o servidor web do vocalsep (porta 8765) se ainda nao estiver rodando
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$DIR" || exit 1
NODE_BIN=${NODE:-$(command -v node || true)}
[ -n "$NODE_BIN" ] || { echo "node nao encontrado no PATH (use NODE=/caminho/do/node)"; exit 1; }
if [ -f server.pid ] && kill -0 "$(cat server.pid)" 2>/dev/null; then
  echo "ja rodando: http://127.0.0.1:${PORT:-8765}"
  exit 0
fi
PORT=${PORT:-8765} nohup "$NODE_BIN" server.js > server.log 2>&1 &
echo $! > server.pid
sleep 1
echo "vocalsep web: http://127.0.0.1:${PORT:-8765}"
