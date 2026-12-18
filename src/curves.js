// Curves: a composite curve plus one per channel, baked into a small lookup
// texture that the shader samples. A flat curve is the identity, so a stock
// with no curve applied comes out exactly as it did before.

import * as THREE from 'three/webgpu';

export const CURVE_SIZE = 256;
export const CHANNELS = ['rgb', 'r', 'g', 'b'];

export function identityCurve() {
  return [[0, 0], [1, 1]];
}

export function emptyCurves() {
  return { rgb: identityCurve(), r: identityCurve(), g: identityCurve(), b: identityCurve() };
}

export function isIdentity(points) {
  if (!points || points.length !== 2) return false;
  const [[x0, y0], [x1, y1]] = points;
  return Math.abs(x0) < 1e-6 && Math.abs(y0) < 1e-6 && Math.abs(x1 - 1) < 1e-6 && Math.abs(y1 - 1) < 1e-6;
}

export function curvesFlat(curves) {
  return CHANNELS.every((c) => isIdentity(curves[c]));
}

// Monotone cubic interpolation (Fritsch-Carlson): smooth, and it never
// overshoots, so dragging a point cannot invent a wiggle that was not there.
function tangents(points) {
  const n = points.length;
  const d = new Array(Math.max(0, n - 1));
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1][0] - points[i][0];
    d[i] = dx === 0 ? 0 : (points[i + 1][1] - points[i][1]) / dx;
  }
  const m = new Array(n);
  m[0] = d[0] || 0;
  m[n - 1] = d[n - 2] || 0;
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else m[i] = (d[i - 1] + d[i]) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      m[i] = t * a * d[i];
      m[i + 1] = t * b * d[i];
    }
  }
  return m;
}

