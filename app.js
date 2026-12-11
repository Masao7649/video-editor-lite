'use strict';
/* Video Editor Lite — CapCut-style mobile editor, rebuilt clean.
   Rules baked in from the old app's lessons:
   - .hidden CSS rule exists (style.css line 1); never delete it.
   - AudioContext is created LAZILY on a user gesture (play/export) only, NEVER at load.
     Connecting videoEl to a suspended AudioContext at load gates iOS video loading (black video).
   - Audio fetched from a URL is decoded with a SEPARATE decode-only AudioContext.
   - No service worker. Assets load with ?v=N so updates are never served stale.
   - PREVIEW = the real <video> element (hardware-decoded, GPU-composited), NOT a canvas.
     Canvas is only drawn during EXPORT (to bake filters/text into the recording).
     Drawing every frame to a canvas for preview is what made playback stutter.
     Filters go on the video via CSS filter (GPU), text overlays are HTML divs over it.
*/

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function fmt(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}
function fmt1(s) {
  if (!isFinite(s) || s < 0) s = 0;
  return s.toFixed(1) + 's';
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
}

/* ---------------- State ---------------- */
let videoReady = false;
let videoMeta = null; // {duration, width, height}
let videoFile = null; // File video gốc (để giải mã âm thanh khi xuất ngoại tuyến)
let segments = [];    // [{srcStart, srcEnd}] in video seconds
let selSeg = -1;
let texts = [];       // {id, text, start, end, position, align, size, color, anim}
let nextTextId = 1;
let selTextId = null;
let speed = 1;
let ratio = 'orig', rotation = 0, flipH = false;
let filterState = { preset: 'orig', brightness: 100, contrast: 100, saturate: 100 };
let music = null;     // {name, buffer, duration, volume, speed, loop, trimStart, trimEnd, offset}
let muteOriginal = false; // tắt âm clip gốc (chỉ nghe nhạc nền/lời thoại)
let musicPlaying = false, musicStartedAt = 0;
let playing = false, timelineTime = 0;
let playSegIdx = 0; // đoạn đang phát — tick đọc giờ từ chính video, không tự đếm
let activeTool = null;
let history = [], histIdx = -1;

const videoEl = $('videoEl');
const stage = $('stage');
const ctx = stage.getContext('2d');

const PALETTE = ['#dbeafe', '#ffe4e6', '#fef3c7', '#e0e7ff', '#d1fae5', '#f3e8ff'];
const TEXT_COLORS = ['#ffffff', '#000000', '#ff4757', '#ffa502', '#2ed573', '#1e90ff', '#eccc68', '#ff6b81'];
const FILTERS = {
  orig: 'Gốc', sang: 'Sáng', am: 'Ấm', lanh: 'Lạnh',
  den_trang: 'Đen trắng', song_dong: 'Sống động', co_dien: 'Cổ điển',
};
const RATIO_SIZES = { '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [720, 720] };

/* ---------------- Audio (lazy — never at load) ---------------- */
let audioCtx = null, videoSrcNode = null, videoGain = null, musicGain = null, exportDest = null, masterComp = null;

async function ensureAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') { try { await audioCtx.resume(); } catch (e) {} }
    return audioCtx;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) { toast('Trình duyệt không hỗ trợ âm thanh nâng cao.'); return null; }
  audioCtx = new AC();
  exportDest = audioCtx.createMediaStreamDestination();
  videoGain = audioCtx.createGain();
  musicGain = audioCtx.createGain();
  // Bộ nén chống vỡ tiếng: tiếng gốc (gain 1.0) + nhạc nền (tới 0.9) trộn vào nhau
  // có thể vượt quá 0dB gây rè/vỡ tiếng khi xuất. Cho cả hai đi qua compressor
  // để giữ mức âm lượng trong giới hạn, tiếng rõ hơn.
  masterComp = audioCtx.createDynamicsCompressor();
  masterComp.threshold.value = -12;
  masterComp.knee.value = 20;
  masterComp.ratio.value = 8;
  masterComp.attack.value = 0.003;
  masterComp.release.value = 0.25;
  videoGain.connect(masterComp);
  musicGain.connect(masterComp);
  masterComp.connect(audioCtx.destination);
  masterComp.connect(exportDest);
  try {
    videoSrcNode = audioCtx.createMediaElementSource(videoEl);
    videoSrcNode.connect(videoGain);
  } catch (e) { /* already connected once — keep going */ }
  applyVolume();
  if (audioCtx.state === 'suspended') { try { await audioCtx.resume(); } catch (e) {} }
  return audioCtx;
}

function applyVolume() {
  if (!audioCtx || !videoGain) return;
  videoGain.gain.value = muteOriginal ? 0 : 1;
  if (musicGain) musicGain.gain.value = music ? (music.volume ?? 0.9) : 0;
}

function setMusicTrack(name, buffer, loop) {
  music = {
    name, buffer, duration: buffer.duration,
    volume: 0.9, speed: 1, loop: loop !== false,
    trimStart: 0, trimEnd: buffer.duration, offset: 0,
  };
  musicPlaying = false;
  applyVolume();
}

/* Decode a fetched audio URL without touching the video element. */
async function importAudioFromURL(url, name) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const dec = new AC();
    const audioBuf = await dec.decodeAudioData(buf);
    await dec.close();
    setMusicTrack(name || 'Giọng đọc từ Voice Clone', audioBuf, true);
    toast('Đã thêm nhạc: ' + music.name);
    if (activeTool === 'audio') renderSheet();
  } catch (e) {
    toast('Không tải được âm thanh. Link có thể đã hết hạn (24 giờ).');
  }
}

/* Music playback (BufferSource, driven by the lazy AudioContext). */
let musicSrc = null;
function currentMusicPos() {
  if (!music) return 0;
  if (musicPlaying && musicSrc) {
    const el = (audioCtx.currentTime - musicStartedAt) * music.speed + music.offset;
    return music.loop
      ? music.trimStart + ((el - music.trimStart) % Math.max(0.01, music.trimEnd - music.trimStart))
      : Math.min(el, music.trimEnd);
  }
  return music.offset;
}
function startMusic() {
  if (!music || !audioCtx) return;
  stopMusicNode();
  const src = audioCtx.createBufferSource();
  src.buffer = music.buffer;
  src.playbackRate.value = music.speed;
  src.loop = music.loop;
  if (music.loop) { src.loopStart = music.trimStart; src.loopEnd = music.trimEnd; }
  src.connect(musicGain);
  const off = clamp(music.offset, music.trimStart, music.trimEnd - 0.01);
  const dur = music.loop ? undefined : Math.max(0.01, music.trimEnd - off);
  src.start(0, off, dur);
  musicSrc = src;
  musicStartedAt = audioCtx.currentTime;
  music.offset = off;
  musicPlaying = true;
}
function stopMusicNode() {
  if (musicSrc) { try { musicSrc.stop(); } catch (e) {} try { musicSrc.disconnect(); } catch (e) {} musicSrc = null; }
}
function pauseMusic() {
  if (!music || !musicPlaying) return;
  music.offset = currentMusicPos();
  stopMusicNode();
  musicPlaying = false;
}

/* ---------------- Segment / timeline math ---------------- */
function segLen(seg) { return (seg.srcEnd - seg.srcStart) / speed; }
function totalDuration() { return segments.reduce((a, s) => a + segLen(s), 0); }
function segTimelineStart(i) { let t = 0; for (let k = 0; k < i; k++) t += segLen(segments[k]); return t; }
function timelineToSource(t) {
  let acc = 0;
  for (let i = 0; i < segments.length; i++) {
    const len = segLen(segments[i]);
    if (t <= acc + len || i === segments.length - 1) {
      return { index: i, source: segments[i].srcStart + clamp(t - acc, 0, len) * speed };
    }
    acc += len;
  }
  return { index: 0, source: segments.length ? segments[0].srcStart : 0 };
}
function seekToTimeline(t) {
  timelineTime = clamp(t, 0, totalDuration());
  if (!videoReady) return;
  const m = timelineToSource(timelineTime);
  playSegIdx = m.index;
  if (Math.abs(videoEl.currentTime - m.source) > 0.08) videoEl.currentTime = m.source;
  // Xem trước là thẻ <video> thật nên tự hiện đúng khung hình; chỉ cần cập nhật chữ phủ.
  updateTextLayer();
  updateTimeLabel();
  updatePlayhead();
}

/* ---------------- Playback & render loop ---------------- */
async function play() {
  if (!videoReady) return;
  const ac = await ensureAudio();
  if (!ac) return;
  if (timelineTime >= totalDuration() - 0.05) seekToTimeline(0);
  // Đồng bộ đoạn đang phát với vị trí hiện tại (sau khi cắt/xóa đoạn, chỉ số có thể lệch).
  playSegIdx = timelineToSource(timelineTime).index;
  playing = true;
  updatePlayBtn();
  videoEl.playbackRate = speed;
  videoEl.play().catch(() => { playing = false; updatePlayBtn(); });
  if (music && !musicPlaying) startMusic();
}
function pausePlayback() {
  playing = false;
  videoEl.pause();
  pauseMusic();
  updatePlayBtn();
}
function togglePlay() { playing ? pausePlayback() : play(); }
function updatePlayBtn() { $('playBtn').textContent = playing ? '❚❚' : '▶'; }

