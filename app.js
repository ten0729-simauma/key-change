import SignalsmithStretch from './vendor/SignalsmithStretch.mjs';

const $ = (id) => document.getElementById(id);
const media = $('media');

// ---------- 保存（IndexedDB） ----------
const dbReady = new Promise((resolve, reject) => {
  const req = indexedDB.open('keychanger', 2);
  req.onupgradeneeded = () => {
    const d = req.result;
    const has = (name) => d.objectStoreNames.contains(name);
    if (!has('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });   // 曲の情報
    if (!has('files')) d.createObjectStore('files');                        // ファイル本体
    if (!has('folders')) d.createObjectStore('folders', { keyPath: 'id' }); // フォルダ
  };
  req.onblocked = () => toast('このアプリを開いている他の画面を閉じてください');
  req.onsuccess = () => {
    req.result.onversionchange = () => req.result.close();
    resolve(req.result);
  };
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
const save = (store, value) => db(store, 'readwrite', (s) => s.put(value)).catch(() => toast('保存に失敗しました'));
const saveTrack = (t) => save('tracks', t);
const saveFolder = (f) => save('folders', f);

// ---------- 状態 ----------
let tracks = [];
let folders = [];
let current = null;          // 再生中の曲
let objectUrl = null;
let view = 'all';            // ライブラリで開いている場所：'all' / 'fav' / フォルダID
let queue = 'all';           // 前後の曲をたどる場所
let reordering = false;
let abA = null, abB = null;
let seeking = false;
let loadSeq = 0;
const settings = Object.assign({ repeat: 'off', volume: 1, wake: false, sort: 'added', lyricsSize: 22 },
  JSON.parse(localStorage.getItem('settings') || '{}'));
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
function newTrack(props) {
  return {
    id: newId(), type: 'file',
    title: '', key: 0, cents: 0, speed: 1, vocalCut: false, origKey: '',
    fav: false, memo: '', lyrics: '', marks: [], addedAt: Date.now(), playedAt: 0,
    ...props,
  };
}

const folderOf = (id) => folders.find((f) => f.id === id);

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

const shiftAmount = () => (current ? current.key + current.cents / 100 : 0);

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

// ---------- 再生 ----------
const now = () => media.currentTime || 0;
const duration = () => (Number.isFinite(media.duration) ? media.duration : 0);

function seekTo(t) {
  if (!current) return;
  t = Math.max(0, Math.min(t, duration() || t));
  media.currentTime = t;
  updateTime(t);
}

function play() {
  if (!current) return showView('library');
  initAudio();
  media.play().catch((e) => { if (e.name !== 'AbortError') toast('再生できませんでした。もう一度▶を押してください'); });
}
const pause = () => media.pause();
const togglePlay = () => (media.paused ? play() : pause());

async function selectTrack(track, autoplay = true) {
  const seq = ++loadSeq;
  if (autoplay) initAudio(); // タップ直後に呼ぶ必要がある
  const blob = await db('files', 'readonly', (s) => s.get(track.id));
  if (seq !== loadSeq) return;
  if (!blob) return toast('ファイル本体がありません。同じファイルを追加し直してください');
  media.pause();
  current = track;
  abA = abB = null;
  track.playedAt = Date.now();
  saveTrack(track);
  $('stage').className = '';
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(blob);
  media.src = objectUrl;
  applySpeed();
  route();
  showTrack();
  renderLibrary();
  updateTime(0);
  setPlayIcon();
  setMediaSession();
  if (autoplay) play();
}

// 場所（すべて・お気に入り・フォルダ）に入っている曲を順番どおりに返す
function tracksIn(place) {
  const folder = folderOf(place);
  if (folder) return folder.items.map((id) => tracks.find((t) => t.id === id)).filter(Boolean);
  const by = {
    added: (a, b) => b.addedAt - a.addedAt,
    played: (a, b) => b.playedAt - a.playedAt,
    title: (a, b) => a.title.localeCompare(b.title, 'ja'),
  }[settings.sort];
  return tracks.filter((t) => place !== 'fav' || t.fav).sort(by);
}

// 再生開始時に順番を固定する（「最近再生」順が再生のたびに入れ替わらないように）
let order = [];
function playFrom(place, track) {
  queue = place;
  order = tracksIn(place).map((t) => t.id);
  showView('player');
  selectTrack(track);
}

function queueTracks() {
  // フォルダは編集後の順番をそのまま使う
  if (folderOf(queue)) return tracksIn(queue);
  const list = order.map((id) => tracks.find((t) => t.id === id)).filter(Boolean);
  return list.length ? list : tracksIn('all');
}

function step(dir) {
  const list = queueTracks();
  if (!list.length) return;
  const i = list.findIndex((t) => t.id === current?.id);
  selectTrack(list[(i + dir + list.length) % list.length]);
}

function onEnded() {
  if (abA !== null && abB === null) return (seekTo(abA), play());
  if (settings.repeat === 'one') return (seekTo(0), play());
  if (settings.repeat === 'all') return step(1);
  // フォルダ再生中は最後の曲まで続けて流す
  if (folderOf(queue)) {
    const list = queueTracks();
    const i = list.findIndex((t) => t.id === current?.id);
    if (i >= 0 && i < list.length - 1) selectTrack(list[i + 1]);
  }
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
  const folder = folderOf(queue);
  const pos = folder && t ? folder.items.indexOf(t.id) : -1;
  $('queueLabel').textContent = pos >= 0 ? `📁 ${folder.name}　${pos + 1} / ${folder.items.length}` : '';
  $('favBtn').textContent = t?.fav ? '★' : '☆';
  $('favBtn').classList.toggle('on', !!t?.fav);
  $('keyNum').textContent = signed(t?.key || 0);
  const name = shiftedKeyName(t?.origKey, t?.key || 0);
  $('keyName').textContent = name ? `${t.origKey} → ${name}` : (t?.key ? '半音単位' : '原曲キー');
  $('speed').value = t?.speed ?? 1;
  $('speedOut').textContent = `${(t?.speed ?? 1).toFixed(2)}x`;
  $('cents').value = t?.cents ?? 0;
  $('centsOut').textContent = signed(t?.cents ?? 0);
  $('vocalCut').checked = !!t?.vocalCut;
  // 入力中の欄は上書きしない
  for (const [id, value] of [['lyrics', t?.lyrics], ['memo', t?.memo], ['origKey', t?.origKey]]) {
    if (document.activeElement !== $(id)) $(id).value = value || '';
  }
  for (const id of ['renameBtn', 'folderBtn', 'favBtn', 'keyUp', 'keyDown', 'keyValue', 'lyrics', 'lyricsOpen',
    'memo', 'origKey', 'markBtn', 'aBtn', 'bBtn', 'resetTone']) {
    $(id).disabled = !t;
  }
  $('repeatBtn').textContent = `繰返し: ${{ off: 'なし', one: '1曲', all: '全曲' }[settings.repeat]}`;
  showAb();
  renderMarks();
}

function setPlayIcon() {
  $('playBtn').textContent = $('lyPlay').textContent = media.paused ? '▶' : '⏸';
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
  if (!current || media.paused) return;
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

// ---------- ライブラリ ----------
function renderLibrary() {
  if (view !== 'all' && view !== 'fav' && !folderOf(view)) view = 'all';
  const folder = folderOf(view);
  if (!folder) reordering = false;

  const chip = (id, label) => el('button', {
    textContent: label, className: view === id ? 'on' : '',
    onclick: () => { view = id; reordering = false; renderLibrary(); },
  });
  $('folderBar').replaceChildren(
    chip('all', 'すべて'),
    chip('fav', '★お気に入り'),
    ...folders.map((f) => chip(f.id, `📁 ${f.name}`)),
    el('button', { textContent: '＋フォルダ', className: 'newfolder', onclick: () => { const f = createFolder(); if (f) { view = f.id; renderLibrary(); } } }),
  );

  $('folderTools').hidden = !folder;
  $('reorderBtn').textContent = reordering ? '順番の変更を終了' : '順番を変える';
  $('reorderBtn').classList.toggle('on', reordering);
  $('sort').hidden = !!folder;
  $('search').hidden = reordering;

  const q = reordering ? '' : $('search').value.trim().toLowerCase();
  const list = tracksIn(view).filter((t) => !q || `${t.title}\n${t.memo}\n${t.lyrics || ''}`.toLowerCase().includes(q));

  const rows = list.map((t, i) => {
    const meta = [`キー ${signed(t.key)}`];
    if (t.speed !== 1) meta.push(`${t.speed.toFixed(2)}x`);
    if (t.hasFile === false) meta.push('要ファイル追加');
    if (t.lyrics) meta.push('歌詞あり');
    if (t.memo) meta.push(t.memo.replace(/\n/g, ' '));
    const buttons = reordering ? [
      el('button', { className: 'icon', textContent: '↑', ariaLabel: '上へ', disabled: i === 0, onclick: () => move(folder, t.id, -1) }),
      el('button', { className: 'icon', textContent: '↓', ariaLabel: '下へ', disabled: i === list.length - 1, onclick: () => move(folder, t.id, 1) }),
    ] : [
      el('button', {
        className: 'icon', textContent: t.fav ? '★' : '☆', ariaLabel: 'お気に入り',
        onclick: () => { t.fav = !t.fav; saveTrack(t); showTrack(); renderLibrary(); },
      }),
      el('button', { className: 'icon', textContent: '⋯', ariaLabel: 'メニュー', onclick: () => trackMenu(t) }),
    ];
    return el('li', { className: t.id === current?.id ? 'current' : '' },
      el('button', { className: 'item', onclick: () => playFrom(view, t) },
        el('span', { className: 'name', textContent: t.title }),
        el('span', { className: 'meta', textContent: meta.join('・') })),
      ...buttons,
    );
  });
  const empty = folder && !folder.items.length ? '「曲を追加」で、このフォルダに曲を入れてください' : '曲がありません';
  $('list').replaceChildren(...(rows.length ? rows : [el('li', { className: 'empty', textContent: empty })]));
}

function refresh() {
  renderLibrary();
  showTrack();
}

// ---------- フォルダ・曲の操作 ----------
function createFolder() {
  const name = prompt('新しいフォルダの名前')?.trim();
  if (!name) return null;
  const folder = { id: newId(), name, items: [], createdAt: Date.now() };
  folders.push(folder);
  saveFolder(folder);
  return folder;
}

function setInFolder(folder, trackId, on) {
  folder.items = folder.items.filter((id) => id !== trackId);
  if (on) folder.items.push(trackId);
  saveFolder(folder);
}

function move(folder, trackId, dir) {
  const i = folder.items.indexOf(trackId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= folder.items.length) return;
  [folder.items[i], folder.items[j]] = [folder.items[j], folder.items[i]];
  saveFolder(folder);
  refresh();
}

function renameTrack(t) {
  const title = prompt('曲の名前（このアプリ内の表示名です）', t.title)?.trim();
  if (!title) return;
  t.title = title;
  saveTrack(t);
  refresh();
  if (t === current) setMediaSession();
}

function openSheet(title, ...content) {
  $('sheetTitle').textContent = title;
  $('sheetBody').replaceChildren(...content);
  if (!$('sheet').open) $('sheet').showModal();
}
const closeSheet = () => $('sheet').close();

const checkRow = (label, checked, onchange) => {
  const input = el('input', { type: 'checkbox', checked });
  input.onchange = () => onchange(input.checked);
  return el('label', { className: 'pick' }, input, el('span', { textContent: label }));
};

// この曲を入れるフォルダを選ぶ
function folderPicker(t) {
  openSheet(`「${t.title}」を入れるフォルダ`,
    ...folders.map((f) => checkRow(f.name, f.items.includes(t.id), (on) => { setInFolder(f, t.id, on); refresh(); })),
    el('button', {
      textContent: '＋ 新しいフォルダ',
      onclick: () => {
        const f = createFolder();
        if (!f) return;
        setInFolder(f, t.id, true);
        refresh();
        folderPicker(t);
      },
    }),
  );
}

// フォルダに入れる曲を選ぶ
function songPicker(folder) {
  const all = tracksIn('all');
  openSheet(`「${folder.name}」に入れる曲`,
    ...(all.length
      ? all.map((t) => checkRow(t.title, folder.items.includes(t.id), (on) => { setInFolder(folder, t.id, on); refresh(); }))
      : [el('p', { className: 'note', textContent: '先に「＋ 音声・動画を追加」で曲を登録してください' })]),
  );
}

function trackMenu(t) {
  const folder = folderOf(view);
  const item = (label, fn) => el('button', { textContent: label, onclick: fn });
  openSheet(t.title,
    item('✎ 名前を変更', () => { closeSheet(); renameTrack(t); }),
    item('📁 フォルダに追加', () => folderPicker(t)),
    ...(folder ? [item('このフォルダから外す', () => { setInFolder(folder, t.id, false); closeSheet(); refresh(); })] : []),
    item('🗑 曲を削除', () => { closeSheet(); removeTrack(t); }),
  );
}

async function removeTrack(t) {
  if (!confirm(`「${t.title}」を削除しますか？\n歌詞・メモ・キー設定も消えます。`)) return;
  await db('tracks', 'readwrite', (s) => s.delete(t.id));
  await db('files', 'readwrite', (s) => s.delete(t.id));
  tracks = tracks.filter((x) => x !== t);
  for (const f of folders) if (f.items.includes(t.id)) setInFolder(f, t.id, false);
  if (current === t) {
    loadSeq++;
    media.pause();
    media.removeAttribute('src');
    media.load();
    current = null;
    abA = abB = null;
    $('stage').className = '';
    setPlayIcon();
    updateTime(0);
  }
  refresh();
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
  const folder = folderOf(view); // フォルダを開いて追加したら、そのフォルダにも入れる
  let added = 0, firstTrack = null;
  for (const file of files) {
    // 同じファイル（名前とサイズが一致）は設定を引き継ぐ
    let track = tracks.find((t) => t.name === file.name && t.size === file.size);
    const isNew = !track;
    track ||= newTrack({ name: file.name, size: file.size, title: file.name.replace(/\.[^.]+$/, '') });
    try {
      await db('files', 'readwrite', (s) => s.put(file, track.id));
    } catch {
      toast('保存容量が足りないため追加できませんでした');
      break;
    }
    delete track.hasFile;
    await saveTrack(track);
    if (isNew) tracks.push(track);
    if (folder && !folder.items.includes(track.id)) setInFolder(folder, track.id, true);
    firstTrack ||= track;
    added++;
  }
  navigator.storage?.persist?.();
  refresh();
  if (added) toast(`${added}件追加しました`);
  if (!current && firstTrack) selectTrack(firstTrack, false);
}

function exportBackup() {
  const blob = new Blob([JSON.stringify({ app: 'keychanger', tracks, folders }, null, 1)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `keychanger-backup-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { /* 下で判定 */ }
  if (data?.app !== 'keychanger' || !Array.isArray(data.tracks)) return toast('このアプリのバックアップではありません');
  const idMap = new Map(); // バックアップ内のID → この端末のID
  for (const raw of data.tracks) {
    if (!raw?.id || raw.type !== 'file') continue;
    const t = newTrack(raw);
    const same = tracks.find((x) => x.id === t.id || (x.name === t.name && x.size === t.size));
    if (same) Object.assign(same, t, { id: same.id, hasFile: same.hasFile });
    else {
      t.hasFile = false;
      tracks.push(t);
    }
    idMap.set(raw.id, (same || t).id);
    await saveTrack(same || t);
  }
  for (const raw of Array.isArray(data.folders) ? data.folders : []) {
    if (!raw?.id || !Array.isArray(raw.items)) continue;
    let f = folders.find((x) => x.id === raw.id || x.name === raw.name);
    if (!f) folders.push((f = { id: raw.id, name: String(raw.name), items: [], createdAt: raw.createdAt || Date.now() }));
    const restored = raw.items.map((id) => idMap.get(id)).filter(Boolean);
    f.items = [...new Set([...restored, ...f.items])];
    await saveFolder(f);
  }
  refresh();
  route();
  toast(`${idMap.size}曲読み込みました`);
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
  // 歌詞の大きな表示中は、止めていても画面を消さない
  const want = document.visibilityState === 'visible'
    && ($('lyricsView').open || (settings.wake && current && !media.paused));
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
  renderLibrary();
}

function applySpeed() {
  media.preservesPitch = media.webkitPreservesPitch = true;
  media.defaultPlaybackRate = media.playbackRate = current?.speed ?? 1;
}

function changeKey(delta) {
  if (!current) return;
  const key = Math.max(-12, Math.min(12, delta === 0 ? 0 : current.key + delta));
  initAudio();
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

$('playBtn').onclick = $('lyPlay').onclick = togglePlay;
media.onclick = togglePlay;
$('audioArt').onclick = togglePlay;
$('back5').onclick = $('lyBack').onclick = () => seekTo(now() - 5);
$('fwd5').onclick = $('lyFwd').onclick = () => seekTo(now() + 5);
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
  saveSettings();
};
$('resetTone').onclick = () => { update({ key: 0, cents: 0, speed: 1, vocalCut: false }); applySpeed(); route(); };

$('renameBtn').onclick = () => renameTrack(current);
$('folderBtn').onclick = () => folderPicker(current);
$('favBtn').onclick = () => update({ fav: !current.fav });
$('lyrics').oninput = () => update({ lyrics: $('lyrics').value });
$('memo').oninput = () => update({ memo: $('memo').value });
$('origKey').append(el('option', { value: '', textContent: '未設定' }),
  ...['', 'm'].flatMap((m) => NOTES.map((n) => el('option', { value: n + m, textContent: n + m }))));
$('origKey').onchange = () => update({ origKey: $('origKey').value });

const applyLyricsSize = () => { $('lyricsText').style.fontSize = `${settings.lyricsSize}px`; };
const resizeLyrics = (d) => {
  settings.lyricsSize = Math.max(14, Math.min(48, settings.lyricsSize + d));
  applyLyricsSize();
  saveSettings();
};
function showLyrics() {
  $('lyricsTitle').textContent = current.title;
  $('lyricsText').textContent = current.lyrics || '歌詞がまだ入力されていません';
}
$('lyricsOpen').onclick = () => {
  showLyrics();
  applyLyricsSize();
  $('lyricsView').showModal();
  $('lyricsText').scrollTop = 0;
  updateWakeLock();
};
$('lyricsClose').onclick = () => $('lyricsView').close();
$('fontDown').onclick = () => resizeLyrics(-2);
$('fontUp').onclick = () => resizeLyrics(2);
$('sheetClose').onclick = closeSheet;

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

media.addEventListener('play', setPlayIcon);
media.addEventListener('pause', setPlayIcon);
media.addEventListener('ended', onEnded);
media.addEventListener('seeked', () => updateTime());
media.addEventListener('loadedmetadata', () => {
  $('stage').classList.toggle('video', media.videoWidth > 0);
  if ($('lyricsView').open) showLyrics(); // 次の曲に移ったら歌詞も切り替える
  updateTime();
});
media.addEventListener('error', () => {
  if (media.getAttribute('src')) toast('この端末では再生できない形式です（mp3 / m4a / mp4 がおすすめ）');
});

$('fileInput').onchange = async (e) => { await addFiles([...e.target.files]); e.target.value = ''; };
$('search').oninput = renderLibrary;
$('sort').value = settings.sort;
$('sort').onchange = () => { settings.sort = $('sort').value; saveSettings(); renderLibrary(); };
$('playAll').onclick = () => {
  const first = tracksIn(view)[0];
  if (first) playFrom(view, first);
  else toast('このフォルダにはまだ曲がありません');
};
$('addSongs').onclick = () => songPicker(folderOf(view));
$('reorderBtn').onclick = () => { reordering = !reordering; renderLibrary(); };
$('renameFolder').onclick = () => {
  const f = folderOf(view);
  const name = prompt('フォルダの名前', f.name)?.trim();
  if (!name) return;
  f.name = name;
  saveFolder(f);
  refresh();
};
$('deleteFolder').onclick = async () => {
  const f = folderOf(view);
  if (!confirm(`フォルダ「${f.name}」を削除しますか？\n中の曲は「すべて」に残ります。`)) return;
  await db('folders', 'readwrite', (s) => s.delete(f.id));
  folders = folders.filter((x) => x !== f);
  view = 'all';
  refresh();
};
document.querySelectorAll('nav button').forEach((b) => { b.onclick = () => showView(b.dataset.view); });

$('wake').checked = settings.wake;
$('wake').onchange = () => { settings.wake = $('wake').checked; saveSettings(); updateWakeLock(); };
$('exportBtn').onclick = exportBackup;
$('importInput').onchange = async (e) => { if (e.target.files[0]) await importBackup(e.target.files[0]); e.target.value = ''; };

// ---------- 起動 ----------
media.volume = settings.volume;
showTrack();
Promise.all([
  db('tracks', 'readonly', (s) => s.getAll()),
  db('folders', 'readonly', (s) => s.getAll()),
]).then(([t, f]) => {
  tracks = t.filter((x) => x.type === 'file'); // 以前の版で登録したYouTubeの項目は表示しない
  folders = f.sort((a, b) => a.createdAt - b.createdAt);
  refresh();
  if (!tracks.length) showView('library');
}).catch(() => toast('保存領域を開けません（プライベートモードでは使えないことがあります）'));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
