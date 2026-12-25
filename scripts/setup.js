#!/usr/bin/env node
// scripts/setup.js — cria o .venv e instala as dependencias Python do vocalsep.
// Roda automaticamente no `npm install` (postinstall) e e idempotente.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = process.env.VOCALSEP_ROOT ? path.resolve(process.env.VOCALSEP_ROOT) : path.resolve(__dirname, '..');
const VENV = path.join(ROOT, '.venv');
const isWin = process.platform === 'win32';
const VPY = isWin ? path.join(VENV, 'Scripts', 'python.exe') : path.join(VENV, 'bin', 'python');
const VPIP = isWin ? path.join(VENV, 'Scripts', 'pip.exe') : path.join(VENV, 'bin', 'pip');

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { stdio: opts.quiet ? 'pipe' : 'inherit', encoding: 'utf8', cwd: ROOT, ...opts });
}

function ok(cmd, args) {
  const r = run(cmd, args, { quiet: true });
  return r.status === 0;
}

function findPython() {
  const home = os.homedir();
  // No Homedroid (Alpine/minirootfs) o Node vem sozinho; o Python precisa ser instalado.
  if (fs.existsSync('/etc/alpine-release') && !ok('python3', ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'])) {
    console.log('[vocalsep] Alpine detectado: instalando python3 + py3-pip via apk ...');
    run('apk', ['add', '--no-cache', 'python3', 'py3-pip']);
  }
  const cands = [
    process.env.PYTHON,
    'python3',
    'python3.13',
    'python3.12',
    'python3.11',
    'python3.10',
    'python',
    path.join(home, '.local', 'bin', 'python3.12'),
    path.join(home, '.local', 'bin', 'python3'),
    '/usr/bin/python3',
  ].filter(Boolean);
  for (const c of cands) {
    if (!ok(c, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'])) continue;
    return c;
  }
  return null;
}

function main() {
  if (fs.existsSync(VPY) && ok(VPY, ['-c', 'import curl_cffi, websocket'])) {
    console.log('[vocalsep] deps Python ok (.venv)');
    return;
  }

  if (!fs.existsSync(VPY)) {
    const py = findPython();
    if (!py) {
      console.error('[vocalsep] Python 3.10+ nao encontrado. Instale python3 e rode `npm install` de novo.');
      process.exit(1);
    }
    console.log(`[vocalsep] criando .venv com ${py} ...`);
    let r = run(py, ['-m', 'venv', VENV]);
    if (r.status !== 0 && fs.existsSync('/etc/alpine-release')) {
      console.log('[vocalsep] venv falhou no Alpine; instalando py3-pip e tentando de novo ...');
      run('apk', ['add', '--no-cache', 'py3-pip']);
      r = run(py, ['-m', 'venv', VENV]);
    }
    if (r.status !== 0) {
      console.error('[vocalsep] falha ao criar o venv (no Debian: apt install python3-venv).');
      process.exit(1);
    }
  }

  console.log('[vocalsep] instalando curl_cffi e websocket-client ...');
  const r = run(VPY, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '-r', path.join(ROOT, 'requirements.txt')]);
  if (r.status !== 0) {
    console.error('[vocalsep] pip install falhou; veja a saida acima.');
    process.exit(1);
  }
  console.log('[vocalsep] pronto.');
}

main();
