import SignalsmithStretch from './vendor/SignalsmithStretch.mjs';

const $ = (id) => document.getElementById(id);
const media = $('media');

// ---------- 保存（IndexedDB） ----------
const dbReady = new Promise((resolve, reject) => {
  const req = indexedDB.open('keychanger', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('tracks', { keyPath: 'id' }); // 曲の情報
    req.result.createObjectStore('files');                     // ファイル本体
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function db(store, mode, fn) {
  const d = await dbReady;
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const saveTrack = (t) => db('tracks', 'readwrite', (s) => s.put(t)).catch(() => toast('保存に失敗しました'));

// ---------- 状態 ----------
let tracks = [];
let current = null;          // 再生中の曲
let objectUrl = null;
let filter = 'all';
let abA = null, abB = null;
let seeking = false;
let loadSeq = 0;
const settings = Object.assign({ repeat: 'off', volume: 1, wake: false, sort: 'added' },
  JSON.parse(localStorage.getItem('settings') || '{}'));
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));

function newTrack(props) {
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    title: '', key: 0, cents: 0, speed: 1, vocalCut: false, origKey: '',
    fav: false, memo: '', marks: [], addedAt: Date.now(), playedAt: 0,
    ...props,
  };
}

// ---------- 音声処理 ----------
let ctx, source, gainNode, stretch, stretchLoading, vocalIn, vocalOut;

function initAudio() {
  // iPhoneのマナーモードでも音が出るようにする（対応端末のみ）
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
    source = ctx.createMediaElementSource(media);
    gainNode = ctx.createGain();
    gainNode.gain.value = settings.volume;
    media.volume = 1; // 以後の音量は gainNode で調整する
    gainNode.connect(ctx.destination);
    buildVocalCut();
    route();
  }
  if (ctx.state !== 'running') ctx.resume();
}

// 左右の差分をとって中央定位の声を弱める。低音は別経路で残す
function buildVocalCut() {
  vocalIn = ctx.createGain();
  vocalIn.channelCount = 2;
  vocalIn.channelCountMode = 'explicit';
  vocalOut = ctx.createGain();
  const split = ctx.createChannelSplitter(2);
  const invert = ctx.createGain();
  invert.gain.value = -1;
  const side = ctx.createGain();
  vocalIn.connect(split);
  split.connect(side, 0);
  split.connect(invert, 1);
  invert.connect(side);
  side.connect(vocalOut);
  const low = ctx.createBiquadFilter();
  low.type = 'lowpass';
  low.frequency.value = 160;
  vocalIn.connect(low);
  low.connect(vocalOut);
}

const shiftAmount = () => (current && current.type === 'file' ? current.key + current.cents / 100 : 0);

function loadStretch() {
  stretchLoading ||= (async () => {
    if (!ctx.audioWorklet) throw new Error('no worklet');
    const node = await SignalsmithStretch(ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    await node.configure({ blockMs: 100, intervalMs: 25, splitComputation: true });
    stretch = node;
  })().catch((e) => {
    console.error(e);
    stretchLoading = null;
    toast('キー変更を使えません。https で開いているか確認してください');
    throw e;
  });
  return stretchLoading;
}

// 原曲キーのときは加工を通さない（音質劣化と遅延なし）
async function route() {
  if (!ctx) return;
  const shift = shiftAmount();
  if (shift !== 0 && !stretch) {
    try { await loadStretch(); } catch { return; }
    return route();
  }
  source.disconnect();
  vocalOut.disconnect();
  if (stretch) stretch.disconnect();
  let head = source;
  if (current?.vocalCut) { source.connect(vocalIn); head = vocalOut; }
  if (shift !== 0) {
    head.connect(stretch);
    stretch.connect(gainNode);
    stretch.schedule({ active: true, semitones: shift });
  } else {
    head.connect(gainNode);
  }
}

// ---------- YouTube ----------
let yt = null, ytReady = null;

function loadYouTubeApi() {
  ytReady ||= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => {
      const player = new YT.Player('ytPlayer', {
        width: '100%', height: '100%',
        playerVars: { playsinline: 1, rel: 0 },
        events: {
          onReady: () => { yt = player; resolve(); },
          onStateChange: onYtState,
          onError: () => toast('この動画は埋め込み再生できません'),
        },
      });
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { ytReady = null; s.remove(); reject(new Error('offline')); };
    document.head.append(s);
  });
  return ytReady;
}

