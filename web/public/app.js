'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const STEM_LABEL = { music: 'Música', vocal: 'Voz', bass: 'Baixo', drums: 'Bateria', guitar: 'Guitarra' };
const STEM_ORDER = ['music', 'vocal', 'bass', 'drums', 'guitar'];
const STEM_STYLE = {
  music: { color: '#00ff8e', bg: '#0e2f25' },
  vocal: { color: 'rgb(102, 93, 195)', bg: 'rgb(54, 51, 96)' },
  bass: { color: 'rgb(255, 255, 0)', bg: 'rgb(116, 116, 37)' },
  drums: { color: 'rgb(177, 65, 94)', bg: 'rgb(86, 40, 56)' },
  guitar: { color: 'rgb(0, 137, 255)', bg: 'rgb(23, 88, 144)' },
};
const MODEL_LABEL = {
  1: '2 faixas — Voz + Música',
  3: '4 faixas — + Baixo, Bateria',
  4: '5 faixas — + Baixo, Bateria, Guitarra',
};
const MODEL_SHORT = { 1: '2 faixas', 3: '4 faixas', 4: '5 faixas' };

const ICON_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
const ICON_MIX = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 8h10M4 16h16M18 8h2M8 16h2"/><circle cx="16" cy="8" r="2"/><circle cx="6" cy="16" r="2"/></svg>';
const ICON_ZIP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M12 3v4M12 9v2M12 13v2"/></svg>';

const state = {
  pending: [],
  jobs: new Map(),
  ui: new Map(),        // jobId -> { vol: { stem: 0..100 } }
  peaks: new Map(),     // jobId/file -> Float32Array
  dur: new Map(),       // jobId -> duracao (s)
  buffers: new Map(),   // jobId/file -> Promise<AudioBuffer> (so do job ativo)
  bufferJob: null,
  offset: new Map(),    // jobId -> posicao (s)
  hash: new Map(),      // jobId -> assinatura da ultima renderizacao
  player: null,         // {jobId, sources, gains, startCtx, offset, duration, ctx}
  raf: 0,
  ctx: null,
  waveQueue: Promise.resolve(),
};

const uid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2));

function toast(msg, type = '') {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 280); }, 3800);
}

function getCtx() {
  if (!state.ctx) state.ctx = new (window.AudioContext || window.webkitAudioContext)();
  return state.ctx;
}

function getUi(jobId, stem) {
  if (!state.ui.has(jobId)) state.ui.set(jobId, { vol: {} });
  const u = state.ui.get(jobId);
  if (!(stem in u.vol)) u.vol[stem] = 100;
  return u;
}

