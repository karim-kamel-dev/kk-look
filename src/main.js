import * as THREE from 'three/webgpu';
import { buildGrade } from './grade.js';
import { LOOKS, DEFAULT_LOOK, CONTROLS } from './looks.js';
import { exportClip } from './export.js';
import { emptyCurves, curvesFlat, makeCurveTexture, bakeCurves, mountCurveEditor } from './curves.js';
import { loadPresets, savePreset, deletePreset } from './presets.js';
import { parseCube, bakeLut, makeLutTextures, lutDomain, recordFromParsed, parsedFromRecord } from './lut.js';
import { putLut, getLut, getActiveLutId, setActiveLutId } from './store.js';

const $ = (id) => document.getElementById(id);

const canvas = $('view');
const video = document.createElement('video');
video.playsInline = true;
video.setAttribute('playsinline', '');
video.muted = true;
video.loop = true;
video.preload = 'auto';
video.crossOrigin = 'anonymous';
video.style.cssText = 'position:fixed;left:-4px;top:0;width:2px;height:2px;opacity:0.001;pointer-events:none;';
document.body.appendChild(video);

const state = {
  lookId: DEFAULT_LOOK,
  values: {},
  previewWidth: 720,
  file: null,
  name: '',
  fill: false,
  curves: emptyCurves(),
  preset: '',
  backend: '',
  ready: false,
  // an imported .cube: its id in storage, the name to show, and how strongly it
  // is mixed over the grade
  lut: { id: '', name: '', is3D: false, size: 0, strength: 1, loaded: false },
};

// The phone's screen is 3 device pixels per CSS pixel. Drawing the picture at
// one buffer pixel per CSS pixel and letting the display stretch it is what
// makes it look like an old television, so the buffer follows the device ratio
// (up to 2x) and steps down only if the frame rate cannot carry it.
const quality = {
  dpr: Math.min(window.devicePixelRatio || 1, 2),
  maxBufferWidth: 1200,
  lowSamples: 0,
};

// ---------------------------------------------------------------- renderer

let renderer, pipeline, uniforms;
let curveTexture = null;
let curveEditor = null;
let lutTextures = null;

function fail(message) {
  const el = $('error');
  el.hidden = false;
  el.textContent = message;
}

async function boot() {
  try {
    const forceWebGL = new URLSearchParams(location.search).get('backend') === 'webgl';
    renderer = new THREE.WebGPURenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance', forceWebGL });
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    await renderer.init();
  } catch (err) {
    fail('This browser cannot start the renderer: ' + (err && err.message ? err.message : err));
    return;
  }

  state.backend = renderer.backend && renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2 fallback';

  const videoTexture = new THREE.VideoTexture(video);
  videoTexture.colorSpace = THREE.SRGBColorSpace; // decoded to linear by the renderer
  videoTexture.minFilter = THREE.LinearFilter;
  videoTexture.magFilter = THREE.LinearFilter;
  videoTexture.generateMipmaps = false;
  videoTexture.wrapS = THREE.ClampToEdgeWrapping;
  videoTexture.wrapT = THREE.ClampToEdgeWrapping;

  curveTexture = makeCurveTexture();
  bakeCurves(curveTexture, state.curves);

  // one 3D and one 1D lookup texture, allocated once; importing a LUT writes
  // into them instead of rebuilding the graph
  lutTextures = makeLutTextures();

  const grade = buildGrade(videoTexture, curveTexture, lutTextures.tex3, lutTextures.tex1);
  uniforms = grade.uniforms;
  uniforms.curveOn.value = curvesFlat(state.curves) ? 0 : 1;

  pipeline = new THREE.RenderPipeline(renderer);
  pipeline.outputNode = grade.node;

  buildUI();
  mountCurves();
  mountLut();
  applyLook(state.lookId);
  restoreLut();
  state.ready = true;
  startLoop();
  handleParams();
  window.__look = {
    state, renderer, uniforms, video, THREE, pipeline, grade,
    debugRaw(on) { pipeline.outputNode = on ? grade.rawNode : grade.node; pipeline.needsUpdate = true; },
    debug(mode) {
      pipeline.outputNode = mode === 'grade' ? grade.node : (grade.debugNodes[mode] || grade.rawNode);
      pipeline.needsUpdate = true;
    },
    seek(t) { video.currentTime = t; return new Promise((r) => video.addEventListener('seeked', r, { once: true })); },
    exportNow: () => runExport(),
    importLutText: (text, name) => importLutText(text, name),
    lutState: () => ({ ...state.lut }),
  };
}