function tick() {
  requestAnimationFrame(tick);
  if (!videoReady) return;
  if (playing) {
    // Lấy giờ từ chính video đang chạy (đồng hồ thật), không tự đếm 1/60 mỗi khung hình.
    // Cách cũ tự đếm rồi liên tục seek video về cho khớp -> video giật.
    const seg = segments[playSegIdx];
    if (seg && videoEl.currentTime >= seg.srcEnd - 0.03) {
      if (playSegIdx < segments.length - 1) {
        // Hết một đoạn: nhảy sang đầu đoạn kế (chỉ seek đúng 1 lần mỗi lần chuyển đoạn).
        playSegIdx++;
        videoEl.currentTime = segments[playSegIdx].srcStart;
      } else {
        // Hết video.
        timelineTime = totalDuration();
        if (isExporting) { try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch (e) {} }
        pausePlayback();
        updatePlayhead();
        updateTimeLabel();
        updateTextLayer();
        return;
      }
    }
    const cur = segments[playSegIdx];
    if (cur) timelineTime = segTimelineStart(playSegIdx) + (videoEl.currentTime - cur.srcStart) / speed;
  }
  // Xem trước là thẻ <video> thật nên không vẽ canvas nữa — chỉ vẽ khi xuất (để ghi hình).
  // Khi xuất bằng RVFC, khung hình đã được vẽ trong requestExportFrame(),
  // tick() chỉ cập nhật giao diện, không vẽ lại qua rAF nữa.
  updateTextLayer();
  updatePlayhead();
  updateTimeLabel();
  if (isExporting) { if (!exportUseRVFC) drawFrame(); updateExportUI(); }
}

/* Vòng lặp vẽ khung hình khi xuất: mỗi khi video trình chiếu một khung hình mới
   thì vẽ khung đó lên canvas (giới hạn tối đa 30fps). Canvas được cập nhật đồng bộ
   với nhịp trình chiếu của video nên mượt hơn vẽ qua rAF (rAF rớt khung khi máy bận).
   Việc ghi hình để trình duyệt tự lấy mẫu ở 30fps (captureStream(30)) — chế độ
   manual captureStream(0) + requestFrame() trên iOS Safari làm rớt khung (video
   gốc 30fps/1291 khung mà bản xuất ra chỉ còn 1076 khung, nhịp không đều), nên
   quay về chế độ tự động cho chắc. */
function requestExportFrame() {
  if (!isExporting || !exportUseRVFC) return;
  videoEl.requestVideoFrameCallback(() => {
    if (!isExporting || !exportUseRVFC) return;
    const now = performance.now();
    // Giới hạn tối đa 30 khung/giây: video gốc 60fps chỉ lấy mỗi khung thứ hai.
    // Giảm một nửa khối lượng mã hóa để máy kịp xử lý trong thời gian thực,
    // video ra đều 30fps và mượt, đồng thời giảm tải CPU giúp âm thanh không bị rè/giật.
    // Ngưỡng 28ms (thấp hơn 33.3ms của 30fps một chút) để không bỏ sót khung của video 30fps
    // khi nhịp trình chiếu hơi lệch.
    if (now - lastExportFrameTime >= 28) {
      lastExportFrameTime = now;
      const cur = segments[playSegIdx];
      if (cur) timelineTime = segTimelineStart(playSegIdx) + (videoEl.currentTime - cur.srcStart) / speed;
      drawFrame();
    }
    requestExportFrame();
  });
}
function updateTimeLabel() {
  $('timeLabel').textContent = fmt(timelineTime) + ' / ' + fmt(totalDuration());
}
function updatePlayhead() {
  const total = totalDuration();
  const pct = total > 0 ? (timelineTime / total) * 100 : 0;
  $('playhead').style.left = 'calc(' + pct + '% - 1px)';
  $('rulerLabel').textContent = fmt(timelineTime);
}

function buildFilterString() {
  const p = filterState.preset;
  // Không có bộ lọc nào bật -> trả 'none' để trình duyệt khỏi chạy pipeline lọc (mượt hơn).
  if (p === 'orig' && filterState.brightness === 100 && filterState.contrast === 100 && filterState.saturate === 100) return 'none';
  let f = '';
  if (p === 'sang') f += 'brightness(1.15) ';
  if (p === 'am') f += 'sepia(0.35) saturate(1.3) ';
  if (p === 'lanh') f += 'hue-rotate(18deg) saturate(1.1) ';
  if (p === 'den_trang') f += 'grayscale(1) ';
  if (p === 'song_dong') f += 'saturate(1.7) contrast(1.08) ';
  if (p === 'co_dien') f += 'sepia(0.55) contrast(0.95) brightness(1.03) ';
  f += 'brightness(' + (filterState.brightness / 100) + ') ';
  f += 'contrast(' + (filterState.contrast / 100) + ') ';
  f += 'saturate(' + (filterState.saturate / 100) + ')';
  return f.trim();
}

function drawFrame() {
  if (!videoReady) return;
  const cw = stage.width, ch = stage.height;
  ctx.save();
  ctx.clearRect(0, 0, cw, ch);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, cw, ch);
  try { ctx.filter = buildFilterString(); } catch (e) {}
  const rad = (rotation * Math.PI) / 180;
  const swapped = rotation === 90 || rotation === 270;
  const vw = swapped ? videoMeta.height : videoMeta.width;
  const vh = swapped ? videoMeta.width : videoMeta.height;
  const scale = Math.max(cw / vw, ch / vh);
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate(rad);
  if (flipH) ctx.scale(-1, 1);
  ctx.drawImage(videoEl, -vw * scale / 2, -vh * scale / 2, vw * scale, vh * scale);
  ctx.restore();
  try { ctx.filter = 'none'; } catch (e) {}
  drawTexts();
}