export function evalCurve(points, x) {
  if (!points || points.length < 2) return x;
  const pts = points;
  if (x <= pts[0][0]) return pts[0][1];
  if (x >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  const m = tangents(pts);
  let i = 0;
  while (i < pts.length - 2 && x > pts[i + 1][0]) i++;
  const [x0, y0] = pts[i];
  const [x1, y1] = pts[i + 1];
  const h = x1 - x0;
  if (h <= 0) return y0;
  const t = (x - x0) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  const v = h00 * y0 + h10 * h * m[i] + h01 * y1 + h11 * h * m[i + 1];
  return Math.min(1, Math.max(0, v));
}

export function makeCurveTexture() {
  const data = new Uint8Array(CURVE_SIZE * 4);
  const tex = new THREE.DataTexture(data, CURVE_SIZE, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function bakeCurves(texture, curves) {
  const data = texture.image.data;
  for (let i = 0; i < CURVE_SIZE; i++) {
    const x = i / (CURVE_SIZE - 1);
    const r = evalCurve(curves.r, x);
    const g = evalCurve(curves.g, x);
    const b = evalCurve(curves.b, x);
    // composite curve last, applied to each channel's own result
    data[i * 4 + 0] = Math.round(evalCurve(curves.rgb, r) * 255);
    data[i * 4 + 1] = Math.round(evalCurve(curves.rgb, g) * 255);
    data[i * 4 + 2] = Math.round(evalCurve(curves.rgb, b) * 255);
    data[i * 4 + 3] = Math.round(evalCurve(curves.rgb, x) * 255);
  }
  texture.needsUpdate = true;
}

// ---------------------------------------------------------------- the editor

const COLORS = { rgb: '#e9e2d4', r: '#e2695f', g: '#6fbf73', b: '#6c9de0' };
const HIT = 22;

export function mountCurveEditor({ canvas, tabs, resetBtn, onChange }) {
  const ctx = canvas.getContext('2d');
  let curves = emptyCurves();
  let channel = 'rgb';
  let drag = null;
  let hover = null;

  const points = () => curves[channel];

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    draw();
  }

  // the plot is inset so the corner handles are fully visible and grabbable
  const PAD = Math.round(14 * Math.min(2, window.devicePixelRatio || 1));
  const plotW = () => Math.max(1, canvas.width - PAD * 2);
  const plotH = () => Math.max(1, canvas.height - PAD * 2);
  const toPx = (x, y) => [PAD + x * plotW(), PAD + (1 - y) * plotH()];
  const toUnit = (px, py) => [
    Math.min(1, Math.max(0, (px - PAD) / plotW())),
    Math.min(1, Math.max(0, 1 - (py - PAD) / plotH())),
  ];

  function draw() {
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      ctx.beginPath();
      ctx.moveTo(PAD + (plotW() * i) / 4, PAD);
      ctx.lineTo(PAD + (plotW() * i) / 4, PAD + plotH());
      ctx.moveTo(PAD, PAD + (plotH() * i) / 4);
      ctx.lineTo(PAD + plotW(), PAD + (plotH() * i) / 4);
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD, PAD + plotH());
    ctx.lineTo(PAD + plotW(), PAD);
    ctx.stroke();
    ctx.setLineDash([]);

    // the other channels, faint, for reference
    for (const c of ['rgb', 'r', 'g', 'b']) {
      if (c === channel || isIdentity(curves[c])) continue;
      ctx.strokeStyle = 'rgba(255,255,255,0.13)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i <= 64; i++) {
        const x = i / 64;
        const [px, py] = toPx(x, evalCurve(curves[c], x));
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    ctx.strokeStyle = COLORS[channel];
    ctx.lineWidth = Math.max(1.5, (canvas.width / 320) * 1.6);
    ctx.beginPath();
    for (let i = 0; i <= 128; i++) {
      const x = i / 128;
      const [px, py] = toPx(x, evalCurve(points(), x));
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    const r = Math.max(4, (canvas.width / 320) * 5);
    for (const [x, y] of points()) {
      const [px, py] = toPx(x, y);
      ctx.beginPath();
      ctx.arc(px, py, hover === [x, y] ? r * 1.3 : r, 0, Math.PI * 2);
      ctx.fillStyle = '#111';
      ctx.fill();
      ctx.strokeStyle = COLORS[channel];
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  function emit() {
    draw();
    if (onChange) onChange(curves);
  }

  function localPoint(e) {
    const rect = canvas.getBoundingClientRect();
    const dpr = canvas.width / rect.width;
    return [(e.clientX - rect.left) * dpr, (e.clientY - rect.top) * dpr];
  }

  function findNear(px, py) {
    const list = points();
    for (let i = 0; i < list.length; i++) {
      const [qx, qy] = toPx(list[i][0], list[i][1]);
      if (Math.hypot(qx - px, qy - py) <= HIT * (canvas.width / 320)) return i;
    }
    return -1;
  }

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const [px, py] = localPoint(e);
    const list = points();
    const hit = findNear(px, py);
    if (hit >= 0) {
      drag = { ref: list[hit], edge: hit === 0 ? -1 : hit === list.length - 1 ? 1 : 0 };
    } else {
      const [x, y] = toUnit(px, py);
      const point = [x, y];
      list.push(point);
      list.sort((a, b) => a[0] - b[0]);
      drag = { ref: point, edge: 0 };
    }
    draw();
  });

  canvas.addEventListener('pointermove', (e) => {
    const [px, py] = localPoint(e);
    if (!drag) {
      const near = findNear(px, py);
      hover = near >= 0 ? points()[near] : null;
      draw();
      return;
    }
    const [x, y] = toUnit(px, py);
    const point = drag.ref;
    // the ends stay pinned to the edges so the curve always spans the range
    if (drag.edge === -1) point[0] = 0;
    else if (drag.edge === 1) point[0] = 1;
    else point[0] = Math.min(0.995, Math.max(0.005, x));
    point[1] = y;
    points().sort((a, b) => a[0] - b[0]);
    emit();
  });

  const end = () => {
    drag = null;
    draw();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', () => {
    if (!drag) hover = null;
    draw();
  });

  // a point can be removed by tapping it twice, which is what a finger can do
  let lastTap = { at: 0, index: -1 };
  canvas.addEventListener('click', (e) => {
    const [px, py] = localPoint(e);
    const hit = findNear(px, py);
    const list = points();
    if (hit <= 0 || hit >= list.length - 1) return;
    const now = Date.now();
    if (lastTap.index === hit && now - lastTap.at < 500) {
      list.splice(hit, 1);
      emit();
      lastTap = { at: 0, index: -1 };
    } else {
      lastTap = { at: now, index: hit };
    }
  });

  for (const btn of tabs.querySelectorAll('button')) {
    btn.addEventListener('click', () => {
      channel = btn.dataset.channel;
      for (const b of tabs.querySelectorAll('button')) b.classList.toggle('on', b === btn);
      draw();
    });
  }

  resetBtn.addEventListener('click', () => {
    curves[channel] = identityCurve();
    emit();
  });

  window.addEventListener('resize', resize);
  if (typeof ResizeObserver === 'function') {
    // the panel is hidden until a clip is loaded, so the canvas has no size at
    // mount time and has to be measured again when it appears
    new ResizeObserver(() => resize()).observe(canvas);
  }
  resize();

  return {
    get curves() {
      return curves;
    },
    set(next) {
      curves = {
        rgb: (next && next.rgb) || identityCurve(),
        r: (next && next.r) || identityCurve(),
        g: (next && next.g) || identityCurve(),
        b: (next && next.b) || identityCurve(),
      };
      draw();
      if (onChange) onChange(curves);
    },
    redraw: draw,
    resize,
    reset() {
      curves = emptyCurves();
      emit();
    },
  };
}