// ---------------------------------------------------------------- loop

let lastT = performance.now();
let frames = 0;
let acc = 0;

function startLoop() {
  renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dt = now - lastT;
    lastT = now;

    if (video.readyState >= 2) {
      if (!video.paused) uniforms.frame.value += 1;
      pipeline.render();
    }

    frames++;
    acc += dt;
    if (acc >= 500) {
      const fps = Math.round((frames * 1000) / acc);
      updateBadge(fps);
      frames = 0;
      acc = 0;

      // if the picture is sharp but the phone cannot keep up, give up sharpness
      // before smoothness, one step at a time, and say so in the badge
      if (!exporting && !quality.pinned) {
        if (fps < 18 && quality.dpr > 1) {
          quality.lowSamples += 1;
          if (quality.lowSamples >= 4) {
            quality.dpr = Math.max(1, quality.dpr - 0.5);
            quality.lowSamples = 0;
            resize();
          }
        } else {
          quality.lowSamples = 0;
        }
      }
    }
  });
}

// ---------------------------------------------------------------- video

function fmt(t) {
  if (!isFinite(t)) return '0:00';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function resize() {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const stage = $('stage');
  const availW = stage.clientWidth || window.innerWidth;
  const availH = stage.clientHeight || window.innerHeight;
  const cap = state.previewWidth > 0 ? state.previewWidth : availW;

  let w, h;
  if (state.fill) {
    stage.classList.remove('fit');
    stage.style.height = '';
    const scale = Math.min(1, cap / availW);
    w = Math.max(2, Math.round(availW * scale));
    h = Math.max(2, Math.round(availH * scale));

    // cover: fill the stage and crop the overflow, keeping the centre
    const canvasAspect = availW / availH;
    const videoAspect = vw / vh;
    let sx = 1;
    let sy = 1;
    if (videoAspect > canvasAspect) sx = canvasAspect / videoAspect;
    else sy = videoAspect / canvasAspect;
    uniforms.uvScale.value.set(sx, sy);
    uniforms.uvOffset.value.set((1 - sx) / 2, (1 - sy) / 2);
  } else {
    stage.classList.add('fit');
    stage.style.height = Math.round((availW * vh) / vw) + 'px';
    w = Math.max(2, Math.min(availW, cap));
    h = Math.max(2, Math.round((w * vh) / vw));
    uniforms.uvScale.value.set(1, 1);
    uniforms.uvOffset.value.set(0, 0);
  }

  // device pixels, with a ceiling so a very wide screen cannot ask the GPU for
  // more than it can carry
  let dpr = quality.dpr;
  if (w * dpr > quality.maxBufferWidth) dpr = Math.max(1, quality.maxBufferWidth / w);
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);

  const buf = new THREE.Vector2();
  renderer.getDrawingBufferSize(buf);
  uniforms.resolution.value.set(Math.round(buf.x), Math.round(buf.y));
  updateOutInfo();
}

// the picture the shader is sampling, as pixels: a Fill crop is narrower than
// the clip, and the file should be too
function exportFrame() {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const sx = uniforms ? uniforms.uvScale.value.x : 1;
  const sy = uniforms ? uniforms.uvScale.value.y : 1;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  return {
    w: even(vw * sx),
    h: even(vh * sy),
    scale: { x: sx, y: sy },
    offset: {
      x: uniforms ? uniforms.uvOffset.value.x : 0,
      y: uniforms ? uniforms.uvOffset.value.y : 0,
    },
  };
}

function updateOutInfo() {
  const el = $('outInfo');
  if (!el) return;
  if (!video.videoWidth || !uniforms) {
    el.textContent = '';
    return;
  }
  const f = exportFrame();
  const cropped = f.w !== video.videoWidth || f.h !== video.videoHeight;
  el.textContent = cropped
    ? `Export writes ${f.w}×${f.h}, the same framing as the screen`
    : `Export writes ${f.w}×${f.h}, the full frame`;
}

function showLoaded(name) {
  $('empty').hidden = true;
  $('panel').hidden = false;
  $('hud').hidden = false;
  $('compareBtn').hidden = false;
  $('fillBtn').hidden = false;
  $('exportBtn').disabled = false;
  $('clipName').textContent = name || 'clip';
  $('error').hidden = true;
}

