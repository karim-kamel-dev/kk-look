import * as THREE from 'three/webgpu';
import { buildGrade } from './grade.js';
import { LOOKS, DEFAULT_LOOK, CONTROLS } from './looks.js';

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
  backend: '',
  ready: false,
};

// ---------------------------------------------------------------- renderer

let renderer, pipeline, uniforms;

function fail(message) {
  const el = $('error');
  el.hidden = false;
  el.textContent = message;
}

async function boot() {
  try {
    const forceWebGL = new URLSearchParams(location.search).get('backend') === 'webgl';
    renderer = new THREE.WebGPURenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance', forceWebGL });
    renderer.setPixelRatio(1);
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

  const grade = buildGrade(videoTexture);
  uniforms = grade.uniforms;

  pipeline = new THREE.RenderPipeline(renderer);
  pipeline.outputNode = grade.node;

  buildUI();
  applyLook(state.lookId);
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
      const r = uniforms.resolution.value;
      $('perf').textContent = `${Math.round(r.x)}×${Math.round(r.y)} · ${fps} fps · ${state.backend}`;
      frames = 0;
      acc = 0;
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
  const cap = state.previewWidth > 0 ? state.previewWidth : vw;
  const w = Math.max(2, Math.min(vw, cap));
  const h = Math.max(2, Math.round((w * vh) / vw));
  renderer.setSize(w, h, false);
  uniforms.resolution.value.set(w, h);
}

function showLoaded(name) {
  $('empty').hidden = true;
  $('panel').hidden = false;
  $('hud').hidden = false;
  $('compareBtn').hidden = false;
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
  const url = URL.createObjectURL(file);
  loadURL(url, file.name).catch(() => {});
}

function updatePlayIcon() {
  $('playIcon').textContent = video.paused ? '▶' : '❚❚';
}

video.addEventListener('timeupdate', () => {
  if (!video.duration) return;
  $('scrub').value = String(Math.round((video.currentTime / video.duration) * 1000));
  $('time').textContent = fmt(video.currentTime);
});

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

  $('resetBtn').addEventListener('click', () => applyLook(state.lookId));

  $('quality').addEventListener('change', (e) => {
    state.previewWidth = parseInt(e.target.value, 10);
    if (video.videoWidth) resize();
  });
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