function bytes(n) {
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function baseName(name) { return name.replace(/\.[^.]+$/, ''); }
function fmtTime(s) {
  s = Math.max(0, Math.floor(Number.isFinite(s) ? s : 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function setSliderFill(rng) { rng.style.setProperty('--p', rng.value + '%'); }
function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

// ---------- ondas ----------
function fakePeaks(seed, sparse) {
  const n = 320;
  const a = new Float32Array(n);
  let s = (seed || 1) >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  for (let i = 0; i < n; i++) {
    const t = i / n;
    let env;
    if (sparse) {
      const gaps = Math.sin(t * 27 + seed) > 0.55;
      env = Math.pow(Math.sin(Math.PI * t), 1.2) * (gaps ? 0.12 : 0.35 + 0.65 * Math.abs(Math.sin(t * 23 + seed)));
    } else {
      env = 0.55 + 0.45 * Math.abs(Math.sin(t * 9 + seed));
    }
    a[i] = Math.max(0.015, Math.min(1, env * (0.55 + 0.45 * rnd())));
  }
  return a;
}

function computePeaks(buffer, buckets = 320) {
  const ch = buffer.numberOfChannels;
  const len = buffer.length;
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
  const out = new Float32Array(buckets);
  if (!len) { out.fill(0.02); return out; }
  let max = 0;
  for (let b = 0; b < buckets; b++) {
    const s = Math.floor(b * len / buckets);
    const e = Math.max(s + 1, Math.floor((b + 1) * len / buckets));
    const step = Math.max(1, Math.floor((e - s) / 64));
    let m = 0;
    for (let i = s; i < e; i += step) {
      for (let c = 0; c < ch; c++) {
        const v = Math.abs(chans[c][i]);
        if (v > m) m = v;
      }
    }
    out[b] = m;
    if (m > max) max = m;
  }
  if (max > 0) {
    for (let b = 0; b < buckets; b++) out[b] = Math.max(0.015, out[b] / max);
  } else {
    out.fill(0.02);
  }
  return out;
}

function drawWave(canvas, peaks, color, bg) {
  const c = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  c.fillStyle = bg;
  c.fillRect(0, 0, W, H);
  c.fillStyle = color;
  const n = peaks.length;
  const bw = W / n;
  const gap = Math.max(1, bw * 0.35);
  const barW = Math.max(1, bw - gap);
  const center = H / 2;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0.012, peaks[i]) * center * 0.9;
    c.fillRect(i * bw + gap / 2, center - a, barW, a * 2);
  }
}

function initHeroArt() {
  const c1 = $('#artMusic'), c2 = $('#artVocal');
  if (c1) drawWave(c1, fakePeaks(7, false), STEM_STYLE.music.color, STEM_STYLE.music.bg);
  if (c2) drawWave(c2, fakePeaks(13, true), STEM_STYLE.vocal.color, STEM_STYLE.vocal.bg);
}

function ensureWave(jobId, file, stem, canvas) {
  const key = jobId + '/' + file;
  const st = STEM_STYLE[stem] || STEM_STYLE.music;
  drawWave(canvas, fakePeaks(hashStr(key), stem === 'vocal'), st.color, st.bg);
  if (state.peaks.has(key)) {
    drawWave(canvas, state.peaks.get(key), st.color, st.bg);
    return;
  }
  state.waveQueue = state.waveQueue.then(async () => {
    try {
      if (!canvas.isConnected) return;
      const r = await fetch(`/api/file/${jobId}/${encodeURIComponent(file)}`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const ab = await r.arrayBuffer();
      const buf = await getCtx().decodeAudioData(ab);
      const peaks = computePeaks(buf);
      state.peaks.set(key, peaks);
      state.dur.set(jobId, Math.max(state.dur.get(jobId) || 0, buf.duration));
      syncPlaybackUI(jobId);
      if (canvas.isConnected) drawWave(canvas, peaks, st.color, st.bg);
    } catch (e) {
      console.warn('onda falhou:', key, e);
    }
  }).catch(() => {});
}

// ---------- IP ----------
async function refreshIp() {
  const wrap = $('#ipWrap');
  const txt = $('#ipText');
  try {
    const j = await fetch('/api/ip').then(r => r.json());
    if (j.ip) {
      txt.textContent = j.ip + (j.warp === 'on' ? ' · WARP' : '');
      wrap.classList.add('on');
      wrap.title = 'IP de saída: ' + j.ip + (j.warp ? ' (warp=' + j.warp + ')' : '');
    } else {
      txt.textContent = 'IP indisponível';
      wrap.classList.remove('on');
    }
  } catch (_) {
    txt.textContent = 'IP indisponível';
    wrap.classList.remove('on');
  }
}

// ---------- fila ----------
function addFiles(files) {
  let added = 0;
  const model = Number($('#model').value) || 1;
  for (const f of files) {
    if (!f.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a|flac|aac|opus|wma|aiff|alac)$/i.test(f.name)) continue;
    if (f.size > 104857600) { toast(`${f.name} passa de 100 MB.`, 'error'); continue; }
    state.pending.push({ key: uid(), file: f, model });
    added++;
  }
  if (added) renderBatch();
}

function renderBatch() {
  const sec = $('#fila');
  const list = $('#batchList');
  const count = $('#batchCount');
  const nav = $('#navBatch');
  const n = state.pending.length;
  if (nav) { nav.hidden = !n; nav.textContent = String(n); }
  const goN = $('#goN');
  if (goN) goN.textContent = n ? `(${n})` : '';
  if (!n) {
    sec.classList.add('hidden');
    list.innerHTML = '';
    count.textContent = '';
    return;
  }
  sec.classList.remove('hidden');
  count.textContent = `${n} ${n === 1 ? 'arquivo pronto para enviar' : 'arquivos prontos para enviar'}`;
  list.innerHTML = '';
  state.pending.forEach((it, i) => {
    const li = document.createElement('li');

    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = String(i + 1).padStart(2, '0');

    const nm = document.createElement('span');
    nm.className = 'bname';
    nm.textContent = it.file.name;
    nm.title = it.file.name;

    const sz = document.createElement('span');
    sz.className = 'bsize';
    sz.textContent = bytes(it.file.size);

    const sel = document.createElement('select');
    sel.className = 'select';
    sel.setAttribute('aria-label', 'Modelo de separação para ' + it.file.name);
    for (const [v, label] of Object.entries(MODEL_LABEL)) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      if (Number(v) === it.model) o.selected = true;
      sel.appendChild(o);
    }
    sel.onchange = () => { it.model = Number(sel.value); };

    const rm = document.createElement('button');
    rm.className = 'rm';
    rm.type = 'button';
    rm.title = 'Remover da fila';
    rm.setAttribute('aria-label', 'Remover ' + it.file.name);
    rm.textContent = '×';
    rm.onclick = () => { state.pending = state.pending.filter(x => x.key !== it.key); renderBatch(); };

    li.append(idx, nm, sz, sel, rm);
    list.appendChild(li);
  });
}

async function queueAll() {
  const btn = $('#go');
  if (!state.pending.length || btn.disabled) return;
  btn.disabled = true;
  btn.classList.add('busy');
  const rotate = $('#rotate').checked;
  try {
    while (state.pending.length) {
      const it = state.pending[0];
      const up = await fetch(`/api/upload?name=${encodeURIComponent(it.file.name)}`, { method: 'POST', body: it.file }).then(r => r.json());
      if (up.error) throw new Error(up.error);
      const jr = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uploadId: up.uploadId, model: it.model, rotate }),
      }).then(r => r.json());
      if (jr.error) throw new Error(jr.error);
      state.pending.shift();
      renderBatch();
      const s = await fetch('/api/jobs').then(r => r.json()).catch(() => null);
      if (s) applyJobs(s.jobs);
    }
  } catch (e) {
    toast('Erro ao enviar: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.classList.remove('busy');
    renderBatch();
    const s = await fetch('/api/jobs').then(r => r.json()).catch(() => null);
    if (s) applyJobs(s.jobs);
    refreshIp();
    if (state.jobs.size) {
      $('#resultados').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

// ---------- jobs ----------
function applyJobs(list) {
  for (const j of list) state.jobs.set(j.id, j);
  const ids = new Set(list.map(j => j.id));
  for (const id of [...state.jobs.keys()]) if (!ids.has(id)) state.jobs.delete(id);
  renderJobs();
}

function jobHash(j) {
  const files = (j.files || []).map(f => f.stem + ':' + f.file).join(',');
  return `${j.status}|${files}|${j.error || ''}|${j.model}`;
}

function runningStatusText(j) {
  if (j.status === 'queued') return 'Na fila — aguardando os anteriores.';
  const log = (j.log || []).join('\n');
  if (/\[ok\]/.test(log)) return 'Baixando as faixas…';
  if (/\[job\]/.test(log)) return 'Separando as faixas com IA…';
  if (/\[ip\]/.test(log)) return 'Trocando o IP…';
  return 'Enviando para o vocalremover.org…';
}

function renderJobs() {
  const list = [...state.jobs.values()];
  const sec = $('#resultados');
  const n = list.length;
  const done = list.filter(j => j.status === 'done').length;
  sec.classList.toggle('hidden', !n);
  const nav = $('#navJobs');
  if (nav) { nav.hidden = !n; nav.textContent = String(n); }
  $('#jobCount').textContent = n
    ? `${n} ${n === 1 ? 'áudio' : 'áudios'}${done ? ` · ${done} pronto${done === 1 ? '' : 's'}` : ''}`
    : '';
  $('#zipbar').classList.toggle('hidden', !done);

  const root = $('#jobs');
  const existing = new Map([...root.querySelectorAll('.job')].map(el => [el.dataset.id, el]));
  for (const j of list) {
    const h = jobHash(j);
    const old = existing.get(j.id);
    if (old && state.hash.get(j.id) === h) {
      const log = old.querySelector('.jlog');
      const logText = (j.log || []).join('\n');
      if (log && log.textContent !== logText) log.textContent = logText;
      if (j.status === 'running' || j.status === 'queued') {
        const st = old.querySelector('.jstatustext');
        if (st) st.textContent = runningStatusText(j);
      }
      existing.delete(j.id);
      continue;
    }
    const card = buildJob(j, old);
    if (old) old.replaceWith(card); else root.appendChild(card);
    state.hash.set(j.id, h);
    existing.delete(j.id);
    syncPlaybackUI(j.id);
  }
  for (const el of existing.values()) {
    if (state.player && state.player.jobId === el.dataset.id) pausePlayer();
    el.remove();
    state.hash.delete(el.dataset.id);
  }
}

function triggerDownload(url, name) {
  const a = document.createElement('a');
  a.href = url;
  if (name) a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 500);
}

function buildJob(j, old) {
  const frag = $('#jobTpl').content.cloneNode(true);
  const card = frag.querySelector('.job');
  card.dataset.id = j.id;

  const nameEl = card.querySelector('.jname');
  nameEl.textContent = j.name;
  nameEl.title = j.name;

  const chip = card.querySelector('.jstatus');
  chip.textContent = { queued: 'Na fila', running: 'Processando', done: 'Pronto', error: 'Erro' }[j.status] || j.status;
  chip.className = 'chip jstatus ' + j.status;
  card.querySelector('.jmodel').textContent = MODEL_SHORT[j.model] || '2 faixas';

  const logEl = card.querySelector('.jlog');
  logEl.textContent = (j.log || []).join('\n');
  const progressBox = card.querySelector('.job-progress');
  progressBox.querySelector('.jstatustext').textContent = runningStatusText(j);

  const actions = card.querySelector('.job-quick');
  const waveBox = card.querySelector('.player-waveform');
  const line = card.querySelector('.player-line');
  const controls = card.querySelector('.player-controls');
  const errBox = card.querySelector('.err');

  if (j.status === 'done' && j.files && j.files.length) {
    progressBox.classList.add('hidden');
    waveBox.classList.remove('hidden');
    line.classList.remove('hidden');
    controls.classList.remove('hidden');

    const filesByStem = Object.fromEntries(j.files.map(f => [f.stem, f.file]));
    const order = STEM_ORDER.filter(s => filesByStem[s]);

    // quick downloads
    const quickLink = (label, stem) => {
      const a = document.createElement('a');
      a.className = 'mini';
      a.href = `/api/file/${j.id}/${encodeURIComponent(filesByStem[stem])}?dl=1`;
      a.textContent = label;
      return a;
    };
    if (filesByStem.vocal) actions.appendChild(quickLink('Baixar só voz', 'vocal'));
    if (filesByStem.music) actions.appendChild(quickLink('Baixar só música', 'music'));

    const volumeBox = card.querySelector('.volume');
    const tracksBox = card.querySelector('.tracks');
    const playhead = card.querySelector('.playhead');

    for (const stem of order) {
      const u = getUi(j.id, stem);
      const st = STEM_STYLE[stem] || STEM_STYLE.music;

      // coluna esquerda: nome, volume, download
      const row = document.createElement('div');
      row.className = 'vitem' + (u.vol[stem] === 0 ? ' muted' : '');

      const head = document.createElement('div');
      head.className = 'vhead';
      const nm = document.createElement('span');
      nm.className = 'vname';
      const dot = document.createElement('i');
      dot.style.background = st.color;
      nm.append(dot, document.createTextNode(STEM_LABEL[stem] || stem));
      const val = document.createElement('span');
      val.className = 'vval';
      val.textContent = u.vol[stem] + '%';
      head.append(nm, val);

      const rng = document.createElement('input');
      rng.type = 'range';
      rng.className = 'slider';
      rng.min = '0'; rng.max = '100'; rng.step = '1';
      rng.value = String(u.vol[stem]);
      rng.setAttribute('aria-label', 'Volume de ' + (STEM_LABEL[stem] || stem));
      setSliderFill(rng);
      rng.oninput = () => {
        const v = Number(rng.value);
        u.vol[stem] = v;
        val.textContent = v + '%';
        row.classList.toggle('muted', v === 0);
        setSliderFill(rng);
        if (state.player && state.player.jobId === j.id && state.player.gains[stem]) {
          state.player.gains[stem].gain.value = v / 100;
        }
      };

      const dl = document.createElement('a');
      dl.className = 'rowdl';
      dl.href = `/api/file/${j.id}/${encodeURIComponent(filesByStem[stem])}?dl=1`;
      dl.title = 'Baixar ' + (STEM_LABEL[stem] || stem);
      dl.setAttribute('aria-label', 'Baixar ' + (STEM_LABEL[stem] || stem));
      dl.innerHTML = ICON_DOWN;

      row.append(head, rng, dl);
      volumeBox.appendChild(row);

      // coluna direita: onda colorida
      const cv = document.createElement('canvas');
      cv.width = 1280;
      cv.height = 140;
      cv.dataset.stem = stem;
      cv.title = 'Clique para avançar/voltar na música';
      tracksBox.appendChild(cv);
      ensureWave(j.id, filesByStem[stem], stem, cv);
    }
    tracksBox.onclick = (ev) => seekFromClick(j.id, ev);

    // botao play
    const pbtn = card.querySelector('.pbtn');
    pbtn.dataset.play = j.id;
    pbtn.onclick = () => togglePlay(j.id);

    // menu Salvar
    const saveWrap = card.querySelector('.save-wrap');
    const saveBtn = card.querySelector('.savebtn');
    const menu = card.querySelector('.save-menu');
    for (const stem of order) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'saveitem';
      b.innerHTML = ICON_DOWN + `<span>Baixar ${STEM_LABEL[stem] || stem}</span>`;
      b.onclick = () => {
        triggerDownload(`/api/file/${j.id}/${encodeURIComponent(filesByStem[stem])}?dl=1`);
        menu.classList.add('hidden');
      };
      menu.appendChild(b);
    }
    const mixBtn = document.createElement('button');
    mixBtn.type = 'button';
    mixBtn.className = 'saveitem sep';
    mixBtn.innerHTML = ICON_MIX + '<span>Mix (volumes atuais) — WAV</span>';
    mixBtn.onclick = () => { menu.classList.add('hidden'); downloadMix(j); };
    menu.appendChild(mixBtn);

    const zipBtn = document.createElement('button');
    zipBtn.type = 'button';
    zipBtn.className = 'saveitem';
    zipBtn.innerHTML = ICON_ZIP + '<span>ZIP de todas as faixas</span>';
    zipBtn.onclick = () => {
      menu.classList.add('hidden');
      const items = order.map(s => ({ jobId: j.id, file: filesByStem[s] }));
      downloadZip(items, baseName(j.name) + '_faixas');
    };
    menu.appendChild(zipBtn);

    saveBtn.onclick = (ev) => {
      ev.stopPropagation();
      $$('.save-menu').forEach(m => { if (m !== menu) m.classList.add('hidden'); });
      menu.classList.toggle('hidden');
    };
    menu.onclick = (ev) => ev.stopPropagation();

    // estado de reproducao (se o card foi reconstruido durante o play)
    const p = state.player && state.player.jobId === j.id ? state.player : null;
    pbtn.innerHTML = p ? ICON_PAUSE : ICON_PLAY;
    pbtn.classList.toggle('playing', !!p);
    if (playhead) playhead.classList.toggle('hidden', true);
  } else if (j.status === 'error') {
    progressBox.classList.add('hidden');
    errBox.classList.remove('hidden');
    errBox.textContent = j.error || 'falha no processamento';
    const lb = card.querySelector('.logbox');
    if (lb) lb.open = true;
  }

  return card;
}

// ---------- audio: decodificar, tocar, renderizar ----------
async function getBuffer(jobId, file) {
  const key = jobId + '/' + file;
  if (state.bufferJob && state.bufferJob !== jobId) {
    for (const k of [...state.buffers.keys()]) if (!k.startsWith(jobId + '/')) state.buffers.delete(k);
    state.bufferJob = jobId;
  }
  if (!state.bufferJob) state.bufferJob = jobId;
  if (!state.buffers.has(key)) {
    const p = (async () => {
      const r = await fetch(`/api/file/${jobId}/${encodeURIComponent(file)}`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const ab = await r.arrayBuffer();
      return await getCtx().decodeAudioData(ab);
    })();
    state.buffers.set(key, p);
    p.catch(() => state.buffers.delete(key));
  }
  return state.buffers.get(key);
}

function currentPos(jobId) {
  if (state.player && state.player.jobId === jobId) {
    const p = state.player;
    return {
      cur: Math.max(0, Math.min(p.duration, p.offset + (p.ctx.currentTime - p.startCtx))),
      dur: p.duration,
      playing: true,
    };
  }
  const dur = state.dur.get(jobId) || 0;
  const off = state.offset.get(jobId) || 0;
  return { cur: Math.min(off, dur || off), dur, playing: false };
}

function updatePlaybackFrame(jobId) {
  const card = document.querySelector(`.job[data-id="${jobId}"]`);
  if (!card) return;
  const pos = currentPos(jobId);
  const tm = card.querySelector('.ptime');
  if (tm) tm.textContent = `${fmtTime(pos.cur)} / ${fmtTime(pos.dur)}`;
  const ph = card.querySelector('.playhead');
  if (ph) {
    const show = pos.playing || pos.cur > 0.05;
    ph.classList.toggle('hidden', !show);
    if (pos.dur > 0) ph.style.left = (Math.min(1, pos.cur / pos.dur) * 100) + '%';
  }
}

function syncPlaybackUI(jobId) {
  const card = document.querySelector(`.job[data-id="${jobId}"]`);
  if (!card) return;
  const pos = currentPos(jobId);
  const btn = card.querySelector('.pbtn');
  if (btn) {
    btn.innerHTML = pos.playing ? ICON_PAUSE : ICON_PLAY;
    btn.classList.toggle('playing', pos.playing);
    btn.setAttribute('aria-label', pos.playing ? 'Pausar mix' : 'Tocar mix');
  }
  updatePlaybackFrame(jobId);
}

function tickPlayback() {
  const p = state.player;
  if (!p) return;
  const cur = p.offset + (p.ctx.currentTime - p.startCtx);
  if (cur >= p.duration - 0.015) { finishPlayer(); return; }
  updatePlaybackFrame(p.jobId);
  state.raf = requestAnimationFrame(tickPlayback);
}

function pausePlayer() {
  const p = state.player;
  if (!p) return;
  const cur = Math.max(0, Math.min(p.duration, p.offset + (p.ctx.currentTime - p.startCtx)));
  for (const s of p.sources) { try { s.stop(); } catch (_) {} }
  cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.offset.set(p.jobId, cur);
  state.player = null;
  syncPlaybackUI(p.jobId);
}

function finishPlayer() {
  const p = state.player;
  if (!p) return;
  for (const s of p.sources) { try { s.stop(); } catch (_) {} }
  cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.offset.set(p.jobId, 0);
  state.player = null;
  syncPlaybackUI(p.jobId);
}

async function togglePlay(jobId) {
  const job = state.jobs.get(jobId);
  if (!job) return;
  if (state.player && state.player.jobId === jobId) { pausePlayer(); return; }
  if (state.player) pausePlayer();
  const files = job.files || [];
  if (!files.length) return;
  if (files.every(f => getUi(jobId, f.stem).vol[f.stem] <= 0)) {
    return toast('Aumente o volume de ao menos uma faixa.', 'error');
  }
  try {
    const ctx = getCtx();
    if (ctx.state === 'suspended') await ctx.resume();
    const bufs = await Promise.all(files.map(f => getBuffer(jobId, f.file)));
    if (state.player) pausePlayer();
    const dur = Math.max(...bufs.map(b => b.duration));
    state.dur.set(jobId, Math.max(state.dur.get(jobId) || 0, dur));
    let offset = state.offset.get(jobId) || 0;
    if (offset < 0 || offset >= dur - 0.05) offset = 0;
    const when = ctx.currentTime + 0.06;
    const sources = [];
    const gains = {};
    files.forEach((f, i) => {
      const buf = bufs[i];
      if (!buf) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      g.gain.value = getUi(jobId, f.stem).vol[f.stem] / 100;
      src.connect(g).connect(ctx.destination);
      if (buf.duration > offset + 0.01) {
        try { src.start(when, offset); } catch (_) {}
      }
      sources.push(src);
      gains[f.stem] = g;
    });
    state.player = { jobId, sources, gains, startCtx: when, offset, duration: dur, ctx };
    state.offset.set(jobId, offset);
    syncPlaybackUI(jobId);
    cancelAnimationFrame(state.raf);
    state.raf = requestAnimationFrame(tickPlayback);
  } catch (e) {
    toast('Falha ao tocar: ' + e.message, 'error');
  }
}

function seekFromClick(jobId, ev) {
  const job = state.jobs.get(jobId);
  if (!job) return;
  const tracks = ev.currentTarget;
  const rect = tracks.getBoundingClientRect();
  if (!rect.width) return;
  const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
  const playing = state.player && state.player.jobId === jobId;
  const dur = playing ? state.player.duration : (state.dur.get(jobId) || 0);
  if (!dur) return;
  const target = Math.min(dur - 0.01, frac * dur);
  if (playing) pausePlayer();
  state.offset.set(jobId, target);
  syncPlaybackUI(jobId);
  if (playing) togglePlay(jobId);
}

function encodeWav(buf) {
  const ch = buf.numberOfChannels;
  const len = buf.length;
  const data = new DataView(new ArrayBuffer(44 + len * ch * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); data.setUint32(4, 36 + len * ch * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
  data.setUint32(24, buf.sampleRate, true); data.setUint32(28, buf.sampleRate * ch * 2, true);
  data.setUint16(32, ch * 2, true); data.setUint16(34, 16, true); w(36, 'data');
  data.setUint32(40, len * ch * 2, true);
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const v = Math.max(-1, Math.min(1, chans[c][i]));
      data.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([data.buffer], { type: 'audio/wav' });
}

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}

async function downloadMix(j) {
  const selected = j.files.filter(f => getUi(j.id, f.stem).vol[f.stem] > 0);
  if (!selected.length) return toast('Aumente o volume de ao menos uma faixa.', 'error');
  try {
    toast('Renderizando o mix…');
    const bufs = await Promise.all(selected.map(f => getBuffer(j.id, f.file)));
    const sr = bufs[0].sampleRate;
    const dur = Math.max(...bufs.map(b => b.duration));
    const och = new OfflineAudioContext(2, Math.ceil(dur * sr), sr);
    selected.forEach((f, i) => {
      const src = och.createBufferSource();
      src.buffer = bufs[i];
      const g = och.createGain();
      g.gain.value = getUi(j.id, f.stem).vol[f.stem] / 100;
      src.connect(g).connect(och.destination);
      src.start(0);
    });
    const rendered = await och.startRendering();
    saveBlob(encodeWav(rendered), baseName(j.name) + '_mix.wav');
    toast('Mix WAV pronto.');
  } catch (e) {
    toast('Falha ao renderizar o mix: ' + e.message, 'error');
  }
}

// ---------- zip ----------
async function downloadZip(items, name) {
  try {
    const r = await fetch('/api/zip', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items, name }),
    }).then(x => x.json());
    if (r.error) return toast('ZIP: ' + r.error, 'error');
    location.href = r.url;
  } catch (e) {
    toast('ZIP: ' + e.message, 'error');
  }
}