function loadURL(url, name) {
  return new Promise((resolve, reject) => {
    const done = () => {
      video.removeEventListener('loadedmetadata', done);
      resize();
      showLoaded(name);
      video.play().then(() => {
        updatePlayIcon();
        calibrateSoon();
        resolve();
      }).catch(() => {
        // autoplay can be refused; the frame is still shown
        updatePlayIcon();
        resolve();
      });
    };
    video.addEventListener('loadedmetadata', done);
    video.addEventListener('error', () => {
      const code = video.error ? video.error.code : 0;
      const why = code === 4
        ? "This phone's browser can't decode that clip. Try an H.264 MP4, or record in H.264."
        : 'That clip could not be opened.';
      fail(why);
      reject(new Error('video error ' + code));
    }, { once: true });
    video.src = url;
    video.load();
  });
}

function loadFile(file) {
  state.file = file;
  state.name = file.name;
  const url = URL.createObjectURL(file);
  loadURL(url, file.name).catch(() => {});
}

let exporting = false;
let cancelExport = false;
let exportFlip = false;
let exportStep = 1 / 30;

// ---------------------------------------------------------------- orientation
//
// Video textures do not arrive the same way on every renderer backend, and a
// canvas copy does not always come back the way the screen shows it. So the
// app measures both instead of assuming: it compares the frame the renderer
// produced against the frame the video element itself gives, which is the one
// thing we know is right.

function patchDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return sum;
}

function flipRows(data, w, h) {
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y++) {
    const src = (h - 1 - y) * w * 4;
    out.set(data.subarray(src, src + w * 4), y * w * 4);
  }
  return out;
}

const CAL_W = 48;
const CAL_H = 27;

// One small copy of a frame, always mapped the same way, so two frames of
// different sizes can be compared pixel for pixel.
function grabFrame(source) {
  const c = document.createElement('canvas');
  c.width = CAL_W;
  c.height = CAL_H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, CAL_W, CAL_H);
  return ctx.getImageData(0, 0, CAL_W, CAL_H).data;
}

function hasSignal(data) {
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 8 || data[i + 1] > 8 || data[i + 2] > 8) return true;
  }
  return false;
}

// A frame whose top and bottom look alike (open water, a wall, a sky) cannot
// tell us which way up it is, so we refuse to decide and try a later frame.
function decide(ref, truth, flippedTruth) {
  const normal = patchDiff(ref, truth);
  const flipped = patchDiff(ref, flippedTruth);
  const hi = Math.max(normal, flipped);
  const lo = Math.max(1, Math.min(normal, flipped));
  if (hi / lo < 1.25) return null;
  return flipped < normal;
}

let calibrated = false;
let calAttempts = 0;

async function calibrateOrientation() {
  if (calibrated || !video.videoWidth || !state.ready) return;
  if (calAttempts++ > 12) return;

  const wasPlaying = !video.paused;
  video.pause();
  await new Promise((r) => setTimeout(r, 80));

  const truth = grabFrame(video);
  if (!hasSignal(truth)) {
    if (wasPlaying) video.play().catch(() => {});
    return;
  }

  const prevCompare = uniforms.compare.value;
  uniforms.compare.value = 1;
  pipeline.render();
  uniforms.compare.value = prevCompare;

  const flippedTruth = flipRows(truth, CAL_W, CAL_H);

  let seen = null;
  try {
    const url = canvas.toDataURL();
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const shot = grabFrame(img);
    if (hasSignal(shot)) seen = shot;
  } catch (err) {
    seen = null;
  }

  const sampleFlip = decide(seen || grabFrame(canvas), truth, flippedTruth);
  if (sampleFlip === null) {
    if (wasPlaying) video.play().catch(() => {});
    return;
  }
  uniforms.flipY.value = sampleFlip ? 1 : 0;

  // now that the screen is upright, measure what the encoder is handed
  pipeline.render();
  const copyFlip = decide(grabFrame(canvas), truth, flippedTruth);
  if (copyFlip !== null) {
    exportFlip = copyFlip;
    calibrated = true;
  }

  if (wasPlaying) video.play().catch(() => {});
  updateBadge();
}

