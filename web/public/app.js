'use strict';

const $ = (s, r = document) => r.querySelector(s);
const STEM_LABEL = { vocal: 'Vocais', music: 'Música', bass: 'Baixo', drums: 'Bateria', guitar: 'Guitarra' };
const MODEL_LABEL = { 1: '2 faixas — vocal + música', 3: '4 faixas — + baixo, bateria', 4: '5 faixas — + baixo, bateria, guitarra' };
const MODEL_SHORT = { 1: '2 faixas', 3: '4 faixas', 4: '5 faixas' };
const DOWNLOAD_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14"/></svg>';

const state = {
  pending: [],
  jobs: new Map(),
  ui: new Map(),       // jobId -> { sel:{stem:bool}, vol:{stem:0..100} }
  buffers: new Map(),  // jobId/file -> Promise<AudioBuffer>
  hash: new Map(),     // jobId -> hash da ultima renderizacao
  player: null,        // {jobId, sources, timeout}
  ctx: null,
};

function toast(msg, type = '') {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 280); }, 3600);
}

function getCtx() {
  if (!state.ctx) state.ctx = new (window.AudioContext || window.webkitAudioContext)();
  return state.ctx;
}

function getUi(jobId, stem) {
  if (!state.ui.has(jobId)) state.ui.set(jobId, { sel: {}, vol: {} });
  const u = state.ui.get(jobId);
  if (!(stem in u.sel)) u.sel[stem] = true;
  if (!(stem in u.vol)) u.vol[stem] = 100;
  return u;
}

function bytes(n) {
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function baseName(name) {
  return name.replace(/\.[^.]+$/, '');
}

function setSliderFill(rng) {
  rng.style.setProperty('--p', rng.value + '%');
}

// ---------- IP ----------
async function refreshIp() {
  try {
    const r = await fetch('/api/ip');
    const j = await r.json();
    $('#ipText').textContent = j.ip ? `${j.ip}${j.warp ? ' · warp ' + j.warp : ''}` : 'IP indisponível';
  } catch (_) {
    $('#ipText').textContent = 'IP indisponível';
  }
}

// ---------- lote (arquivos escolhidos) ----------
function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i.test(f.name)) continue;
    state.pending.push({ key: crypto.randomUUID(), file: f, model: 1 });
  }
  renderBatch();
}

function renderBatch() {
  const sec = $('#batch');
  const list = $('#batchList');
  const count = $('#batchCount');
  if (!state.pending.length) {
    sec.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  sec.classList.remove('hidden');
  count.textContent = `${state.pending.length} ${state.pending.length === 1 ? 'arquivo' : 'arquivos'}`;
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
    sel.setAttribute('aria-label', 'Modelo de separação');
    for (const [v, label] of Object.entries(MODEL_LABEL)) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      if (Number(v) === it.model) o.selected = true;
      sel.appendChild(o);
    }
    sel.onchange = () => { it.model = Number(sel.value); };

    const rm = document.createElement('button');
    rm.className = 'btn small ghost danger icon';
    rm.title = 'Remover da fila';
    rm.setAttribute('aria-label', 'Remover ' + it.file.name);
    rm.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    rm.onclick = () => { state.pending = state.pending.filter(x => x.key !== it.key); renderBatch(); };

    li.append(idx, nm, sz, sel, rm);
    list.appendChild(li);
  });
}