function roundRectPath(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawTexts() {
  const cw = stage.width, ch = stage.height;
  texts.forEach((t) => {
    if (timelineTime < t.start || timelineTime > t.end) return;
    let alpha = 1;
    if (t.anim === 'fade') alpha = clamp((timelineTime - t.start) / 0.5, 0, 1);
    let dy = 0;
    if (t.anim === 'up') { alpha = clamp((timelineTime - t.start) / 0.5, 0, 1); dy = (1 - alpha) * 40; }
    const size = t.size * (cw / 720);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = '700 ' + size + 'px system-ui, sans-serif';
    ctx.textAlign = t.align;
    ctx.textBaseline = 'middle';
    const tx = t.align === 'left' ? cw * 0.06 : t.align === 'right' ? cw * 0.94 : cw / 2;
    const ty = (t.position === 'top' ? ch * 0.14 : t.position === 'bottom' ? ch * 0.86 : ch * 0.5) + dy;
    const tw = ctx.measureText(t.text).width;
    const pad = size * 0.35;
    const bx = tx - (t.align === 'left' ? pad : t.align === 'right' ? -pad : tw / 2 + pad);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    roundRectPath(bx, ty - size * 0.7, tw + pad * 2, size * 1.4, size * 0.35);
    ctx.fill();
    ctx.fillStyle = t.color;
    ctx.fillText(t.text, tx, ty);
    ctx.restore();
  });
}

/* ---------------- Xem trước bằng <video> thật ---------------- */
function applyPreviewStyle() {
  if (!videoReady) return;
  videoEl.style.filter = buildFilterString();
  let sx = 1, sy = 1;
  if (rotation === 90 || rotation === 270) {
    const bw = $('previewBox').clientWidth || 1, bh = $('previewBox').clientHeight || 1;
    const s = Math.min(bw / bh, bh / bw);
    sx = s; sy = s;
  }
  if (flipH) sx = -sx;
  videoEl.style.transform = 'rotate(' + rotation + 'deg) scale(' + sx + ',' + sy + ')';
}

/* Chữ phủ lên video bằng thẻ HTML (mượt, không vẽ canvas). */
function renderTextLayer() {
  const layer = $('textLayer');
  if (!layer) return;
  layer.innerHTML = '';
  const bw = $('previewBox').clientWidth || $('previewWrap').clientWidth || 720;
  texts.forEach((t) => {
    const d = document.createElement('div');
    d.className = 'ov-text';
    d.textContent = t.text;
    d.style.color = t.color;
    d.style.fontSize = Math.max(12, Math.round(t.size * (bw / 720))) + 'px';
    d.style.top = t.position === 'top' ? '14%' : t.position === 'bottom' ? '86%' : '50%';
    if (t.align === 'left') { d.style.left = '6%'; d.style.transform = 'translate(0,-50%)'; d.style.textAlign = 'left'; }
    else if (t.align === 'right') { d.style.left = '94%'; d.style.transform = 'translate(-100%,-50%)'; d.style.textAlign = 'right'; }
    else { d.style.left = '50%'; d.style.transform = 'translate(-50%,-50%)'; d.style.textAlign = 'center'; }
    d.style.opacity = '0';
    layer.appendChild(d);
    t._el = d;
  });
  updateTextLayer();
}
function updateTextLayer() {
  texts.forEach((t) => {
    const d = t._el;
    if (!d || !d.isConnected) return;
    if (timelineTime < t.start || timelineTime > t.end) { d.style.opacity = '0'; return; }
    let alpha = 1, dy = 0;
    if (t.anim === 'fade') alpha = clamp((timelineTime - t.start) / 0.5, 0, 1);
    if (t.anim === 'up') { alpha = clamp((timelineTime - t.start) / 0.5, 0, 1); dy = (1 - alpha) * 40; }
    d.style.opacity = String(alpha);
    const base = t.align === 'left' ? 'translate(0,-50%)' : t.align === 'right' ? 'translate(-100%,-50%)' : 'translate(-50%,-50%)';
    d.style.transform = dy ? base + ' translateY(' + dy.toFixed(0) + 'px)' : base;
  });
}

/* ---------------- History (undo / redo) ---------------- */
function snapshotState() {
  return {
    segments: JSON.parse(JSON.stringify(segments)),
    texts: JSON.parse(JSON.stringify(texts)),
    speed, ratio, rotation, flipH, muteOriginal,
    filterState: { ...filterState },
  };
}
function pushHistory() {
  history = history.slice(0, histIdx + 1);
  history.push(snapshotState());
  if (history.length > 30) history.shift();
  histIdx = history.length - 1;
  updateHistoryUI();
}
function applySnapshot(s) {
  segments = JSON.parse(JSON.stringify(s.segments));
  texts = JSON.parse(JSON.stringify(s.texts));
  speed = s.speed; ratio = s.ratio; rotation = s.rotation; flipH = s.flipH;
  muteOriginal = !!s.muteOriginal;
  filterState = { ...s.filterState };
  selSeg = segments.length ? clamp(selSeg, 0, segments.length - 1) : -1;
  timelineTime = clamp(timelineTime, 0, totalDuration());
  applyRatio();
  applyVolume();
  renderTimeline();
  seekToTimeline(timelineTime);
  updateHistoryUI();
  if (activeTool) renderSheet();
}
function undo() { if (histIdx > 0) { histIdx--; applySnapshot(history[histIdx]); } }
function redo() { if (histIdx < history.length - 1) { histIdx++; applySnapshot(history[histIdx]); } }
function updateHistoryUI() {
  $('undoBtn').disabled = histIdx <= 0;
  $('redoBtn').disabled = histIdx >= history.length - 1;
}

/* ---------------- Ratio / rotate / flip ---------------- */
function applyRatio() {
  if (!videoReady) return;
  // Canvas chỉ dùng khi xuất video.
  if (ratio === 'orig') {
    const w = Math.min(1280, videoMeta.width);
    stage.width = w;
    stage.height = Math.round((w * videoMeta.height) / videoMeta.width);
  } else {
    stage.width = RATIO_SIZES[ratio][0];
    stage.height = RATIO_SIZES[ratio][1];
  }
  // Hộp xem trước: vừa khung hình, đúng tỉ lệ đã chọn.
  const swapped = rotation === 90 || rotation === 270;
  let ar;
  if (ratio === 'orig') ar = swapped ? videoMeta.height / videoMeta.width : videoMeta.width / videoMeta.height;
  else { const [w, h] = RATIO_SIZES[ratio]; ar = swapped ? h / w : w / h; }
  const wrap = $('previewWrap');
  const ww = Math.max(1, wrap.clientWidth - 8), wh = Math.max(1, wrap.clientHeight - 8);
  let bw = ww, bh = bw / ar;
  if (bh > wh) { bh = wh; bw = bh * ar; }
  const box = $('previewBox');
  box.style.width = Math.max(1, Math.floor(bw)) + 'px';
  box.style.height = Math.max(1, Math.floor(bh)) + 'px';
  applyPreviewStyle();
  renderTextLayer();
  if (isExporting) drawFrame();
}
function setRatio(r) { ratio = r; applyRatio(); pushHistory(); if (activeTool === 'ratio') renderSheet(); }
function rotateVideo() { rotation = (rotation + 90) % 360; applyRatio(); pushHistory(); if (activeTool === 'ratio') renderSheet(); }
function flipVideo() { flipH = !flipH; applyPreviewStyle(); pushHistory(); if (activeTool === 'ratio') renderSheet(); }

/* ---------------- Timeline ---------------- */
function renderTimeline() {
  const track = $('track');
  track.innerHTML = '';
  const total = totalDuration();
  segments.forEach((seg, i) => {
    const d = document.createElement('div');
    d.className = 'seg' + (i === selSeg ? ' sel' : '');
    d.style.background = PALETTE[i % PALETTE.length];
    d.textContent = fmt1(segLen(seg));
    d.addEventListener('click', (e) => { e.stopPropagation(); selSeg = i; renderTimeline(); seekToTimeline(segTimelineStart(i)); });
    track.appendChild(d);
  });
  $('rulerTotal').textContent = fmt(total);
  const sel = segments[selSeg];
  $('segInfo').textContent = sel
    ? 'Đoạn ' + (selSeg + 1) + '/' + segments.length + ' · ' + fmt1(segLen(sel)) + ' · từ ' + fmt1(sel.srcStart) + ' đến ' + fmt1(sel.srcEnd)
    : 'Chưa chọn đoạn nào.';
  $('splitBtn').disabled = !sel;
  $('dupBtn').disabled = !sel;
  $('delSegBtn').disabled = !sel;
}
function timelineSeekFromEvent(e) {
  const rect = $('trackWrap').getBoundingClientRect();
  const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
  const pct = clamp(x / rect.width, 0, 1);
  seekToTimeline(pct * totalDuration());
}
function splitSelected() {
  if (selSeg < 0) return;
  const seg = segments[selSeg];
  const m = timelineToSource(timelineTime);
  const cut = m.source;
  if (m.index !== selSeg || cut <= seg.srcStart + 0.05 || cut >= seg.srcEnd - 0.05) {
    toast('Đặt vạch phát vào giữa đoạn rồi bấm Tách.');
    return;
  }
  segments.splice(selSeg, 1, { srcStart: seg.srcStart, srcEnd: cut }, { srcStart: cut, srcEnd: seg.srcEnd });
  pushHistory();
  renderTimeline();
  toast('Đã tách thành 2 đoạn.');
}
function duplicateSelected() {
  if (selSeg < 0) return;
  segments.splice(selSeg + 1, 0, { ...segments[selSeg] });
  selSeg++;
  pushHistory();
  renderTimeline();
}
function deleteSelected() {
  if (selSeg < 0) return;
  segments.splice(selSeg, 1);
  if (!segments.length) { clearVideo(); return; }
  selSeg = clamp(selSeg, 0, segments.length - 1);
  pushHistory();
  renderTimeline();
  seekToTimeline(0);
}

/* ---------------- Video import ---------------- */
function onVideoFile(file) {
  if (!file) return;
  pausePlayback();
  videoFile = file;
  const url = URL.createObjectURL(file);
  videoEl.src = url;
  videoEl.load();
  videoEl.onloadedmetadata = () => {
    videoMeta = { duration: videoEl.duration, width: videoEl.videoWidth, height: videoEl.videoHeight };
    videoReady = true;
    segments = [{ srcStart: 0, srcEnd: videoEl.duration }];
    selSeg = 0;
    texts = [];
    timelineTime = 0;
    speed = 1;
    ratio = 'orig'; rotation = 0; flipH = false;
    filterState = { preset: 'orig', brightness: 100, contrast: 100, saturate: 100 };
    history = []; histIdx = -1;
    applyRatio();
    showEditor();
    renderTimeline();
    seekToTimeline(0);
    pushHistory();
    toast('Đã nhập video ' + fmt(videoMeta.duration));
  };
  videoEl.onerror = () => toast('Không đọc được video này. Thử video khác.');
}
function showEditor() {
  $('emptyState').classList.add('hidden');
  $('previewBox').classList.remove('hidden');
  $('playBtn').classList.remove('hidden');
  $('timeLabel').classList.remove('hidden');
  $('timelineWrap').classList.remove('hidden');
  applyRatio();
}
function showEmpty() {
  $('emptyState').classList.remove('hidden');
  $('previewBox').classList.add('hidden');
  $('playBtn').classList.add('hidden');
  $('timeLabel').classList.add('hidden');
  $('timelineWrap').classList.add('hidden');
}
function clearVideo() {
  pausePlayback();
  videoReady = false;
  videoMeta = null;
  videoFile = null;
  segments = []; selSeg = -1; texts = [];
  timelineTime = 0;
  videoEl.removeAttribute('src');
  videoEl.load();
  history = []; histIdx = -1;
  updateHistoryUI();
  showEmpty();
  renderTimeline();
}

/* ---------------- Music: upload / Voice Clone / voiceover / extract ---------------- */
async function onMusicFile(file) {
  if (!file) return;
  try {
    const buf = await file.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const dec = new AC();
    const audioBuf = await dec.decodeAudioData(buf);
    await dec.close();
    setMusicTrack(file.name.replace(/\.[^.]+$/, ''), audioBuf, true);
    toast('Đã thêm nhạc: ' + music.name);
    if (activeTool === 'audio') renderSheet();
  } catch (e) { toast('Không đọc được file nhạc này.'); }
}

async function loadCloneList() {
  const box = $('cloneList');
  if (!box) return;
  box.innerHTML = '<p class="mini">Đang tải danh sách...</p>';
  try {
    const res = await fetch('https://web-production-db13336f.up.railway.app/api/tts-exports');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const items = (data.items || []).filter((it) => it.name && it.name.endsWith('.mp3'));
    if (!items.length) { box.innerHTML = '<p class="mini">Chưa có giọng đọc nào. Sang app Voice Clone bấm “Lưu vào kho chung” trước nhé.</p>'; return; }
    box.innerHTML = '';
    items.forEach((it) => {
      const b = document.createElement('button');
      b.className = 'btn-outline clone-audio-item';
      const pretty = it.name.replace(/\.mp3$/, '').replace(/-[0-9a-f]{8}$/, '').replace(/-/g, ' ');
      let when = '';
      try { const d = new Date(it.created_at); when = ' · ' + String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); } catch (e) {}
      b.textContent = '♪ ' + pretty + when;
      b.addEventListener('click', () => { importAudioFromURL(it.url, pretty); });
      box.appendChild(b);
    });
  } catch (e) {
    box.innerHTML = '<p class="mini">Không tải được danh sách. Kiểm tra mạng rồi bấm lại.</p>';
  }
}