// During export the frame we draw has to be the frame we asked for. 'seeked'
// says the seek finished, not that the new frame is the one on screen, so wait
// for the element to present a frame, check it is the frame we asked for, and
// ask again if the decoder handed back the previous one.
function seekExact(t, tolerance) {
  return new Promise((resolve) => {
    let done = false;
    let attempts = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      resolve();
    };
    const guard = setTimeout(finish, 4000);

    const ask = (time) => {
      attempts++;
      video.addEventListener('seeked', () => {
        const presented = (now, meta) => {
          if (done) return;
          if (!meta || !tolerance || Math.abs(meta.mediaTime - time) <= tolerance) return finish();
          if (attempts >= 3) return finish();
          // the wrong frame is on screen: move off its boundary and try again
          ask(meta.mediaTime < time ? time + tolerance * 0.5 : time - tolerance * 0.5);
        };
        if (typeof video.requestVideoFrameCallback === 'function') {
          video.requestVideoFrameCallback(presented);
        } else {
          setTimeout(() => presented(null, null), 32);
        }
      }, { once: true });
      try {
        video.currentTime = time;
      } catch (err) {
        finish();
      }
    };

    ask(t);
  });
}

function seekTo(t) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', finish);
      resolve();
    };
    video.addEventListener('seeked', finish);
    setTimeout(finish, 2000);
    try { video.currentTime = t; } catch (err) { finish(); }
  });
}

async function runExport() {
  if (exporting || !video.videoWidth) return;
  exporting = true;
  cancelExport = false;

  const overlay = $('exporting');
  overlay.hidden = false;
  $('expTitle').textContent = 'Exporting';
  $('expBar').style.width = '0%';
  $('expInfo').textContent = 'reading the clip';
  $('expLink').hidden = true;
  $('expCancel').textContent = 'Cancel';

  const prevW = renderer.domElement.width;
  const prevH = renderer.domElement.height;
  const savedScale = uniforms.uvScale.value.clone();
  const savedOffset = uniforms.uvOffset.value.clone();
  const wasPlaying = !video.paused;
  const wasLooping = video.loop;
  const prevTime = video.currentTime;

  video.pause();
  // the export drives the clip itself; a looping element would never end
  video.loop = false;  // whatever framing is on screen is what gets written: the crop the shader is
  // already sampling, at the pixel size that crop actually covers
  const frame = exportFrame();
  uniforms.uvScale.value.set(frame.scale.x, frame.scale.y);
  uniforms.uvOffset.value.set(frame.offset.x, frame.offset.y);
  uniforms.resolution.value.set(frame.w, frame.h);
  renderer.setPixelRatio(1);
  renderer.setSize(frame.w, frame.h, false);
  renderer.setAnimationLoop(null);

  const exportCanvas = document.createElement('canvas');
  exportCanvas.width = frame.w;
  exportCanvas.height = frame.h;
  const exportCtx = exportCanvas.getContext('2d');

  // A video element the browser considers off screen stops presenting frames,
  // and a frame that is never presented cannot be captured - the preview still
  // looks right because it reads the element's current frame, but playback
  // capture would see almost nothing. Give it a real size behind the picture
  // (the canvas is opaque and covers it) for the duration of the export.
  const prevVideoStyle = video.style.cssText;
  video.style.cssText =
    'position:fixed;left:0;top:0;width:' + Math.min(frame.w, 640) + 'px;height:auto;' +
    'opacity:1;pointer-events:none;z-index:-1;';

  exportStep = 1 / 30;
  // draw whatever frame the video element is showing right now, with this
  // frame's number for the grain. Both capture paths call it; neither seeks
  // inside it, so a frame arrives exactly once.
  const renderNow = (i) => {
    uniforms.frame.value = i;
    pipeline.render();
    exportCtx.save();
    if (exportFlip) {
      exportCtx.translate(0, exportCanvas.height);
      exportCtx.scale(1, -1);
    }
    exportCtx.drawImage(canvas, 0, 0, exportCanvas.width, exportCanvas.height);
    exportCtx.restore();
  };

  try {
    const result = await exportClip({
      canvas: exportCanvas,
      video,
      file: state.file,
      renderNow,
      seekExact: (t, tolerance) => seekExact(t, tolerance),
      strategy: captureStrategy(),
      fps: 30,
      onRate: (rate) => { exportStep = 1 / rate; },
      onPhase: (text) => { $('expInfo').textContent = text; },
      onPlan: (plan) => { window.__lastPlan = plan; },
      onProgress: (n, total) => {
        $('expBar').style.width = Math.round((n / total) * 100) + '%';
        $('expInfo').textContent = n + ' / ' + total + ' frames';
      },
      isCancelled: () => cancelExport,
    });

    if (!result) {
      $('expTitle').textContent = 'Export';
      $('expInfo').textContent = 'Cancelled. Nothing was written.';
    } else {
      window.__lastExport = result.blob;
      const base = (state.name || 'clip').replace(/\.[^.]+$/, '');
      const fname = base + '-' + state.lookId + '.mp4';
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      const link = $('expLink');
      link.href = url;
      link.download = fname;
      link.textContent = 'Save ' + fname;
      link.hidden = false;
      $('expTitle').textContent = 'Exported';
      $('expCancel').textContent = 'Done';
      const rate = Number.isInteger(result.fps)
        ? String(result.fps)
        : result.fps.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
      $('expInfo').textContent =
        result.width + '×' + result.height + ' · ' + result.frames + ' frames · ' +
        rate + ' fps' + (result.fpsKnown ? '' : ' (rate unreadable, assumed)') + ' · ' +
        (result.blob.size / 1048576).toFixed(1) + ' MB' +
        ' · ' + result.seconds.toFixed(1) + 's (' + captureNote(result.capture) + ')' +
        (result.audio ? '' : ' · no audio track');
      window.__lastExportInfo = {
        width: result.width, height: result.height, fps: result.fps, fpsKnown: result.fpsKnown,
        frames: result.frames, audio: result.audio, capture: result.capture, seconds: result.seconds,
        bytes: result.blob.size, name: fname,
      };
    }
  } catch (err) {
    $('expTitle').textContent = 'Export failed';
    $('expInfo').textContent = err && err.message ? err.message : String(err);
  } finally {
    exporting = false;
    video.loop = wasLooping;
    video.style.cssText = prevVideoStyle;
    renderer.setSize(prevW, prevH, false);
    uniforms.uvScale.value.copy(savedScale);
    uniforms.uvOffset.value.copy(savedOffset);
    resize();
    startLoop();
    // the export walked the clip from end to end; put the preview back where he
    // left it instead of leaving the playhead at the end
    if (isFinite(prevTime)) {
      try { video.currentTime = prevTime; } catch (err) { /* clip may be gone */ }
    }
    if (wasPlaying) video.play().catch(() => {});
  }
}