async function queueAll() {
  const btn = $('#go');
  btn.disabled = true;
  btn.textContent = 'Enviando…';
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
    }
  } catch (e) {
    toast('Erro ao enviar: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Separar tudo';
    const s = await fetch('/api/jobs').then(r => r.json());
    applyJobs(s.jobs);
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
  return `${j.status}|${(j.files || []).map(f => f.file).join(',')}|${j.error || ''}`;
}

function updateToolbar() {
  const list = [...state.jobs.values()];
  const n = list.length;
  $('#jobCount').textContent = n ? `${n} ${n === 1 ? 'job' : 'jobs'}` : '';
  const anyDone = list.some(j => j.status === 'done');
  $('#zipbar').classList.toggle('hidden', !anyDone);
}

function renderJobs() {
  updateToolbar();
  const root = $('#jobs');
  if (!state.jobs.size) {
    if (!root.querySelector('.empty')) root.innerHTML = '<div class="empty">Nenhum job ainda. Escolha um ou mais áudios acima para começar.</div>';
    return;
  }
  const emptyEl = root.querySelector('.empty');
  if (emptyEl) emptyEl.remove();
  const existing = new Map([...root.querySelectorAll('.job')].map(el => [el.dataset.id, el]));
  for (const j of state.jobs.values()) {
    const h = jobHash(j);
    const old = existing.get(j.id);
    if (old && state.hash.get(j.id) === h) {
      const log = old.querySelector('.jlog');
      if (log && log.textContent !== (j.log || []).join('\n')) log.textContent = (j.log || []).join('\n');
      existing.delete(j.id);
      continue;
    }
    const card = buildJob(j, old);
    if (old) old.replaceWith(card); else root.appendChild(card);
    state.hash.set(j.id, h);
    existing.delete(j.id);
  }
  for (const el of existing.values()) el.remove();
}

function buildJob(j) {
  const frag = $('#jobTpl').content.cloneNode(true);
  const card = frag.querySelector('.job');
  card.dataset.id = j.id;
  const nameEl = card.querySelector('.jname');
  nameEl.textContent = j.name;
  nameEl.title = j.name;
  const st = card.querySelector('.jstatus');
  st.textContent = { queued: 'na fila', running: 'processando', done: 'pronto', error: 'erro' }[j.status] || j.status;
  st.className = 'chip jstatus ' + j.status;
  card.querySelector('.jmodel').textContent = MODEL_SHORT[j.model] || '2 faixas';
  card.querySelector('.jlog').textContent = (j.log || []).join('\n');

  const actions = card.querySelector('.job-actions');
  const stemsBox = card.querySelector('.stems');

  if (j.status === 'error') {
    const e = document.createElement('div');
    e.className = 'err';
    e.textContent = j.error || 'falha no job';
    stemsBox.appendChild(e);
  }

  if (j.status === 'done' && j.files && j.files.length) {
    const filesByStem = Object.fromEntries(j.files.map(f => [f.stem, f.file]));
    const order = ['vocal', 'music', 'bass', 'drums', 'guitar'].filter(s => filesByStem[s]);

    for (const stem of order) {
      const u = getUi(j.id, stem);
      const row = document.createElement('div');
      row.className = 'stem' + (u.sel[stem] ? '' : ' off');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = u.sel[stem];
      cb.title = 'Incluir no mix';
      cb.setAttribute('aria-label', 'Incluir ' + (STEM_LABEL[stem] || stem) + ' no mix');
      cb.onchange = () => {
        u.sel[stem] = cb.checked;
        row.classList.toggle('off', !cb.checked);
      };

      const lab = document.createElement('div');
      lab.className = 'slabel';
      lab.textContent = STEM_LABEL[stem] || stem;

      const rng = document.createElement('input');
      rng.type = 'range';
      rng.className = 'svol';
      rng.min = '0'; rng.max = '100'; rng.step = '1';
      rng.value = String(u.vol[stem]);
      rng.setAttribute('aria-label', 'Volume de ' + (STEM_LABEL[stem] || stem));
      setSliderFill(rng);

      const val = document.createElement('div');
      val.className = 'sval';
      val.textContent = u.vol[stem] + '%';
      rng.oninput = () => {
        u.vol[stem] = Number(rng.value);
        val.textContent = u.vol[stem] + '%';
        setSliderFill(rng);
      };

      const a = document.createElement('a');
      a.href = `/api/file/${j.id}/${encodeURIComponent(filesByStem[stem])}?dl=1`;
      a.title = 'Baixar ' + (STEM_LABEL[stem] || stem);
      const b = document.createElement('button');
      b.className = 'btn small icon ghost';
      b.innerHTML = DOWNLOAD_SVG;
      b.setAttribute('aria-label', 'Baixar ' + (STEM_LABEL[stem] || stem));
      a.appendChild(b);

      const dl = document.createElement('div');
      dl.className = 'sdl';
      dl.appendChild(a);

      row.append(cb, lab, rng, val, dl);
      stemsBox.appendChild(row);
    }

    // player
    const player = document.createElement('div');
    player.className = 'player';
    const pbtn = document.createElement('button');
    pbtn.className = 'btn primary pbtn';
    pbtn.dataset.play = j.id;
    const playing = state.player && state.player.jobId === j.id;
    pbtn.innerHTML = (playing ? '■ Pausar mix' : '▶ Ouvir mix');
    pbtn.onclick = () => togglePlay(j);
    const pinfo = document.createElement('span');
    pinfo.className = 'pinfo';
    pinfo.textContent = 'toca só as faixas marcadas, no volume escolhido';
    player.append(pbtn, pinfo);
    stemsBox.appendChild(player);

    // acoes
    const mkDl = (label, stem) => {
      if (!filesByStem[stem]) return null;
      const a = document.createElement('a');
      a.href = `/api/file/${j.id}/${encodeURIComponent(filesByStem[stem])}?dl=1`;
      const b = document.createElement('button');
      b.className = 'btn small ghost';
      b.textContent = label;
      a.appendChild(b);
      return a;
    };
    const vocalA = mkDl('Baixar só vocais', 'vocal');
    const musicA = mkDl('Baixar só música', 'music');
    if (vocalA) actions.appendChild(vocalA);
    if (musicA) actions.appendChild(musicA);

    const mixBtn = document.createElement('button');
    mixBtn.className = 'btn small primary';
    mixBtn.textContent = 'Baixar mix (WAV)';
    mixBtn.onclick = () => downloadMix(j);
    actions.appendChild(mixBtn);

    const zipBtn = document.createElement('button');
    zipBtn.className = 'btn small ghost';
    zipBtn.textContent = 'ZIP das marcadas';
    zipBtn.onclick = () => {
      const items = order.filter(s => getUi(j.id, s).sel[s]).map(s => ({ jobId: j.id, file: filesByStem[s] }));
      if (!items.length) return toast('Marque ao menos uma faixa.', 'error');
      downloadZip(items, baseName(j.name) + '_faixas');
    };
    actions.appendChild(zipBtn);
  }

  return card;
}

// ---------- audio: decode, tocar, render ----------
async function getBuffer(jobId, file) {
  const key = jobId + '/' + file;
  if (!state.buffers.has(key)) {
    const p = (async () => {
      const ab = await fetch(`/api/file/${jobId}/${encodeURIComponent(file)}`).then(r => r.arrayBuffer());
      return await getCtx().decodeAudioData(ab);
    })();
    state.buffers.set(key, p);
  }
  return state.buffers.get(key);
}

function stopPlayer() {
  if (!state.player) return;
  for (const s of state.player.sources) { try { s.stop(); } catch (_) {} }
  clearTimeout(state.player.timeout);
  const id = state.player.jobId;
  state.player = null;
  updatePlayButton(id);
}

function updatePlayButton(jobId) {
  for (const b of document.querySelectorAll(`.pbtn[data-play="${jobId}"]`)) {
    b.innerHTML = (state.player && state.player.jobId === jobId) ? '■ Pausar mix' : '▶ Ouvir mix';
  }
}

async function togglePlay(j) {
  if (state.player && state.player.jobId === j.id) { stopPlayer(); return; }
  stopPlayer();
  const ctx = getCtx();
  if (ctx.state === 'suspended') await ctx.resume();
  const selected = j.files.filter(f => {
    const u = getUi(j.id, f.stem);
    return u.sel[f.stem] && u.vol[f.stem] > 0;
  });
  if (!selected.length) return toast('Marque ao menos uma faixa com volume maior que zero.', 'error');
  const bufs = await Promise.all(selected.map(f => getBuffer(j.id, f.file)));
  const sources = [];
  let maxDur = 0;
  const start = ctx.currentTime + 0.06;
  selected.forEach((f, i) => {
    const src = ctx.createBufferSource();
    src.buffer = bufs[i];
    const g = ctx.createGain();
    g.gain.value = getUi(j.id, f.stem).vol[f.stem] / 100;
    src.connect(g).connect(ctx.destination);
    src.start(start);
    sources.push(src);
    maxDur = Math.max(maxDur, bufs[i].duration);
  });
  const timeout = setTimeout(() => {
    if (state.player && state.player.jobId === j.id) stopPlayer();
  }, (maxDur + 0.2) * 1000);
  state.player = { jobId: j.id, sources, timeout };
  updatePlayButton(j.id);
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
  const selected = j.files.filter(f => {
    const u = getUi(j.id, f.stem);
    return u.sel[f.stem] && u.vol[f.stem] > 0;
  });
  if (!selected.length) return toast('Marque ao menos uma faixa com volume maior que zero.', 'error');
  try {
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
  const r = await fetch('/api/zip', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items, name }),
  }).then(x => x.json());
  if (r.error) return toast('ZIP: ' + r.error, 'error');
  location.href = r.url;
}

function batchZip(stem) {
  const items = [];
  for (const j of state.jobs.values()) {
    if (j.status !== 'done' || !j.files) continue;
    const f = j.files.find(x => x.stem === stem);
    if (f) items.push({ jobId: j.id, file: f.file });
  }
  if (!items.length) return toast(`Nenhum stem de "${STEM_LABEL[stem]}" pronto ainda.`, 'error');
  downloadZip(items, stem === 'vocal' ? 'vocais' : 'musicas');
}

// ---------- init ----------
$('#picker').addEventListener('change', (e) => {
  addFiles([...e.target.files]);
  e.target.value = '';
});
const drop = $('#drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  addFiles([...e.dataTransfer.files]);
});
$('#go').onclick = queueAll;
$('#zipVocais').onclick = () => batchZip('vocal');
$('#zipMusicas').onclick = () => batchZip('music');

const es = new EventSource('/api/events');
es.addEventListener('jobs', (e) => {
  const d = JSON.parse(e.data);
  applyJobs(d.jobs);
  updateToolbar();
  refreshIp();
});

fetch('/api/jobs').then(r => r.json()).then(s => { applyJobs(s.jobs); updateToolbar(); });
refreshIp();
renderJobs();
