#!/usr/bin/env node
// vocalsep web — interface local para vocalremover.org (rotacao de IP por job)
// uso: node /home/kakaroto/vr/web/server.js   ->  http://127.0.0.1:8765
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const UP = path.join(DATA, 'uploads');
const JOBS = path.join(DATA, 'jobs');
const TMP = path.join(DATA, 'tmp');
function findPython() {
  const cands = [
    process.env.VR_PYTHON,
    path.join(ROOT, '..', '.venv', 'bin', 'python'),
    path.join(ROOT, '..', '.venv', 'bin', 'python3'),
    path.join(ROOT, '..', '.venv', 'Scripts', 'python.exe'),
  ].filter(Boolean);
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return 'python3';
}
const PY = findPython();
const WORKER = path.join(ROOT, 'worker.py');
const PORT = Number(process.env.PORT || 8765);
const MAX_UPLOAD = 100 * 1024 * 1024; // limite do site
const STEMS = ['vocal', 'music', 'bass', 'drums', 'guitar'];

for (const d of [PUBLIC, UP, JOBS, TMP]) fs.mkdirSync(d, { recursive: true });

/** @type {Map<string, {id:string,name:string,model:number,status:string,stems:string[],log:string[],dir:string,createdAt:number,error?:string}>} */
const jobs = new Map();
/** @type {Map<string, {id:string,path:string,name:string}>} */
const uploads = new Map();
const queue = [];
let running = false;
const sseClients = new Set();

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sanitizeName(name) {
  const clean = path.basename(String(name || 'audio')).replace(/[^\w.\-() ]+/g, '_');
  const ext = (path.extname(clean) || '').slice(0, 12);
  const stem = (ext ? clean.slice(0, -ext.length) : clean).slice(0, 120 - ext.length);
  return (stem + ext) || 'audio';
}

function broadcast() {
  const payload = JSON.stringify({ type: 'jobs', jobs: [...jobs.values()].map(j => ({
    id: j.id, name: j.name, model: j.model, status: j.status, stems: j.stems, files: j.files || [], log: j.log, error: j.error || null
  })) });
  for (const res of sseClients) {
    try { res.write(`event: jobs\ndata: ${payload}\n\n`); } catch (_) { sseClients.delete(res); }
  }
}

function scanStems(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(new RegExp(`_(${STEMS.join('|')})\\.[A-Za-z0-9]+$`));
    if (m) out.push({ stem: m[1], file: f });
  }
  return out;
}

function pump() {
  if (running) return;
  const nextId = queue.shift();
  if (!nextId) return;
  running = true;
  const job = jobs.get(nextId);
  job.status = 'running';
  broadcast();
  const cfg = JSON.stringify({ in: job._in, out: job.dir, model: job.model, rotate: job.rotate, wav: false });
  const p = spawn(PY, [WORKER, cfg], { env: { ...process.env, PYTHONUNBUFFERED: '1' } });
  let done = false;
  const pushLine = (line) => {
    if (!line.trim()) return;
    job.log.push(line.slice(0, 300));
    if (job.log.length > 80) job.log.shift();
    broadcast();
  };
  const onData = (buf) => {
    for (const l of buf.toString().split(/\r?\n/)) pushLine(l);
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  p.on('close', (code) => {
    done = true;
    if (code === 0) {
      const found = scanStems(job.dir);
      job.files = found;
      const stems = found.map(s => s.stem);
      job.stems = STEMS.filter(s => stems.includes(s));
      job.status = job.stems.length ? 'done' : 'error';
      if (!job.stems.length) job.error = 'nenhum stem baixado';
    } else {
      job.status = 'error';
      job.error = job.error || `worker saiu com codigo ${code}`;
    }
    running = false;
    broadcast();
    pump();
  });
  p.on('error', (e) => {
    if (done) return;
    done = true;
    job.status = 'error';
    job.error = String(e.message || e);
    running = false;
    broadcast();
    pump();
  });
}

function readBody(req, limit, cb) {
  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > limit) { aborted = true; req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => { if (!aborted) cb(null, Buffer.concat(chunks)); });
  req.on('error', (e) => { if (!aborted) cb(e); });
}