// ?capture=seek or ?capture=playback forces a path; the default measures which
// one is faster on this device
function captureStrategy() {
  const p = new URLSearchParams(location.search).get('capture');
  return p === 'seek' || p === 'playback' ? p : 'auto';
}

function captureNote(capture) {
  if (!capture) return '';
  if (capture.mode === 'seek') return 'frame by frame';
  if (!capture.filled) return 'played through, no gaps';
  return 'played through, ' + capture.filled + ' frame' + (capture.filled === 1 ? '' : 's') + ' filled';
}

function calibrateSoon() {
  let n = 0;
  const tick = () => {
    if (calibrated || n++ > 10) return;
    calibrateOrientation().catch(() => {}).then(() => {
      if (!calibrated) setTimeout(tick, 1200);
    });
  };
  setTimeout(tick, 350);
}

function updatePlayIcon() {
  $('playIcon').textContent = video.paused ? '▶' : '❚❚';
}

video.addEventListener('timeupdate', () => {
  if (!video.duration) return;
  $('scrub').value = String(Math.round((video.currentTime / video.duration) * 1000));
  $('time').textContent = fmt(video.currentTime);
});

function updateBadge(fps) {
  if (!uniforms) return;
  const r = uniforms.resolution.value;
  const rate = fps ? ` · ${fps} fps` : '';
  const flip = calibrated
    ? ` · flip ${uniforms.flipY.value ? 'on' : 'off'} · file ${exportFlip ? 'on' : 'off'}`
    : ' · flip …';
  const scale = quality.dpr < 1.999 ? ` · ${quality.dpr.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}×` : ' · 2×';
  $('perf').textContent = `${Math.round(r.x)}×${Math.round(r.y)}${scale}${rate} · ${state.backend}${flip}`;
}

// ---------------------------------------------------------------- looks