function onYtState(e) {
  if (current?.type !== 'yt') return;
  $('playBtn').textContent = e.data === 1 ? '⏸' : '▶';
  if (e.data === 1 || e.data === 5) { // 再生中・読み込み完了
    const title = yt.getVideoData?.().title;
    if (title && current.autoTitle) {
      current.title = title;
      current.autoTitle = false;
      saveTrack(current);
      showTrack();
      renderList();
    }
    yt.setPlaybackRate(current.speed);
    yt.setVolume(settings.volume * 100);
  }
  if (e.data === 0) onEnded();
}

function youtubeId(text) {
  try {
    const u = new URL(text.trim());
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1);
    else if (host === 'youtube.com') {
      id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1];
    }
    return /^[\w-]{11}$/.test(id || '') ? id : null;
  } catch { return null; }
}

// ---------- 再生の共通操作 ----------
const isYt = () => current?.type === 'yt';
const now = () => (isYt() ? yt?.getCurrentTime?.() || 0 : media.currentTime || 0);
const duration = () => {
  const d = isYt() ? yt?.getDuration?.() : media.duration;
  return Number.isFinite(d) ? d : 0;
};
const paused = () => (isYt() ? yt?.getPlayerState?.() !== 1 : media.paused);

function seekTo(t) {
  if (!current) return;
  t = Math.max(0, Math.min(t, duration() || t));
  if (isYt()) yt?.seekTo?.(t, true);
  else media.currentTime = t;
  updateTime(t);
}

function play() {
  if (!current) return showView('library');
  if (isYt()) return yt?.playVideo?.();
  initAudio();
  media.play().catch((e) => { if (e.name !== 'AbortError') toast('再生できませんでした。もう一度▶を押してください'); });
}
function pause() {
  if (isYt()) yt?.pauseVideo?.();
  else media.pause();
}
const togglePlay = () => (paused() ? play() : pause());

async function selectTrack(track, autoplay = true) {
  const seq = ++loadSeq;
  if (autoplay) initAudio(); // タップ直後に呼ぶ必要がある
  let blob = null;
  if (track.type === 'file') {
    blob = await db('files', 'readonly', (s) => s.get(track.id));
    if (seq !== loadSeq) return;
    if (!blob) return toast('ファイル本体がありません。同じファイルを追加し直してください');
  }
  media.pause();
  yt?.pauseVideo?.();
  current = track;
  abA = abB = null;
  track.playedAt = Date.now();
  saveTrack(track);
  $('stage').className = '';
  $('ytBox').hidden = track.type !== 'yt';
  $('playBtn').textContent = '▶';
  showTrack();
  renderList();
  updateTime(0);

  if (track.type === 'yt') {
    $('stage').classList.add('yt');
    media.removeAttribute('src');
    media.load();
    try { await loadYouTubeApi(); } catch { return toast('YouTubeに接続できません'); }
    if (seq !== loadSeq) return;
    if (autoplay) yt.loadVideoById(track.ytId);
    else yt.cueVideoById(track.ytId);
  } else {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(blob);
    media.src = objectUrl;
    applySpeed();
    route();
    if (autoplay) play();
  }
  setMediaSession();
}

// 今の絞り込み表示の順で前後の曲へ
function step(dir) {
  const list = visibleTracks();
  if (!list.length) return;
  const i = list.findIndex((t) => t.id === current?.id);
  selectTrack(list[(i + dir + list.length) % list.length]);
}

function onEnded() {
  if (abA !== null && abB === null) return (seekTo(abA), play());
  if (settings.repeat === 'one') return (seekTo(0), play());
  if (settings.repeat === 'all') return step(1);
}