/* Voiceover recording (mic -> music track). */
let voiceRecorder = null, voiceChunks = [], voiceTimer = null, voiceSecs = 0;
async function toggleVoiceRecord() {
  const btn = $('voiceRecBtn');
  if (voiceRecorder && voiceRecorder.state === 'recording') {
    voiceRecorder.stop();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    voiceChunks = [];
    voiceRecorder = new MediaRecorder(stream);
    voiceRecorder.ondataavailable = (e) => { if (e.data.size) voiceChunks.push(e.data); };
    voiceRecorder.onstop = async () => {
      clearInterval(voiceTimer);
      stream.getTracks().forEach((t) => t.stop());
      if (btn) { btn.innerHTML = '● Bắt đầu thu âm'; }
      const blob = new Blob(voiceChunks, { type: voiceRecorder.mimeType || 'audio/webm' });
      if (!blob.size) { toast('Bản thu trống. Thử lại.'); return; }
      try {
        const buf = await blob.arrayBuffer();
        const AC = window.AudioContext || window.webkitAudioContext;
        const dec = new AC();
        const audioBuf = await dec.decodeAudioData(buf);
        await dec.close();
        setMusicTrack('Lời thoại ' + fmt1(voiceSecs), audioBuf, false);
        toast('Đã thêm lời thoại làm nhạc nền.');
        if (activeTool === 'audio') renderSheet();
      } catch (e) { toast('Không đọc được bản thu.'); }
    };
    voiceRecorder.start();
    voiceSecs = 0;
    if (btn) btn.innerHTML = '<span class="rec-dot"></span>Dừng và dùng làm lời thoại (0s)';
    voiceTimer = setInterval(() => {
      voiceSecs++;
      if (btn) btn.innerHTML = '<span class="rec-dot"></span>Dừng và dùng làm lời thoại (' + voiceSecs + 's)';
    }, 1000);
  } catch (e) { toast('Không mở được micro. Cho phép quyền micro trong cài đặt trình duyệt.'); }
}

/* Audio extraction (CapCut-style: play a video, record its audio). */
let extractRecorder = null, extractChunks = [], extractVideoEl = null, extractCtx = null, extractDest = null;
async function startExtract(file) {
  if (!file) return;
  try {
    pausePlayback();
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!extractCtx) extractCtx = new AC();
    if (extractCtx.state === 'suspended') await extractCtx.resume();
    extractVideoEl = $('extractVideoEl');
    const url = URL.createObjectURL(file);
    extractVideoEl.src = url;
    await new Promise((res, rej) => { extractVideoEl.onloadedmetadata = res; extractVideoEl.onerror = rej; });
    if (!extractDest) {
      const src = extractCtx.createMediaElementSource(extractVideoEl);
      extractDest = extractCtx.createMediaStreamDestination();
      src.connect(extractDest);
      src.connect(extractCtx.destination);
    }
    const mime = MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : 'audio/webm';
    extractRecorder = new MediaRecorder(extractDest.stream, { mimeType: mime });
    extractChunks = [];
    extractRecorder.ondataavailable = (e) => { if (e.data.size) extractChunks.push(e.data); };
    extractRecorder.onstop = async () => {
      const blob = new Blob(extractChunks, { type: mime });
      const box = $('extractBox');
      if (box) box.classList.add('hidden');
      if (!blob.size) { toast('Không tách được âm thanh.'); return; }
      try {
        const buf = await blob.arrayBuffer();
        const dec = new AC();
        const audioBuf = await dec.decodeAudioData(buf);
        await dec.close();
        setMusicTrack('Âm thanh tách từ video', audioBuf, true);
        toast('Đã tách âm thanh làm nhạc nền.');
        if (activeTool === 'audio') renderSheet();
      } catch (e) { toast('Không đọc được âm thanh đã tách.'); }
    };
    extractRecorder.start();
    extractVideoEl.play();
    const box = $('extractBox');
    if (box) {
      box.classList.remove('hidden');
      const bar = $('extractBar'), lbl = $('extractLbl');
      const iv = setInterval(() => {
        const p = extractVideoEl.duration ? extractVideoEl.currentTime / extractVideoEl.duration : 0;
        if (bar) bar.style.width = (p * 100).toFixed(0) + '%';
        if (lbl) lbl.textContent = fmt(extractVideoEl.currentTime) + ' / ' + fmt(extractVideoEl.duration);
        if (!extractRecorder || extractRecorder.state !== 'recording' || extractVideoEl.ended) {
          clearInterval(iv);
          if (extractRecorder && extractRecorder.state === 'recording') extractRecorder.stop();
          extractVideoEl.pause();
        }
      }, 200);
    }
  } catch (e) { toast('Không tách được âm thanh từ video này.'); }
}
function cancelExtract() {
  if (extractRecorder && extractRecorder.state === 'recording') extractRecorder.stop();
  if (extractVideoEl) extractVideoEl.pause();
  const box = $('extractBox');
  if (box) box.classList.add('hidden');
}

/* ---------------- Bottom sheet (CapCut-style tools) ---------------- */
const TOOL_TITLES = { cut: 'Cắt video', text: 'Chữ', sticker: 'Nhãn dán', audio: 'Nhạc', filter: 'Bộ lọc', speed: 'Tốc độ', ratio: 'Tỉ lệ khung hình' };

function openTool(tool) {
  if (activeTool === tool) { closeSheet(); return; }
  if (tool !== 'audio' && !videoReady) { toast('Nhập video trước nhé.'); return; }
  activeTool = tool;
  document.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  $('sheet').classList.remove('hidden');
  $('sheetTitle').textContent = TOOL_TITLES[tool] || '';
  renderSheet();
  if (tool === 'audio') loadCloneList();
}
function closeSheet() {
  activeTool = null;
  document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
  $('sheet').classList.add('hidden');
}

function selText() { return texts.find((t) => t.id === selTextId) || null; }