function serveFile(res, filePath, opts = {}) {
  let st;
  try { st = fs.statSync(filePath); } catch (_) { return json(res, 404, { error: 'nao encontrado' }); }
  const type = opts.type || 'application/octet-stream';
  const headers = { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes' };
  if (opts.download) headers['content-disposition'] = `attachment; filename="${encodeURIComponent(opts.download)}"`;
  const range = opts.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? parseInt(m[2], 10) : st.size - 1;
      res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${st.size}` });
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}


// --- mini zip writer (deflate, UTF-8) para nao depender de 7z ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const comp = zlib.deflateRawSync(f.data, { level: 6 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBuf, end]);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.zip': 'application/zip' };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = decodeURIComponent(u.pathname);

  // --- estaticos
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(res, path.join(PUBLIC, 'index.html'), { type: MIME['.html'] });
  if (req.method === 'GET' && (p === '/app.js' || p === '/style.css')) {
    const f = p.slice(1);
    return serveFile(res, path.join(PUBLIC, f), { type: MIME[path.extname(f)] });
  }

  // --- SSE
  if (req.method === 'GET' && p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': ok\n\n');
    sseClients.add(res);
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 20000);
    req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
    return;
  }

  // --- upload cru: POST /api/upload?name=foo.mp3
  if (req.method === 'POST' && p === '/api/upload') {
    const name = sanitizeName(u.searchParams.get('name'));
    const id = crypto.randomUUID();
    const dest = path.join(UP, `${id}_${name}`);
    const ws = fs.createWriteStream(dest);
    let size = 0;
    let dead = false;
    req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) { dead = true; req.destroy(); ws.destroy(); } });
    req.pipe(ws);
    ws.on('finish', () => {
      if (dead) return;
      uploads.set(id, { id, path: dest, name });
      json(res, 200, { uploadId: id, name, size });
    });
    ws.on('error', () => { if (!dead) json(res, 500, { error: 'falha ao gravar' }); });
    return;
  }

  // --- criar job
  if (req.method === 'POST' && p === '/api/jobs') {
    return readBody(req, 1024 * 1024, (err, body) => {
      if (err) return json(res, 400, { error: 'corpo invalido' });
      let b;
      try { b = JSON.parse(body.toString()); } catch (_) { return json(res, 400, { error: 'json invalido' }); }
      const up = uploads.get(b.uploadId);
      if (!up) return json(res, 404, { error: 'upload nao encontrado' });
      const jobId = crypto.randomUUID();
      const dir = path.join(JOBS, jobId);
      fs.mkdirSync(dir, { recursive: true });
      const inPath = path.join(dir, up.name);
      fs.copyFileSync(up.path, inPath);
      try { fs.unlinkSync(up.path); } catch (_) {}
      uploads.delete(b.uploadId);
      const job = {
        id: jobId,
        name: up.name,
        model: [1, 2, 3, 4].includes(b.model) ? b.model : 1,
        rotate: b.rotate !== false,
        status: 'queued',
        stems: [],
        files: [],
        log: [],
        dir,
        createdAt: Date.now(),
      };
      job._in = inPath;
      jobs.set(jobId, job);
      queue.push(jobId);
      broadcast();
      pump();
      return json(res, 200, { id: jobId });
    });
  }

  // --- estado
  if (req.method === 'GET' && p === '/api/jobs') {
    return json(res, 200, json2jobs());
  }

  // --- arquivo do job
  {
    const m = /^\/api\/file\/([0-9a-f-]{36})\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && m) {
      const job = jobs.get(m[1]);
      const file = sanitizeName(m[2]);
      if (!job || !job.stems.some(s => file.endsWith(`_${s}.`) || file.includes(`_${s}.`))) {
        if (!job) return json(res, 404, { error: 'job nao encontrado' });
      }
      const fp = path.join(job.dir, file);
      if (!fs.existsSync(fp)) return json(res, 404, { error: 'arquivo nao encontrado' });
      return serveFile(res, fp, {
        type: MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        download: u.searchParams.get('dl') ? file : null,
        range: req.headers.range,
      });
    }
  }

  // --- zip de arquivos selecionados (lote)
  if (req.method === 'POST' && p === '/api/zip') {
    return readBody(req, 2 * 1024 * 1024, (err, body) => {
      if (err) return json(res, 400, { error: 'corpo invalido' });
      let b;
      try { b = JSON.parse(body.toString()); } catch (_) { return json(res, 400, { error: 'json invalido' }); }
      const items = Array.isArray(b.items) ? b.items : [];
      if (!items.length) return json(res, 400, { error: 'nada para zipar' });
      const files = [];
      for (const it of items) {
        const job = jobs.get(it.jobId);
        if (!job) continue;
        const file = sanitizeName(it.file);
        const src = path.join(job.dir, file);
        if (!fs.existsSync(src)) continue;
        files.push({ name: file, data: fs.readFileSync(src) });
      }
      if (!files.length) return json(res, 400, { error: 'arquivos nao encontrados' });
      const zname = sanitizeName(b.name || 'stems') + '.zip';
      try {
        fs.writeFileSync(path.join(TMP, zname), makeZip(files));
      } catch (e) {
        return json(res, 500, { error: 'falha ao zipar: ' + e.message });
      }
      return json(res, 200, { url: `/api/zipfile/${encodeURIComponent(zname)}` });
    });
  }

  {
    const m = /^\/api\/zipfile\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && m) {
      const f = path.join(TMP, path.basename(m[1]));
      return serveFile(res, f, { type: MIME['.zip'], download: path.basename(f) });
    }
  }

  // --- ip atual
  if (req.method === 'GET' && p === '/api/ip') {
    const c = spawn(PY, [WORKER, 'ip']);
    let out = '';
    c.stdout.on('data', d => out += d);
    c.on('close', () => {
      try { return json(res, 200, JSON.parse(out)); } catch (_) { return json(res, 200, { ip: '', warp: '' }); }
    });
    return;
  }

  json(res, 404, { error: 'rota nao encontrada' });
});

function json2jobs() {
  return { jobs: [...jobs.values()].map(j => ({
    id: j.id, name: j.name, model: j.model, status: j.status, stems: j.stems, files: j.files || [], log: j.log, error: j.error || null
  })) };
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`vocalsep web: http://127.0.0.1:${PORT}`);
});