// ---------- 画面表示 ----------
const fmt = (s) => {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const signed = (n) => (n > 0 ? `+${n}` : String(n));

const NOTES = ['C', 'C#', 'D', 'E♭', 'E', 'F', 'F#', 'G', 'A♭', 'A', 'B♭', 'B'];
function shiftedKeyName(orig, semis) {
  if (!orig) return '';
  const minor = orig.endsWith('m');
  const i = NOTES.indexOf(minor ? orig.slice(0, -1) : orig);
  return NOTES[(i + semis + 24) % 12] + (minor ? 'm' : '');
}

function showTrack() {
  const t = current;
  $('nowTitle').textContent = t ? t.title : '曲が選ばれていません';
  $('favBtn').textContent = t?.fav ? '★' : '☆';
  $('favBtn').classList.toggle('on', !!t?.fav);
  $('keyNum').textContent = signed(t?.key || 0);
  const name = shiftedKeyName(t?.origKey, t?.key || 0);
  $('keyName').textContent = name ? `${t.origKey} → ${name}` : (t?.key ? '半音単位' : '原曲キー');
  $('keyNote').hidden = t?.type !== 'yt';
  $('speed').value = t?.speed ?? 1;
  $('speedOut').textContent = `${(t?.speed ?? 1).toFixed(2)}x`;
  $('cents').value = t?.cents ?? 0;
  $('centsOut').textContent = signed(t?.cents ?? 0);
  $('cents').disabled = $('vocalCut').disabled = t?.type === 'yt';
  $('vocalCut').checked = !!t?.vocalCut;
  // 入力中の欄は上書きしない
  for (const [id, value] of [['titleInput', t?.title], ['memo', t?.memo], ['origKey', t?.origKey]]) {
    if (document.activeElement !== $(id)) $(id).value = value || '';
  }
  for (const id of ['favBtn', 'keyUp', 'keyDown', 'keyValue', 'titleInput', 'memo', 'origKey', 'markBtn', 'aBtn', 'bBtn', 'resetTone']) {
    $(id).disabled = !t;
  }
  $('repeatBtn').textContent = `繰返し: ${{ off: 'なし', one: '1曲', all: '全曲' }[settings.repeat]}`;
  showAb();
  renderMarks();
}

function showAb() {
  $('aBtn').classList.toggle('on', abA !== null);
  $('bBtn').classList.toggle('on', abB !== null);
  $('abLabel').textContent = abA === null ? '' : `A ${fmt(abA)} → B ${abB === null ? '末尾' : fmt(abB)}`;
}

function updateTime(t = now()) {
  const d = duration();
  if (!seeking) {
    $('seek').value = d ? Math.round((t / d) * 1000) : 0;
    $('curTime').textContent = fmt(t);
  }
  $('durTime').textContent = fmt(d);
}

setInterval(() => {
  if (!current || paused()) return;
  const t = now();
  if (abA !== null && abB !== null && t >= abB) return seekTo(abA);
  updateTime(t);
}, 100);

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function renderMarks() {
  $('marks').replaceChildren(...(current?.marks || []).map((m) => el('li', {},
    el('button', { textContent: `⚑ ${fmt(m.t)}　${m.label}`, onclick: () => { seekTo(m.t); play(); } }),
    el('button', {
      textContent: '✎', ariaLabel: '名前を変更',
      onclick: () => {
        const label = prompt('頭出しの名前（例：サビ）', m.label);
        if (label === null) return;
        m.label = label.trim();
        saveTrack(current);
        renderMarks();
      },
    }),
    el('button', {
      textContent: '✕', ariaLabel: '削除',
      onclick: () => {
        current.marks = current.marks.filter((x) => x !== m);
        saveTrack(current);
        renderMarks();
      },
    }),
  )));
}

function visibleTracks() {
  const q = $('search').value.trim().toLowerCase();
  const by = {
    added: (a, b) => b.addedAt - a.addedAt,
    played: (a, b) => b.playedAt - a.playedAt,
    title: (a, b) => a.title.localeCompare(b.title, 'ja'),
  }[settings.sort];
  return tracks
    .filter((t) => filter === 'all' || (filter === 'fav' ? t.fav : t.type === filter))
    .filter((t) => !q || `${t.title}\n${t.memo}`.toLowerCase().includes(q))
    .sort(by);
}

function renderList() {
  const rows = visibleTracks().map((t) => {
    const meta = [t.type === 'yt' ? 'YouTube' : 'ファイル', `キー ${signed(t.key)}`];
    if (t.speed !== 1) meta.push(`${t.speed.toFixed(2)}x`);
    if (t.hasFile === false) meta.push('要ファイル追加');
    if (t.memo) meta.push(t.memo.replace(/\n/g, ' '));
    return el('li', { className: t.id === current?.id ? 'current' : '' },
      el('button', { className: 'item', onclick: () => { showView('player'); selectTrack(t); } },
        el('span', { className: 'name', textContent: t.title }),
        el('span', { className: 'meta', textContent: meta.join('・') })),
      el('button', {
        className: 'icon', textContent: t.fav ? '★' : '☆', ariaLabel: 'お気に入り',
        onclick: () => { t.fav = !t.fav; saveTrack(t); showTrack(); renderList(); },
      }),
      el('button', { className: 'icon', textContent: '🗑', ariaLabel: '削除', onclick: () => removeTrack(t) }),
    );
  });
  $('list').replaceChildren(...(rows.length ? rows : [el('li', { className: 'empty', textContent: '曲がありません' })]));
}

async function removeTrack(t) {
  if (!confirm(`「${t.title}」を削除しますか？\nメモやキー設定も消えます。`)) return;
  await db('tracks', 'readwrite', (s) => s.delete(t.id));
  await db('files', 'readwrite', (s) => s.delete(t.id));
  tracks = tracks.filter((x) => x !== t);
  if (current === t) {
    loadSeq++;
    media.pause();
    media.removeAttribute('src');
    media.load();
    yt?.stopVideo?.();
    current = null;
    abA = abB = null;
    $('stage').className = '';
    $('ytBox').hidden = true;
    $('playBtn').textContent = '▶';
    updateTime(0);
    showTrack();
  }
  renderList();
  showStorage();
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3000);
}