function applyLook(id) {
  const look = LOOKS.find((l) => l.id === id) || LOOKS[0];
  state.lookId = look.id;

  state.values = {};
  for (const c of CONTROLS) state.values[c.key] = look[c.key];

  uniforms.white.value = look.white;
  uniforms.wb.value.set(look.wb[0], look.wb[1], look.wb[2]);
  uniforms.lift.value.set(look.lift[0], look.lift[1], look.lift[2]);
  uniforms.slope.value.set(look.slope[0], look.slope[1], look.slope[2]);
  uniforms.power.value.set(look.power[0], look.power[1], look.power[2]);
  uniforms.shadowTint.value.set(look.shadowTint[0], look.shadowTint[1], look.shadowTint[2]);
  uniforms.highlightTint.value.set(look.highlightTint[0], look.highlightTint[1], look.highlightTint[2]);
  uniforms.halationTint.value.set(look.halationTint[0], look.halationTint[1], look.halationTint[2]);
  uniforms.grainSize.value = look.grainSize;
  uniforms.grainChroma.value = look.grainChroma;
  uniforms.bw.value = look.bw;
  uniforms.bwWeights.value.set(look.bwWeights[0], look.bwWeights[1], look.bwWeights[2]);
  uniforms.bloom.value = look.bloom;

  pushValues();
  syncChips();
  syncSliders();
  $('note').textContent = look.note;
}

function pushValues() {
  uniforms.exposure.value = state.values.exposure;
  uniforms.contrast.value = state.values.contrast;
  uniforms.warmth.value = state.values.warmth;
  uniforms.saturation.value = state.values.saturation;
  uniforms.halation.value = state.values.halation;
  uniforms.grain.value = state.values.grain;
  uniforms.vignette.value = state.values.vignette;
  uniforms.fade.value = state.values.fade;
}

// ---------------------------------------------------------------- UI

function buildUI() {
  const chips = $('looks');
  chips.innerHTML = '';
  for (const look of LOOKS) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.id = look.id;
    b.innerHTML = `<span class="dot" style="background:${look.swatch}"></span><span>${look.name}</span>`;
    b.addEventListener('click', () => applyLook(look.id));
    chips.appendChild(b);
  }

  const grid = $('sliders');
  grid.innerHTML = '';
  for (const c of CONTROLS) {
    const wrap = document.createElement('label');
    wrap.className = 'ctl';
    wrap.innerHTML = `
      <span class="top"><span>${c.label}</span><span class="val" id="val-${c.key}"></span></span>
      <input type="range" id="in-${c.key}" min="${c.min}" max="${c.max}" step="${c.step}">
    `;
    grid.appendChild(wrap);
    const input = wrap.querySelector('input');
    input.addEventListener('input', () => {
      state.values[c.key] = parseFloat(input.value);
      pushValues();
      updateValueLabel(c);
    });
  }

  $('openBtn').addEventListener('click', () => $('file').click());
  $('pickBtn').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) loadFile(f);
  });

  $('sampleBtn').addEventListener('click', () => {
    loadURL('./sample/jelly.mp4', 'sample · jellyfish').catch(() => {});
  });

  $('playBtn').addEventListener('click', () => {
    if (video.paused) video.play(); else video.pause();
    updatePlayIcon();
  });

  $('scrub').addEventListener('input', (e) => {
    if (!video.duration) return;
    video.currentTime = (parseFloat(e.target.value) / 1000) * video.duration;
  });

  const cmp = $('compareBtn');
  const on = (e) => { e.preventDefault(); uniforms.compare.value = 1; };
  const off = () => { uniforms.compare.value = 0; };
  cmp.addEventListener('pointerdown', on);
  cmp.addEventListener('pointerup', off);
  cmp.addEventListener('pointercancel', off);
  cmp.addEventListener('pointerleave', off);

  $('resetBtn').addEventListener('click', () => {
    applyLook(state.lookId);
    curveEditor.reset();
    applyCurves(curveEditor.curves);
    state.preset = '';
    renderSaved();
  });
  $('exportBtn').addEventListener('click', () => runExport());
  $('expCancel').addEventListener('click', () => {
    if (exporting) cancelExport = true;
    else $('exporting').hidden = true;
  });

  $('fillBtn').addEventListener('click', () => {
    state.fill = !state.fill;
    $('fillBtn').classList.toggle('on', state.fill);
    if (video.videoWidth) resize();
  });

  renderSaved();

  window.addEventListener('resize', () => { if (video.videoWidth) resize(); });

  $('quality').addEventListener('change', (e) => {
    state.previewWidth = parseInt(e.target.value, 10);
    if (video.videoWidth) resize();
  });

  // detail is the render scale: the phone's own screen ratio by default, or a
  // fixed one when he would rather trade smoothness for sharpness
  $('detail').addEventListener('change', (e) => {
    const v = e.target.value;
    if (v === 'auto') {
      quality.pinned = false;
      quality.dpr = Math.min(window.devicePixelRatio || 1, 2);
    } else {
      quality.pinned = true;
      quality.dpr = parseFloat(v);
    }
    quality.lowSamples = 0;
    if (video.videoWidth) resize();
  });
}