function renderSheet() {
  const body = $('sheetBody');
  if (!activeTool) return;
  const t = activeTool;

  if (t === 'cut') {
    const seg = segments[selSeg];
    if (!seg) { body.innerHTML = '<p class="mini">Chưa chọn đoạn nào. Chạm vào một đoạn trên timeline để chọn.</p>'; return; }
    body.innerHTML =
      '<div class="sheet-row"><label>Đoạn ' + (selSeg + 1) + '/' + segments.length + ' · dài <span class="val">' + fmt1(segLen(seg)) + '</span> · từ <span class="val">' + fmt1(seg.srcStart) + '</span> đến <span class="val">' + fmt1(seg.srcEnd) + '</span></label></div>' +
      '<div class="sheet-row"><label>Bắt đầu: <span class="val" id="cutStartVal">' + fmt1(seg.srcStart) + '</span></label>' +
      '<input type="range" id="cutStart" min="0" max="' + videoMeta.duration.toFixed(1) + '" step="0.1" value="' + seg.srcStart + '"></div>' +
      '<div class="sheet-row"><label>Kết thúc: <span class="val" id="cutEndVal">' + fmt1(seg.srcEnd) + '</span></label>' +
      '<input type="range" id="cutEnd" min="0" max="' + videoMeta.duration.toFixed(1) + '" step="0.1" value="' + seg.srcEnd + '"></div>' +
      '<div class="seg-row">' +
      '<button class="btn-outline" id="cutSplit">Tách tại vạch phát</button>' +
      '<button class="btn-outline" id="cutDup">Nhân đôi</button>' +
      '<button class="btn-outline danger" id="cutDel">Xóa đoạn</button></div>';
    const sEl = $('cutStart'), eEl = $('cutEnd');
    sEl.addEventListener('input', () => {
      seg.srcStart = Math.min(parseFloat(sEl.value), seg.srcEnd - 0.1);
      $('cutStartVal').textContent = fmt1(seg.srcStart);
      renderTimeline(); seekToTimeline(segTimelineStart(selSeg));
    });
    eEl.addEventListener('input', () => {
      seg.srcEnd = Math.max(parseFloat(eEl.value), seg.srcStart + 0.1);
      $('cutEndVal').textContent = fmt1(seg.srcEnd);
      renderTimeline();
    });
    sEl.addEventListener('change', pushHistory);
    eEl.addEventListener('change', pushHistory);
    $('cutSplit').addEventListener('click', splitSelected);
    $('cutDup').addEventListener('click', duplicateSelected);
    $('cutDel').addEventListener('click', deleteSelected);
    return;
  }

  if (t === 'text') {
    const cur = selText();
    body.innerHTML =
      '<div class="sheet-row"><label>Chữ hiển thị</label>' +
      '<input type="text" id="txtInput" placeholder="Nhập chữ..." value="' + escapeHtml(cur ? cur.text : '') + '"></div>' +
      '<div class="seg-row" style="margin-bottom:14px">' +
      '<button class="btn-outline" id="txtAdd">+ Thêm chữ</button>' +
      (cur ? '<button class="btn-outline danger" id="txtDel">Xóa chữ này</button>' : '') + '</div>' +
      '<div class="sheet-row"><label>Vị trí</label><div class="chip-row">' +
      ['top', 'mid', 'bottom'].map((p) => '<button class="chip' + (cur && cur.position === p ? ' sel' : '') + '" data-pos="' + p + '">' + ({ top: 'Trên', mid: 'Giữa', bottom: 'Dưới' }[p]) + '</button>').join('') +
      '</div></div>' +
      '<div class="sheet-row"><label>Căn lề</label><div class="chip-row">' +
      ['left', 'center', 'right'].map((a) => '<button class="chip' + (cur && cur.align === a ? ' sel' : '') + '" data-align="' + a + '">' + ({ left: 'Trái', center: 'Giữa', right: 'Phải' }[a]) + '</button>').join('') +
      '</div></div>' +
      '<div class="sheet-row"><label>Cỡ chữ: <span class="val" id="txtSizeVal">' + (cur ? cur.size : 42) + '</span></label>' +
      '<input type="range" id="txtSize" min="20" max="96" step="2" value="' + (cur ? cur.size : 42) + '"></div>' +
      '<div class="sheet-row"><label>Màu chữ</label><div class="swatch-row">' +
      TEXT_COLORS.map((c) => '<button class="swatch' + (cur && cur.color === c ? ' sel' : '') + '" data-color="' + c + '" style="background:' + c + '"></button>').join('') +
      '</div></div>' +
      '<div class="sheet-row"><label>Hiệu ứng xuất hiện</label><div class="chip-row">' +
      [['none', 'Không'], ['fade', 'Mờ dần'], ['up', 'Trượt lên']].map(([v, l]) => '<button class="chip' + (cur && cur.anim === v ? ' sel' : '') + '" data-anim="' + v + '">' + l + '</button>').join('') +
      '</div></div>' +
      '<div class="sheet-row"><label>Bắt đầu: <span class="val" id="txtStartVal">' + fmt1(cur ? cur.start : timelineTime) + '</span> · Kết thúc: <span class="val" id="txtEndVal">' + fmt1(cur ? cur.end : Math.min(totalDuration(), timelineTime + 3)) + '</span></label>' +
      '<input type="range" id="txtStart" min="0" max="' + totalDuration().toFixed(1) + '" step="0.1" value="' + (cur ? cur.start : timelineTime) + '">' +
      '<input type="range" id="txtEnd" min="0" max="' + totalDuration().toFixed(1) + '" step="0.1" value="' + (cur ? cur.end : Math.min(totalDuration(), timelineTime + 3)) + '"></div>' +
      (texts.length ? '<div class="sheet-row"><label>Các chữ đã thêm (chạm để sửa)</label><div class="chip-row">' +
        texts.map((x) => '<button class="chip' + (x.id === selTextId ? ' sel' : '') + '" data-textid="' + x.id + '">' + escapeHtml(x.text) + '</button>').join('') +
        '</div></div>' : '');
    const apply = (patch) => { if (!selTextId) return; Object.assign(selText(), patch); renderTextLayer(); };
    $('txtAdd').addEventListener('click', () => {
      const v = $('txtInput').value.trim();
      if (!v) { toast('Nhập chữ trước nhé.'); return; }
      const nt = { id: nextTextId++, text: v, start: timelineTime, end: Math.min(totalDuration(), timelineTime + 3), position: 'bottom', align: 'center', size: 42, color: '#ffffff', anim: 'none' };
      texts.push(nt);
      selTextId = nt.id;
      pushHistory();
      renderSheet();
      renderTextLayer();
    });
    const del = $('txtDel');
    if (del) del.addEventListener('click', () => {
      texts = texts.filter((x) => x.id !== selTextId);
      selTextId = null;
      pushHistory();
      renderSheet();
      renderTextLayer();
    });
    $('txtInput').addEventListener('input', () => { if (selTextId) { apply({ text: $('txtInput').value }); } });
    $('txtInput').addEventListener('change', () => { if (selTextId) pushHistory(); });
    body.querySelectorAll('[data-pos]').forEach((b) => b.addEventListener('click', () => { apply({ position: b.dataset.pos }); pushHistory(); renderSheet(); }));
    body.querySelectorAll('[data-align]').forEach((b) => b.addEventListener('click', () => { apply({ align: b.dataset.align }); pushHistory(); renderSheet(); }));
    body.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => { apply({ color: b.dataset.color }); pushHistory(); renderSheet(); }));
    body.querySelectorAll('[data-anim]').forEach((b) => b.addEventListener('click', () => { apply({ anim: b.dataset.anim }); pushHistory(); renderSheet(); }));
    body.querySelectorAll('[data-textid]').forEach((b) => b.addEventListener('click', () => { selTextId = parseInt(b.dataset.textid, 10); renderSheet(); }));
    $('txtSize').addEventListener('input', () => { apply({ size: parseInt($('txtSize').value, 10) }); $('txtSizeVal').textContent = $('txtSize').value; });
    $('txtSize').addEventListener('change', pushHistory);
    const ts = $('txtStart'), te = $('txtEnd');
    ts.addEventListener('input', () => { apply({ start: parseFloat(ts.value) }); $('txtStartVal').textContent = fmt1(parseFloat(ts.value)); });
    te.addEventListener('input', () => { apply({ end: parseFloat(te.value) }); $('txtEndVal').textContent = fmt1(parseFloat(te.value)); });
    ts.addEventListener('change', pushHistory);
    te.addEventListener('change', pushHistory);
    return;
  }

  if (t === 'sticker') {
    body.innerHTML = '<div class="sheet-row"><label>Chạm một nhãn dán để thêm vào video (hiện 3 giây, ở giữa)</label><div class="chip-row">' +
      ['🔥', '❤️', '😂', '⭐', '🎉', '💥', '👏', '🙏'].map((e) => '<button class="chip" data-emoji="' + e + '" style="font-size:22px">' + e + '</button>').join('') +
      '</div></div><p class="mini">Nhãn dán là chữ phủ lên video — sửa/xóa trong mục Chữ.</p>';
    body.querySelectorAll('[data-emoji]').forEach((b) => b.addEventListener('click', () => {
      const nt = { id: nextTextId++, text: b.dataset.emoji, start: timelineTime, end: Math.min(totalDuration(), timelineTime + 3), position: 'mid', align: 'center', size: 64, color: '#ffffff', anim: 'none' };
      texts.push(nt);
      selTextId = nt.id;
      pushHistory();
      renderTextLayer();
      toast('Đã thêm nhãn dán.');
    }));
    return;
  }

  if (t === 'audio') {
    body.innerHTML =
      '<div class="sheet-row"><label>Nhạc nền' + (music ? ': <span class="val">' + escapeHtml(music.name) + ' · ' + fmt1(music.duration) + '</span>' : ' <span class="val">chưa có</span>') + '</label>' +
      '<div class="seg-row"><button class="btn-outline" id="musicPick">Chọn file nhạc</button>' +
      (music ? '<button class="btn-outline danger" id="musicRemove">Xóa nhạc</button>' : '') + '</div></div>' +
      '<div class="sheet-row"><label>Âm clip gốc</label><div class="chip-row">' +
      '<button class="chip' + (!muteOriginal ? ' sel' : '') + '" id="origSoundOn">Có tiếng</button>' +
      '<button class="chip' + (muteOriginal ? ' sel' : '') + '" id="origSoundOff">Tắt tiếng</button></div>' +
      '<p class="mini">Tắt tiếng để video xuất ra chỉ còn nhạc nền / lời thoại, không nghe tiếng gốc của clip.</p></div>' +
      '<div class="sheet-row"><label>Âm thanh từ Voice Clone</label>' +
      '<button class="btn-outline" id="cloneLoad" style="width:100%">Lấy âm thanh từ Voice Clone</button>' +
      '<div id="cloneList"></div></div>' +
      '<div class="sheet-row"><label>Thu âm lời thoại</label>' +
      '<button class="btn-outline" id="voiceRecBtn" style="width:100%">● Bắt đầu thu âm</button></div>' +
      '<div class="sheet-row"><label>Tách âm thanh từ video (kiểu CapCut)</label>' +
      '<button class="btn-outline" id="extractPick" style="width:100%">Chọn video để tách âm thanh</button>' +
      '<div id="extractBox" class="hidden"><div class="progress"><div id="extractBar"></div></div><p class="mini" id="extractLbl">0:00 / 0:00</p><button class="btn-outline danger" id="extractCancel">Hủy</button></div></div>' +
      (music ?
        '<div class="sheet-row"><label>Âm lượng: <span class="val" id="musicVolVal">' + Math.round(music.volume * 100) + '%</span></label>' +
        '<input type="range" id="musicVol" min="0" max="100" step="5" value="' + Math.round(music.volume * 100) + '"></div>' +
        '<div class="sheet-row"><label>Tốc độ nhạc</label><div class="chip-row">' +
        [0.5, 0.75, 1, 1.25, 1.5, 2].map((s) => '<button class="chip' + (music.speed === s ? ' sel' : '') + '" data-mspeed="' + s + '">' + s + 'x</button>').join('') +
        '</div></div>' +
        '<div class="sheet-row"><label>Cắt nhạc: <span class="val" id="trimVal">' + fmt1(music.trimStart) + ' – ' + fmt1(music.trimEnd) + '</span></label>' +
        '<input type="range" id="trimStart" min="0" max="' + music.duration.toFixed(1) + '" step="0.1" value="' + music.trimStart + '">' +
        '<input type="range" id="trimEnd" min="0" max="' + music.duration.toFixed(1) + '" step="0.1" value="' + music.trimEnd + '"></div>' +
        '<div class="sheet-row"><label>Lặp lại</label><div class="chip-row">' +
        '<button class="chip' + (music.loop ? ' sel' : '') + '" id="loopOn">Bật</button>' +
        '<button class="chip' + (!music.loop ? ' sel' : '') + '" id="loopOff">Tắt</button></div></div>'
        : '');
    $('musicPick').addEventListener('click', () => $('musicInput').click());
    $('origSoundOn').addEventListener('click', () => { muteOriginal = false; applyVolume(); pushHistory(); renderSheet(); });
    $('origSoundOff').addEventListener('click', () => { muteOriginal = true; applyVolume(); pushHistory(); renderSheet(); });
    const mr = $('musicRemove');
    if (mr) mr.addEventListener('click', () => { pauseMusic(); music = null; applyVolume(); renderSheet(); });
    $('cloneLoad').addEventListener('click', loadCloneList);
    $('voiceRecBtn').addEventListener('click', toggleVoiceRecord);
    $('extractPick').addEventListener('click', () => $('extractInput').click());
    const ec = $('extractCancel');
    if (ec) ec.addEventListener('click', cancelExtract);
    if (music) {
      $('musicVol').addEventListener('input', () => { music.volume = parseInt($('musicVol').value, 10) / 100; $('musicVolVal').textContent = $('musicVol').value + '%'; applyVolume(); });
      body.querySelectorAll('[data-mspeed]').forEach((b) => b.addEventListener('click', () => {
        const wasPlaying = musicPlaying;
        if (wasPlaying) pauseMusic();
        music.speed = parseFloat(b.dataset.mspeed);
        if (wasPlaying) startMusic();
        renderSheet();
      }));
      const t0 = $('trimStart'), t1 = $('trimEnd');
      const updTrim = () => { $('trimVal').textContent = fmt1(music.trimStart) + ' – ' + fmt1(music.trimEnd); };
      t0.addEventListener('input', () => { music.trimStart = Math.min(parseFloat(t0.value), music.trimEnd - 0.1); music.offset = clamp(music.offset, music.trimStart, music.trimEnd); updTrim(); });
      t1.addEventListener('input', () => { music.trimEnd = Math.max(parseFloat(t1.value), music.trimStart + 0.1); updTrim(); });
      $('loopOn').addEventListener('click', () => { music.loop = true; renderSheet(); });
      $('loopOff').addEventListener('click', () => { music.loop = false; renderSheet(); });
    }
    return;
  }

  if (t === 'filter') {
    body.innerHTML =
      '<div class="sheet-row"><label>Bộ lọc</label><div class="chip-row">' +
      Object.entries(FILTERS).map(([k, v]) => '<button class="chip' + (filterState.preset === k ? ' sel' : '') + '" data-filter="' + k + '">' + v + '</button>').join('') +
      '</div></div>' +
      '<div class="sheet-row"><label>Độ sáng: <span class="val" id="bVal">' + filterState.brightness + '%</span></label>' +
      '<input type="range" id="bRange" min="50" max="150" step="5" value="' + filterState.brightness + '"></div>' +
      '<div class="sheet-row"><label>Độ tương phản: <span class="val" id="cVal">' + filterState.contrast + '%</span></label>' +
      '<input type="range" id="cRange" min="50" max="150" step="5" value="' + filterState.contrast + '"></div>' +
      '<div class="sheet-row"><label>Độ bão hòa: <span class="val" id="sVal">' + filterState.saturate + '%</span></label>' +
      '<input type="range" id="sRange" min="0" max="200" step="5" value="' + filterState.saturate + '"></div>' +
      '<p class="mini">Bộ lọc xem trước trực tiếp trên video (dùng bộ lọc CSS của trình duyệt, chạy bằng phần cứng nên mượt).</p>';
    body.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => {
      filterState.preset = b.dataset.filter;
      pushHistory(); applyPreviewStyle(); renderSheet();
    }));
    const bind = (id, key, valId) => {
      $(id).addEventListener('input', () => { filterState[key] = parseInt($(id).value, 10); $(valId).textContent = $(id).value + '%'; applyPreviewStyle(); });
      $(id).addEventListener('change', pushHistory);
    };
    bind('bRange', 'brightness', 'bVal');
    bind('cRange', 'contrast', 'cVal');
    bind('sRange', 'saturate', 'sVal');
    return;
  }

  if (t === 'speed') {
    body.innerHTML =
      '<div class="sheet-row"><label>Tốc độ video: <span class="val">' + speed + 'x</span></label><div class="chip-row">' +
      [0.5, 0.75, 1, 1.25, 1.5, 2].map((s) => '<button class="chip' + (speed === s ? ' sel' : '') + '" data-vspeed="' + s + '">' + s + 'x</button>').join('') +
      '</div></div>' +
      '<p class="mini">Video dài ' + fmt(totalDuration()) + ' ở tốc độ này. Muốn giọng đọc khớp video thì chỉnh “Tốc độ nhạc” trong mục Nhạc bằng tốc độ này.</p>';
    body.querySelectorAll('[data-vspeed]').forEach((b) => b.addEventListener('click', () => {
      speed = parseFloat(b.dataset.vspeed);
      videoEl.playbackRate = speed;
      timelineTime = clamp(timelineTime, 0, totalDuration());
      pushHistory();
      renderTimeline();
      renderSheet();
      updateTextLayer();
    }));
    return;
  }

  if (t === 'ratio') {
    body.innerHTML =
      '<div class="sheet-row"><label>Khung hình</label><div class="chip-row">' +
      [['orig', 'Gốc'], ['9:16', '9:16'], ['16:9', '16:9'], ['1:1', '1:1']].map(([v, l]) => '<button class="chip' + (ratio === v ? ' sel' : '') + '" data-ratio="' + v + '">' + l + '</button>').join('') +
      '</div></div>' +
      '<div class="sheet-row"><label>Xoay / lật</label><div class="seg-row">' +
      '<button class="btn-outline" id="rotBtn">Xoay 90° (' + rotation + '°)</button>' +
      '<button class="btn-outline" id="flipBtn">' + (flipH ? 'Đang lật ngang ✓' : 'Lật ngang') + '</button></div></div>' +
      '<p class="mini">9:16 hợp đăng TikTok/Reels dọc; 16:9 hợp YouTube ngang; 1:1 hợp đăng Square/Facebook.</p>';
    body.querySelectorAll('[data-ratio]').forEach((b) => b.addEventListener('click', () => setRatio(b.dataset.ratio)));
    $('rotBtn').addEventListener('click', rotateVideo);
    $('flipBtn').addEventListener('click', flipVideo);
    return;
  }
}