function showView(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
  window.scrollTo(0, 0);
  if (name === 'settings') showStorage();
}

async function showStorage() {
  const e = await navigator.storage?.estimate?.();
  if (e) $('storageInfo').textContent = `使用中の保存容量: ${(e.usage / 1e6).toFixed(0)} MB / 上限の目安 ${(e.quota / 1e9).toFixed(1)} GB`;
}

// ---------- 曲の追加・バックアップ ----------
async function addFiles(files) {
  let added = 0, firstTrack = null;
  for (const file of files) {
    // 同じファイル（名前とサイズが一致）は設定を引き継ぐ
    let track = tracks.find((t) => t.type === 'file' && t.name === file.name && t.size === file.size);
    const isNew = !track;
    track ||= newTrack({ type: 'file', name: file.name, size: file.size, title: file.name.replace(/\.[^.]+$/, '') });
    try {
      await db('files', 'readwrite', (s) => s.put(file, track.id));
    } catch {
      toast('保存容量が足りないため追加できませんでした');
      break;
    }
    delete track.hasFile;
    await saveTrack(track);
    if (isNew) tracks.push(track);
    firstTrack ||= track;
    added++;
  }
  navigator.storage?.persist?.();
  renderList();
  if (added) toast(`${added}件追加しました`);
  if (!current && firstTrack) selectTrack(firstTrack, false);
}

function addYouTube() {
  const ytId = youtubeId($('ytUrl').value);
  if (!ytId) return toast('YouTubeのURLを確認してください');
  let track = tracks.find((t) => t.ytId === ytId);
  if (!track) {
    track = newTrack({ type: 'yt', ytId, title: `YouTube ${ytId}`, autoTitle: true });
    tracks.push(track);
    saveTrack(track);
  }
  $('ytUrl').value = '';
  showView('player');
  selectTrack(track, false);
}