function applyCurves(curves) {
  state.curves = curves;
  bakeCurves(curveTexture, curves);
  uniforms.curveOn.value = curvesFlat(curves) ? 0 : 1;
}

function mountCurves() {
  curveEditor = mountCurveEditor({
    canvas: $('curveCanvas'),
    tabs: $('curveTabs'),
    resetBtn: $('curveReset'),
    onChange: (curves) => applyCurves(curves),
  });

  $('saveBtn').addEventListener('click', () => {
    const suggested = state.preset || 'My look';
    const name = window.prompt('Name this look', suggested);
    if (!name) return;
    savePreset({
      name: name.trim().slice(0, 40),
      lookId: state.lookId,
      values: { ...state.values },
      curves: JSON.parse(JSON.stringify(state.curves)),
      // a look that used a LUT keeps it: loading the look back without its LUT
      // would be a different picture under the same name
      lut: state.lut.loaded ? { id: state.lut.id, name: state.lut.name } : null,
    });
    state.preset = name.trim().slice(0, 40);
    renderSaved();
  });
}

// ---------------------------------------------------------------- LUT

function lutMessage(text, isError) {
  const el = $('lutMsg');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.classList.remove('bad');
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.classList.toggle('bad', Boolean(isError));
}

function lutSizeText(parsed) {
  return parsed.is3D
    ? `${parsed.size}×${parsed.size}×${parsed.size} 3D`
    : `${parsed.size} points, 1D`;
}

function applyLutParsed(parsed, name, record) {
  bakeLut(parsed, lutTextures);
  const domain = lutDomain(parsed);
  uniforms.lutScale.value.set(domain.scale[0], domain.scale[1], domain.scale[2]);
  uniforms.lutOffset.value.set(domain.offset[0], domain.offset[1], domain.offset[2]);
  uniforms.lut1D.value = parsed.is3D ? 0 : 1;
  uniforms.lutStrength.value = state.lut.strength;
  uniforms.lutOn.value = 1;

  state.lut = {
    id: record ? record.id : '',
    name,
    is3D: parsed.is3D,
    size: parsed.size,
    strength: state.lut.strength,
    loaded: true,
  };

  $('lutName').textContent = name;
  $('lutRow').hidden = false;
  $('lutClear').hidden = false;
  $('lutSample').hidden = true;
  $('lutStrength').value = String(state.lut.strength);
  $('lutVal').textContent = Math.round(state.lut.strength * 100) + '%';
  lutMessage(lutSizeText(parsed), false);
}

function clearLut(alsoForget = true) {
  uniforms.lutOn.value = 0;
  state.lut = { id: '', name: '', is3D: false, size: 0, strength: state.lut.strength, loaded: false };
  $('lutName').textContent = 'none';
  $('lutRow').hidden = true;
  $('lutClear').hidden = true;
  $('lutSample').hidden = false;
  lutMessage('');
  if (alsoForget) setActiveLutId('');
}

async function importLutText(text, fallbackName) {
  let parsed;
  try {
    parsed = parseCube(text);
  } catch (err) {
    // a bad file says why, in the panel, and leaves whatever was loaded alone
    lutMessage(err && err.message ? err.message : 'That LUT could not be read.', true);
    return null;
  }
  const name = (parsed.title || fallbackName || 'LUT').slice(0, 40);
  const record = recordFromParsed(parsed, name);
  applyLutParsed(parsed, name, record);

  const saved = await putLut(record);
  setActiveLutId(saved ? record.id : '');
  if (!saved) lutMessage(lutSizeText(parsed) + ' · this session only, storage refused it', false);
  return state.lut;
}