/* ---------------- Export ---------------- */
let isExporting = false, exportCancelled = false, exportMime = '', recChunks = [], recorder = null, exportStream = null;
let lastExportBlob = null, lastExportName = '';
let exportUseRVFC = false; // vẽ khung hình xuất theo nhịp video (requestVideoFrameCallback), không qua rAF
let lastExportFrameTime = 0; // mốc giờ khung hình xuất gần nhất (để giới hạn tối đa 30fps)

function updateExportUI() {
  const total = totalDuration();
  const pct = total > 0 ? Math.min(1, timelineTime / total) : 0;
  $('exportBar').style.width = (pct * 100).toFixed(1) + '%';
  $('exportLabel').textContent = fmt(timelineTime) + ' / ' + fmt(total) + ' (' + Math.round(pct * 100) + '%)';
}

async function startExport() {
  if (!videoReady || !segments.length || totalDuration() <= 0) { toast('Hãy nhập video trước.'); return; }
  if (isExporting) return;
  const ac = await ensureAudio();
  if (!ac) { toast('Không khởi động được âm thanh để xuất.'); return; }
  const mime = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } });
  if (!mime) { toast('Trình duyệt này không hỗ trợ xuất video.'); return; }
  isExporting = true;
  exportCancelled = false;
  exportMime = mime;
  recChunks = [];
  $('exportProgress').classList.remove('hidden');
  $('exportDone').classList.add('hidden');
  $('exportModal').classList.remove('hidden');
  document.body.classList.add('exporting');
  $('exportBar').style.width = '0%';
  $('exportLabel').textContent = '0:00 / ' + fmt(totalDuration());
  pausePlayback();
  pauseMusic();
  if (music) music.offset = 0;
  seekToTimeline(0);
  // Ghi hình ở chế độ tự động 30fps (captureStream(30)); canvas được cập nhật
  // theo nhịp video qua requestVideoFrameCallback (xem requestExportFrame).
  // Chế độ manual captureStream(0) + requestFrame() đã thử ở v6/v7 nhưng trên
  // iOS Safari làm rớt khung (video gốc 30fps/1291 khung mà bản xuất chỉ còn
  // 1076 khung, nhịp không đều), nên quay về tự động cho chắc.
  exportUseRVFC = typeof videoEl.requestVideoFrameCallback === 'function';
  lastExportFrameTime = 0;
  const stream = stage.captureStream(30);
  if (exportDest) {
    const audioTrack = exportDest.stream.getAudioTracks()[0];
    if (audioTrack) stream.addTrack(audioTrack);
  }
  try {
    // 3 Mbps thay vì 5 Mbps: đủ nét cho TikTok 720p, giảm tải mã hóa để máy
    // kịp xử lý trong thời gian thực và không rớt khung.
    recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3000000 });
  } catch (e) { isExporting = false; document.body.classList.remove('exporting'); $('exportModal').classList.add('hidden'); toast('Không khởi động được bộ ghi.'); return; }
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
  recorder.onstop = onExportStop;
  exportStream = stream;
  recorder.start(500);
  playing = true;
  updatePlayBtn();
  videoEl.playbackRate = speed;
  videoEl.play().catch(() => {});
  if (music) startMusic();
  if (exportUseRVFC) requestExportFrame();
}
function cancelExport() {
  if (!isExporting) return;
  exportCancelled = true;
  try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch (e) {}
}
function onExportStop() {
  const chunks = recChunks.slice();
  recChunks = [];
  const wasCancelled = exportCancelled;
  const mime = exportMime || 'video/webm';
  isExporting = false;
  recorder = null;
  document.body.classList.remove('exporting');
  pausePlayback();
  if (exportStream) { exportStream.getTracks().forEach((tr) => { try { tr.stop(); } catch (e) {} }); exportStream = null; }
  if (wasCancelled) {
    $('exportModal').classList.add('hidden');
    toast('Đã hủy xuất video.');
    return;
  }
  const blob = new Blob(chunks, { type: mime });
  if (!blob.size) {
    $('exportModal').classList.add('hidden');
    toast('Xuất video thất bại (file trống). Hãy phát thử video rồi xuất lại.');
    return;
  }
  showExportDone(blob, mime);
}