function exportBackup() {
  const blob = new Blob([JSON.stringify({ app: 'keychanger', tracks }, null, 1)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `keychanger-backup-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { /* 下で判定 */ }
  if (data?.app !== 'keychanger' || !Array.isArray(data.tracks)) return toast('このアプリのバックアップではありません');
  let count = 0;
  for (const raw of data.tracks) {
    if (!raw?.id || !['file', 'yt'].includes(raw.type)) continue;
    const t = newTrack(raw);
    const same = tracks.find((x) => x.id === t.id
      || (t.type === 'yt' ? x.ytId === t.ytId : x.name === t.name && x.size === t.size));
    if (same) Object.assign(same, t, { id: same.id, hasFile: same.hasFile });
    else {
      if (t.type === 'file') t.hasFile = false;
      tracks.push(t);
    }
    await saveTrack(same || t);
    count++;
  }
  showTrack();
  route();
  renderList();
  toast(`${count}件読み込みました`);
}

// ---------- ロック画面の操作・画面ON ----------
function setMediaSession() {
  if (!('mediaSession' in navigator) || !current) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: current.title, artist: `キー ${signed(current.key)}` });
}
if ('mediaSession' in navigator) {
  const handlers = {
    play, pause,
    seekbackward: () => seekTo(now() - 5),
    seekforward: () => seekTo(now() + 5),
    seekto: (d) => seekTo(d.seekTime),
    previoustrack: () => step(-1),
    nexttrack: () => step(1),
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* 未対応 */ }
  }
}

let wakeLock = null;
async function updateWakeLock() {
  const want = settings.wake && current && !paused() && document.visibilityState === 'visible';
  try {
    if (want && (!wakeLock || wakeLock.released)) wakeLock = await navigator.wakeLock?.request('screen');
    else if (!want && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* 省電力モードなどでは拒否される */ }
}
setInterval(updateWakeLock, 2000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ctx && !media.paused) ctx.resume();
});

// ---------- 操作の割り当て ----------
function update(changes) {
  if (!current) return;
  Object.assign(current, changes);
  saveTrack(current);
  showTrack();
  renderList();
}

function applySpeed() {
  const speed = current?.speed ?? 1;
  media.preservesPitch = media.webkitPreservesPitch = true;
  media.defaultPlaybackRate = media.playbackRate = speed;
  if (isYt()) yt?.setPlaybackRate?.(speed);
}

function changeKey(delta) {
  if (!current) return;
  const key = Math.max(-12, Math.min(12, delta === 0 ? 0 : current.key + delta));
  if (current.type === 'file') initAudio();
  update({ key });
  route();
  setMediaSession();
}

function holdToScan(button, dir) {
  let timer = null, repeat = null, scanned = false;
  const stop = () => { clearTimeout(timer); clearInterval(repeat); };
  button.addEventListener('pointerdown', (e) => {
    button.setPointerCapture(e.pointerId);
    scanned = false;
    stop();
    timer = setTimeout(() => {
      scanned = true;
      repeat = setInterval(() => seekTo(now() + dir * 2), 200);
    }, 300);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(type, stop);
  button.addEventListener('click', () => { if (!scanned) seekTo(now() + dir * 10); }); // 短く押すと10秒
  button.addEventListener('contextmenu', (e) => e.preventDefault());
}

$('playBtn').onclick = togglePlay;
media.onclick = togglePlay;
$('audioArt').onclick = togglePlay;
$('back5').onclick = () => seekTo(now() - 5);
$('fwd5').onclick = () => seekTo(now() + 5);
holdToScan($('rewBtn'), -1);
holdToScan($('ffBtn'), 1);
$('prevBtn').onclick = () => (now() > 3 ? seekTo(0) : step(-1));
$('nextBtn').onclick = () => step(1);

$('seek').oninput = () => { seeking = true; $('curTime').textContent = fmt(($('seek').value / 1000) * duration()); };
$('seek').onchange = () => { seeking = false; seekTo(($('seek').value / 1000) * duration()); };

$('keyUp').onclick = () => changeKey(1);
$('keyDown').onclick = () => changeKey(-1);
$('keyValue').onclick = () => changeKey(0);

$('speed').oninput = () => { update({ speed: Number($('speed').value) }); applySpeed(); };
$('cents').oninput = () => { if (current) { initAudio(); update({ cents: Number($('cents').value) }); route(); } };
$('vocalCut').onchange = () => { if (current) { initAudio(); update({ vocalCut: $('vocalCut').checked }); route(); } };
$('volume').value = settings.volume;
$('volOut').textContent = `${Math.round(settings.volume * 100)}%`;
$('volume').oninput = () => {
  settings.volume = Number($('volume').value);
  $('volOut').textContent = `${Math.round(settings.volume * 100)}%`;
  if (gainNode) gainNode.gain.value = settings.volume;
  else media.volume = settings.volume;
  yt?.setVolume?.(settings.volume * 100);
  saveSettings();
};
$('resetTone').onclick = () => { update({ key: 0, cents: 0, speed: 1, vocalCut: false }); applySpeed(); route(); };

$('favBtn').onclick = () => update({ fav: !current.fav });
$('titleInput').onchange = () => update({ title: $('titleInput').value.trim() || current.title, autoTitle: false });
$('memo').oninput = () => update({ memo: $('memo').value });
$('origKey').append(el('option', { value: '', textContent: '未設定' }),
  ...['', 'm'].flatMap((m) => NOTES.map((n) => el('option', { value: n + m, textContent: n + m }))));
$('origKey').onchange = () => update({ origKey: $('origKey').value });

$('aBtn').onclick = () => { abA = now(); if (abB !== null && abB <= abA) abB = null; showAb(); };
$('bBtn').onclick = () => {
  const t = now();
  if (abA === null) abA = 0;
  if (t <= abA + 0.5) return toast('B点はA点より後にしてください');
  abB = t;
  showAb();
  seekTo(abA);
};
$('abClear').onclick = () => { abA = abB = null; showAb(); };
$('repeatBtn').onclick = () => {
  settings.repeat = { off: 'one', one: 'all', all: 'off' }[settings.repeat];
  saveSettings();
  showTrack();
};
$('markBtn').onclick = () => {
  current.marks.push({ t: now(), label: `目印${current.marks.length + 1}` });
  current.marks.sort((a, b) => a.t - b.t);
  saveTrack(current);
  renderMarks();
};

media.addEventListener('play', () => { $('playBtn').textContent = '⏸'; });
media.addEventListener('pause', () => { if (!isYt()) $('playBtn').textContent = '▶'; });
media.addEventListener('ended', onEnded);
media.addEventListener('seeked', () => updateTime());
media.addEventListener('loadedmetadata', () => {
  $('stage').classList.toggle('video', media.videoWidth > 0);
  updateTime();
});
media.addEventListener('error', () => {
  if (media.getAttribute('src')) toast('この端末では再生できない形式です（mp3 / m4a / mp4 がおすすめ）');
});

$('fileInput').onchange = async (e) => { await addFiles([...e.target.files]); e.target.value = ''; };
$('ytAdd').onclick = addYouTube;
$('ytUrl').onkeydown = (e) => { if (e.key === 'Enter') addYouTube(); };
$('search').oninput = renderList;
$('sort').value = settings.sort;
$('sort').onchange = () => { settings.sort = $('sort').value; saveSettings(); renderList(); };
document.querySelectorAll('.chips button').forEach((b) => {
  b.onclick = () => {
    filter = b.dataset.filter;
    document.querySelectorAll('.chips button').forEach((x) => x.classList.toggle('on', x === b));
    renderList();
  };
});
document.querySelectorAll('nav button').forEach((b) => { b.onclick = () => showView(b.dataset.view); });

$('wake').checked = settings.wake;
$('wake').onchange = () => { settings.wake = $('wake').checked; saveSettings(); updateWakeLock(); };
$('exportBtn').onclick = exportBackup;
$('importInput').onchange = async (e) => { if (e.target.files[0]) await importBackup(e.target.files[0]); e.target.value = ''; };

// ---------- 起動 ----------
media.volume = settings.volume;
showTrack();
db('tracks', 'readonly', (s) => s.getAll())
  .then((all) => { tracks = all; renderList(); if (!all.length) showView('library'); })
  .catch(() => toast('保存領域を開けません（プライベートモードでは使えないことがあります）'));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