async function importLutFile(file) {
  if (!file) return;
  let text;
  try {
    text = await file.text();
  } catch (err) {
    lutMessage('That file could not be read.', true);
    return;
  }
  await importLutText(text, file.name.replace(/\.cube$/i, ''));
}

async function loadLutById(id, name) {
  const record = await getLut(id);
  if (!record) {
    clearLut(false);
    lutMessage(`"${name || 'that LUT'}" is not on this phone any more`, true);
    return;
  }
  try {
    applyLutParsed(parsedFromRecord(record), record.name, record);
  } catch (err) {
    clearLut(false);
    lutMessage('That saved LUT could not be rebuilt.', true);
  }
}

// the LUT he imported last comes back with the page, the way saved looks do
async function restoreLut() {
  const id = getActiveLutId();
  if (!id) return;
  const record = await getLut(id);
  if (!record) {
    setActiveLutId('');
    return;
  }
  try {
    applyLutParsed(parsedFromRecord(record), record.name, record);
  } catch (err) {
    setActiveLutId('');
  }
}

function mountLut() {
  $('lutImport').addEventListener('click', () => $('lutFile').click());
  $('lutSample').addEventListener('click', async () => {
    try {
      const res = await fetch('./sample/warm-print-17.cube', { cache: 'no-cache' });
      if (!res.ok) throw new Error('missing');
      await importLutText(await res.text(), 'warm print');
    } catch (err) {
      lutMessage('The sample LUT could not be loaded.', true);
    }
  });
  $('lutFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) importLutFile(f);
    e.target.value = '';
  });
  $('lutClear').addEventListener('click', () => clearLut(true));
  $('lutStrength').addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    state.lut.strength = v;
    uniforms.lutStrength.value = v;
    $('lutVal').textContent = Math.round(v * 100) + '%';
  });
}

function applyPreset(preset) {
  applyLook(preset.lookId || state.lookId);
  if (preset.values) {
    for (const c of CONTROLS) {
      if (typeof preset.values[c.key] === 'number') state.values[c.key] = preset.values[c.key];
    }
    pushValues();
    syncSliders();
  }
  curveEditor.set(preset.curves || emptyCurves());
  applyCurves(curveEditor.curves);
  if (preset.lut && preset.lut.id) loadLutById(preset.lut.id, preset.lut.name);
  else clearLut(false);
  state.preset = preset.name;
}

function renderSaved() {
  const row = $('saved');
  const list = loadPresets();
  row.innerHTML = '';
  row.hidden = list.length === 0;
  for (const p of list) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.innerHTML = `<span>${p.name}</span><span class="kill" title="Delete">×</span>`;
    b.addEventListener('click', (e) => {
      if (e.target.classList.contains('kill')) {
        deletePreset(p.name);
        if (state.preset === p.name) state.preset = '';
        renderSaved();
        return;
      }
      applyPreset(p);
      renderSaved();
    });
    row.appendChild(b);
  }
}

function updateValueLabel(c) {
  const v = state.values[c.key];
  const digits = c.step < 0.01 ? 3 : 2;
  $('val-' + c.key).textContent = (v > 0 ? '+' : '') + v.toFixed(digits) + (c.unit || '');
}

function syncSliders() {
  for (const c of CONTROLS) {
    const input = $('in-' + c.key);
    input.value = String(state.values[c.key]);
    updateValueLabel(c);
  }
}

function syncChips() {
  for (const el of $('looks').children) {
    el.classList.toggle('on', el.dataset.id === state.lookId);
  }
}

// ---------------------------------------------------------------- test / deep links

function handleParams() {
  const p = new URLSearchParams(location.search);
  const pin = parseFloat(p.get('dpr') || '');
  if (pin > 0) { quality.pinned = true; quality.dpr = Math.min(pin, 3); }
  const look = p.get('look');
  if (look && LOOKS.some((l) => l.id === look)) applyLook(look);
  const clip = p.get('clip');
  if (clip) {
    loadURL(clip, p.get('name') || clip.split('/').pop()).then(() => {
      const t = parseFloat(p.get('t') || '0');
      if (p.get('pause') === '1') { video.pause(); updatePlayIcon(); }
      if (t > 0) {
        const seek = () => { video.currentTime = t; };
        if (video.readyState >= 2) seek(); else video.addEventListener('loadeddata', seek, { once: true });
      }
    }).catch(() => {});
  }
}

boot();