/* Hiện bảng "Xuất xong" với nút Lưu vào Ảnh + Tải xuống. Dùng chung cho cả
   xuất thời gian thực và xuất ngoại tuyến. */
function showExportDone(blob, mime) {
  const ext = mime.indexOf('mp4') !== -1 ? 'mp4' : 'webm';
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const fname = 'video-editor-' + now.getFullYear() + p2(now.getMonth() + 1) + p2(now.getDate()) + '-' + p2(now.getHours()) + p2(now.getMinutes()) + '.' + ext;
  const url = URL.createObjectURL(blob);
  lastExportBlob = blob;
  lastExportName = fname;
  const dl = $('downloadLink');
  dl.href = url;
  dl.download = fname;
  dl.textContent = 'Tải video xuống (' + fname + ')';
  // Nút "Lưu vào Ảnh": dùng Web Share API để mở bảng chia sẻ của máy,
  // người dùng chọn "Lưu video" là video vào thẳng bộ sưu tập (Ảnh).
  // Cách tải xuống thường chỉ lưu vào Tệp (Files), không vào Ảnh.
  const file = new File([blob], fname, { type: mime });
  const canShareFile = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  $('saveToPhotosBtn').classList.toggle('hidden', !canShareFile);
  $('savePhotosHint').textContent = canShareFile
    ? (ext === 'webm'
      ? 'Video này là định dạng WebM nên Ảnh có thể không nhận — bấm "Lưu vào Ảnh" để thử, hoặc "Tải video xuống" rồi lưu từ Tệp.'
      : 'Bấm "Lưu vào Ảnh" rồi chọn "Lưu video" trong bảng chia sẻ để lưu vào bộ sưu tập.')
    : 'Trình duyệt này không hỗ trợ lưu trực tiếp vào Ảnh — bấm "Tải video xuống" rồi mở Tệp để lưu vào Ảnh nhé.';
  $('exportLabel').textContent = 'Xuất xong! (' + fmt(totalDuration()) + ')';
  $('exportBar').style.width = '100%';
  $('exportProgress').classList.add('hidden');
  $('exportDone').classList.remove('hidden');
  toast('Đã xuất xong video');
}

/* ---------------- Xuất ngoại tuyến (WebCodecs) ---------------- */
// Xuất ngoại tuyến: mã hóa từng khung hình một (seek + vẽ + encode) với timestamp
// chính xác, không phụ thuộc vào tốc độ phát thời gian thực nên không rớt khung
// (bản xuất thời gian thực làm rớt 215/1291 khung trên máy Ortiz, v6/v7/v8 đều
// không sửa được vì máy không kịp giải mã + vẽ + mã hóa cùng lúc).
// Cần iOS 17+ (WebCodecs). Không hỗ trợ thì quay về xuất thời gian thực.

function seekVideoTo(time) {
  return new Promise((resolve) => {
    if (!videoReady) { resolve(); return; }
    if (Math.abs(videoEl.currentTime - time) < 0.03) { resolve(); return; }
    let done = false;
    const finish = () => { if (done) return; done = true; videoEl.removeEventListener('seeked', finish); resolve(); };
    videoEl.addEventListener('seeked', finish);
    setTimeout(finish, 4000); // đề phòng seek bị kẹt
    try { videoEl.currentTime = time; } catch (e) { finish(); }
  });
}

/* Render bản mix âm thanh (tiếng gốc + nhạc nền) ra AudioBuffer bằng
   OfflineAudioContext — không theo thời gian thực, không rè/giật.
   Trả về AudioBuffer, hoặc null nếu không có âm thanh nào. */