function batchZip(stem) {
  const items = [];
  for (const j of state.jobs.values()) {
    if (j.status !== 'done' || !j.files) continue;
    const f = j.files.find(x => x.stem === stem);
    if (f) items.push({ jobId: j.id, file: f.file });
  }
  if (!items.length) return toast(`Nenhuma faixa de "${STEM_LABEL[stem]}" pronta ainda.`, 'error');
  downloadZip(items, stem === 'vocal' ? 'vocais' : 'musicas');
}

// ---------- init ----------
initHeroArt();

$('#pickBtn').addEventListener('click', () => $('#picker').click());
$('#picker').addEventListener('change', (e) => {
  addFiles([...e.target.files]);
  e.target.value = '';
});
$('#model').addEventListener('change', (e) => {
  const m = Number(e.target.value) || 1;
  state.pending.forEach(it => { it.model = m; });
  renderBatch();
});

const drop = $('#drop');
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault();
});
window.addEventListener('drop', (e) => e.preventDefault());
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', (e) => { if (!drop.contains(e.relatedTarget)) drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  addFiles([...e.dataTransfer.files]);
});

$('#go').onclick = queueAll;
$('#zipVocais').onclick = () => batchZip('vocal');
$('#zipMusicas').onclick = () => batchZip('music');

document.addEventListener('click', () => {
  $$('.save-menu').forEach(m => m.classList.add('hidden'));
});

$$('.bar .tools a').forEach(a => {
  a.addEventListener('click', () => {
    $$('.bar .tools a').forEach(x => x.classList.remove('active'));
    a.classList.add('active');
  });
});

const es = new EventSource('/api/events');
es.addEventListener('jobs', (e) => {
  try {
    const d = JSON.parse(e.data);
    applyJobs(d.jobs);
  } catch (_) {}
});

fetch('/api/jobs').then(r => r.json()).then(s => applyJobs(s.jobs)).catch(() => {});
refreshIp();
renderBatch();
renderJobs();