async function renderExportAudio(totalSec, sampleRate) {
  const sr = sampleRate || 44100;
  const hasOrig = !muteOriginal && !!videoFile;
  const hasMusic = !!music;
  if (!hasOrig && !hasMusic) return null;
  const off = new OfflineAudioContext(2, Math.max(1, Math.ceil(totalSec * sr)), sr);
  // Tiếng gốc: giải mã từ file video, xếp theo từng đoạn (segment).
  if (hasOrig) {
    try {
      const ab = await videoFile.arrayBuffer();
      const buf = await off.decodeAudioData(ab);
      const g = off.createGain(); g.gain.value = 1; g.connect(off.destination);
      segments.forEach((seg, i) => {
        const src = off.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = speed;
        src.connect(g);
        src.start(segTimelineStart(i), seg.srcStart, seg.srcEnd - seg.srcStart);
      });
    } catch (e) { /* video không có âm thanh hoặc giải mã lỗi — bỏ qua tiếng gốc */ }
  }
  // Nhạc nền.
  if (hasMusic) {
    const g = off.createGain(); g.gain.value = music.volume ?? 0.9; g.connect(off.destination);
    const src = off.createBufferSource();
    src.buffer = music.buffer;
    src.playbackRate.value = music.speed || 1;
    src.loop = music.loop !== false;
    src.loopStart = music.trimStart || 0;
    src.loopEnd = music.trimEnd || music.buffer.duration;
    src.connect(g);
    src.start(0, music.trimStart || 0);
    src.stop(totalSec);
  }
  return off.startRendering();
}

async function startOfflineExport() {
  if (!videoReady || !segments.length || totalDuration() <= 0) { toast('Hãy nhập video trước.'); return; }
  if (isExporting) return;
  // Không hỗ trợ WebCodecs → quay về xuất thời gian thực.
  if (!window.VideoEncoder || !window.VideoFrame || !window.AudioEncoder || !window.AudioData || !window.Mp4Muxer) {
    return startExport();
  }
  const total = totalDuration();
  const fps = 30;
  const totalFrames = Math.max(1, Math.round(total * fps));
  const W = stage.width, H = stage.height;
  isExporting = true;
  exportCancelled = false;
  $('exportProgress').classList.remove('hidden');
  $('exportDone').classList.add('hidden');
  $('exportModal').classList.remove('hidden');
  document.body.classList.add('exporting');
  $('exportBar').style.width = '0%';
  $('exportLabel').textContent = 'Đang xuất ngoại tuyến... 0 / ' + totalFrames + ' khung';
  pausePlayback();
  pauseMusic();
  const setProgress = (done, label) => {
    $('exportBar').style.width = Math.min(100, (done / totalFrames) * 100).toFixed(1) + '%';
    $('exportLabel').textContent = label;
  };
  try {
    // Render âm thanh trước (nhanh, ngoại tuyến) để biết có track audio hay không.
    const audioBuf = await renderExportAudio(total, 44100);
    if (exportCancelled) throw new Error('cancelled');
    const muxer = new Mp4Muxer.Muxer({
      target: new Mp4Muxer.ArrayBufferTarget(),
      video: { codec: 'avc', width: W, height: H, frameRate: fps },
      ...(audioBuf ? { audio: { codec: 'aac', numberOfChannels: 2, sampleRate: 44100 } } : {}),
      fastStart: 'in-memory',
    });
    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => { throw e; },
    });
    videoEncoder.configure({ codec: 'avc1.42E01E', width: W, height: H, bitrate: 3000000, framerate: fps });
    // --- Video: từng khung một, seek chính xác rồi mã hóa với timestamp ---
    for (let i = 0; i < totalFrames; i++) {
      if (exportCancelled) throw new Error('cancelled');
      const t = i / fps;
      const m = timelineToSource(Math.min(t, total - 0.001));
      await seekVideoTo(m.source);
      timelineTime = t;
      drawFrame();
      const vf = new VideoFrame(stage, { timestamp: Math.round(t * 1e6) });
      videoEncoder.encode(vf, { keyFrame: i % 60 === 0 });
      vf.close();
      if (i % 5 === 0 || i === totalFrames - 1) setProgress(i + 1, 'Đang xuất ngoại tuyến... ' + (i + 1) + ' / ' + totalFrames + ' khung');
    }
    await videoEncoder.flush();
    videoEncoder.close();
    // --- Audio: mã hóa bản mix đã render, theo từng đoạn 1024 mẫu ---
    if (audioBuf && audioBuf.length > 0) {
      const audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (e) => { throw e; },
      });
      audioEncoder.configure({ codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, bitrate: 128000 });
      const ch0 = audioBuf.getChannelData(0);
      const ch1 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : ch0;
      const frameCount = 1024;
      for (let off = 0; off < audioBuf.length; off += frameCount) {
        if (exportCancelled) throw new Error('cancelled');
        const len = Math.min(frameCount, audioBuf.length - off);
        const planar = new Float32Array(len * 2);
        planar.set(ch0.subarray(off, off + len), 0);
        planar.set(ch1.subarray(off, off + len), len);
        const data = new AudioData({
          format: 'f32-planar',
          sampleRate: 44100,
          numberOfFrames: len,
          numberOfChannels: 2,
          timestamp: Math.round((off / 44100) * 1e6),
          data: planar,
        });
        audioEncoder.encode(data);
        data.close();
      }
      await audioEncoder.flush();
      audioEncoder.close();
    }
    muxer.finalize();
    const blob = new Blob([muxer.target.buffer], { type: 'video/mp4' });
    if (!blob.size) throw new Error('empty');
    isExporting = false;
    document.body.classList.remove('exporting');
    pausePlayback();
    showExportDone(blob, 'video/mp4');
  } catch (e) {
    isExporting = false;
    document.body.classList.remove('exporting');
    pausePlayback();
    $('exportModal').classList.add('hidden');
    if (exportCancelled || (e && e.message === 'cancelled')) {
      toast('Đã hủy xuất video.');
    } else {
      toast('Xuất ngoại tuyến lỗi, thử xuất thường. (' + (e && e.message ? e.message : 'lỗi') + ')');
      startExport();
    }
  }
}

/* Lưu video vừa xuất vào bộ sưu tập (Ảnh) qua bảng chia sẻ của máy. */
async function saveExportToPhotos() {
  if (!lastExportBlob) { toast('Chưa có video để lưu.'); return; }
  const file = new File([lastExportBlob], lastExportName || 'video.mp4', { type: lastExportBlob.type });
  if (!(navigator.canShare && navigator.canShare({ files: [file] }))) {
    toast('Trình duyệt này không hỗ trợ lưu trực tiếp vào Ảnh. Bấm "Tải video xuống" rồi lưu từ Tệp nhé.');
    return;
  }
  try {
    await navigator.share({ files: [file] });
    toast('Đã mở bảng chia sẻ — chọn "Lưu video" để lưu vào Ảnh.');
  } catch (e) {
    if (e && e.name === 'AbortError') return; // người dùng đóng bảng chia sẻ
    toast('Không chia sẻ được. Thử "Tải video xuống" rồi lưu từ Tệp nhé.');
  }
}

/* ---------------- Init & events ---------------- */
function init() {
  $('importBtn').addEventListener('click', () => $('videoInput').click());
  $('newBtn').addEventListener('click', () => { if (videoReady && !confirm('Nhập video mới sẽ xóa video hiện tại. Tiếp tục?')) return; clearVideo(); $('videoInput').click(); });
  $('videoInput').addEventListener('change', (e) => { onVideoFile(e.target.files[0]); e.target.value = ''; });
  $('musicInput').addEventListener('change', (e) => { onMusicFile(e.target.files[0]); e.target.value = ''; });
  $('extractInput').addEventListener('change', (e) => { startExtract(e.target.files[0]); e.target.value = ''; });
  $('playBtn').addEventListener('click', togglePlay);
  stage.addEventListener('click', togglePlay);
  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  $('exportBtn').addEventListener('click', startOfflineExport); // xuất ngoại tuyến (WebCodecs), tự quay về xuất thường nếu máy không hỗ trợ
  $('cancelExportBtn').addEventListener('click', cancelExport);
  $('saveToPhotosBtn').addEventListener('click', saveExportToPhotos);
  $('closeExportBtn').addEventListener('click', () => $('exportModal').classList.add('hidden'));
  $('exportModal').addEventListener('click', (e) => { if (e.target === $('exportModal') && !isExporting) $('exportModal').classList.add('hidden'); });
  $('sheetClose').addEventListener('click', closeSheet);
  document.querySelectorAll('.tool-btn').forEach((b) => b.addEventListener('click', () => openTool(b.dataset.tool)));
  $('splitBtn').addEventListener('click', splitSelected);
  $('dupBtn').addEventListener('click', duplicateSelected);
  $('delSegBtn').addEventListener('click', deleteSelected);
  const tw = $('trackWrap');
  tw.addEventListener('pointerdown', (e) => { timelineSeekFromEvent(e); const mv = (ev) => timelineSeekFromEvent(ev); const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); }; window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); });
  window.addEventListener('resize', () => { if (videoReady) applyRatio(); });
  document.addEventListener('keydown', (e) => { if (e.code === 'Space' && videoReady && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') { e.preventDefault(); togglePlay(); } });
  showEmpty();
  updateHistoryUI();
  requestAnimationFrame(tick);
}
init();
