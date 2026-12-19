// LUT import: a .cube file parsed into a lookup texture the grade samples.
//
// The shader always samples the same two textures (one 3D, one 1D), allocated
// once at boot. Loading a LUT writes into them in place, so importing a look
// never rebuilds the node graph or recompiles a shader - the same reason every
// other control here is a uniform.
//
// .cube comes in two shapes:
//   3D - a cube of colours indexed by red, green and blue together (the usual
//        creative LUT). Data is ordered with red changing fastest.
//   1D - one strip of colours per channel: each channel is mapped through its
//        own curve, independently. Common for technical transforms.

import * as THREE from 'three/webgpu';

// 65 is the largest size in common use (DaVinci Resolve writes 65^3), so a
// smaller LUT is resampled up to it with the same trilinear interpolation the
// GPU would have done sampling the smaller texture.
export const LUT3D_SIZE = 65;
export const LUT1D_SIZE = 4096;

const MAX_3D = 128;
const MAX_1D = 65536;

function identity3D(size) {
  const data = new Uint8Array(size * size * size * 4);
  let i = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        data[i++] = Math.round((r / (size - 1)) * 255);
        data[i++] = Math.round((g / (size - 1)) * 255);
        data[i++] = Math.round((b / (size - 1)) * 255);
        data[i++] = 255;
      }
    }
  }
  return data;
}

function identity1D(size) {
  const data = new Uint8Array(size * 4);
  for (let i = 0; i < size; i++) {
    const v = Math.round((i / (size - 1)) * 255);
    data[i * 4 + 0] = v;
    data[i * 4 + 1] = v;
    data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  return data;
}

export function makeLutTextures() {
  const tex3 = new THREE.Data3DTexture(identity3D(LUT3D_SIZE), LUT3D_SIZE, LUT3D_SIZE, LUT3D_SIZE);
  tex3.minFilter = THREE.LinearFilter;
  tex3.magFilter = THREE.LinearFilter;
  tex3.wrapS = THREE.ClampToEdgeWrapping;
  tex3.wrapT = THREE.ClampToEdgeWrapping;
  tex3.wrapR = THREE.ClampToEdgeWrapping;
  tex3.generateMipmaps = false;
  tex3.colorSpace = THREE.NoColorSpace;
  tex3.needsUpdate = true;

  const tex1 = new THREE.DataTexture(identity1D(LUT1D_SIZE), LUT1D_SIZE, 1, THREE.RGBAFormat);
  tex1.minFilter = THREE.LinearFilter;
  tex1.magFilter = THREE.LinearFilter;
  tex1.wrapS = THREE.ClampToEdgeWrapping;
  tex1.wrapT = THREE.ClampToEdgeWrapping;
  tex1.generateMipmaps = false;
  tex1.colorSpace = THREE.NoColorSpace;
  tex1.needsUpdate = true;

  return { tex3, tex1 };
}

function parseTriple(parts, keyword, lineNo) {
  const out = parts.slice(1, 4).map(Number);
  if (out.length !== 3 || out.some((v) => !Number.isFinite(v))) {
    throw new Error(`Line ${lineNo}: ${keyword} needs three numbers.`);
  }
  return out;
}

// Parse a .cube file. Throws an Error whose message is written to be read by a
// person on a phone, because a malformed LUT must never fail silently.
export function parseCube(text) {
  if (typeof text !== 'string') throw new Error('That file could not be read as text.');
  const body = text.replace(/^\uFEFF/, '');
  if (!body.trim()) throw new Error('That file is empty.');

  const lines = body.split(/\r?\n/);
  let size3D = 0;
  let size1D = 0;
  let title = '';
  let domainMin = [0, 0, 0];
  let domainMax = [1, 1, 1];
  const values = [];

  for (let n = 0; n < lines.length; n++) {
    const lineNo = n + 1;
    const line = lines[n].replace(/#.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const head = parts[0].toUpperCase();

    if (head === 'TITLE') {
      title = line.slice(parts[0].length).trim().replace(/^"|"$/g, '');
      continue;
    }
    if (head === 'LUT_3D_SIZE') {
      size3D = parseInt(parts[1], 10);
      continue;
    }
    if (head === 'LUT_1D_SIZE') {
      size1D = parseInt(parts[1], 10);
      continue;
    }
    if (head === 'DOMAIN_MIN') {
      domainMin = parseTriple(parts, 'DOMAIN_MIN', lineNo);
      continue;
    }
    if (head === 'DOMAIN_MAX') {
      domainMax = parseTriple(parts, 'DOMAIN_MAX', lineNo);
      continue;
    }
    if (head === 'LUT_3D_INPUT_RANGE' || head === 'LUT_1D_INPUT_RANGE') {
      const range = parts.slice(1, 3).map(Number);
      if (range.length !== 2 || range.some((v) => !Number.isFinite(v))) {
        throw new Error(`Line ${lineNo}: ${head} needs two numbers.`);
      }
      domainMin = [range[0], range[0], range[0]];
      domainMax = [range[1], range[1], range[1]];
      continue;
    }

    // a data row: three colour values
    if (parts.length === 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        throw new Error(`Line ${lineNo}: "${line.slice(0, 32)}" is not a colour value.`);
      }
      values.push(r, g, b);
      continue;
    }

    // an unrecognised keyword is a real error: guessing past it would apply a
    // half-read LUT and look like the look simply does not work
    throw new Error(`Line ${lineNo}: "${head}" is not part of a .cube file.`);
  }

  if (!size3D && !size1D) {
    throw new Error('No LUT_3D_SIZE or LUT_1D_SIZE line: this is not a .cube file.');
  }
  if (size3D && size1D) {
    throw new Error('This file declares both a 3D and a 1D size; a LUT is one or the other.');
  }

  const is3D = size3D > 0;
  const size = is3D ? size3D : size1D;

  if (!Number.isFinite(size) || size < 2) {
    throw new Error(`${is3D ? 'LUT_3D_SIZE' : 'LUT_1D_SIZE'} ${size} is not a valid size.`);
  }
  if (is3D && size > MAX_3D) {
    throw new Error(`A ${size}-point 3D LUT is too large for a phone; 128 is the limit.`);
  }
  if (!is3D && size > MAX_1D) {
    throw new Error(`A ${size}-point 1D LUT is too large for a phone; 65536 is the limit.`);
  }

  const expected = (is3D ? size * size * size : size) * 3;
  if (values.length !== expected) {
    throw new Error(
      `${is3D ? `${size}×${size}×${size}` : `${size} entries`} needs ${expected.toLocaleString()} numbers, this file has ${values.length.toLocaleString()}.`,
    );
  }

  for (let c = 0; c < 3; c++) {
    if (!(domainMax[c] > domainMin[c])) {
      throw new Error('DOMAIN_MAX must be greater than DOMAIN_MIN.');
    }
  }

  return {
    title,
    is3D,
    size,
    domainMin,
    domainMax,
    values: Float32Array.from(values),
  };
}

function sample3D(values, size, r, g, b) {
  // trilinear read of the source cube at fractional grid position (r,g,b)
  const x0 = Math.floor(r);
  const y0 = Math.floor(g);
  const z0 = Math.floor(b);
  const fx = r - x0;
  const fy = g - y0;
  const fz = b - z0;
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const z1 = Math.min(size - 1, z0 + 1);
  const at = (x, y, z, c) => values[((z * size + y) * size + x) * 3 + c];
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c00 = at(x0, y0, z0, c) * (1 - fx) + at(x1, y0, z0, c) * fx;
    const c10 = at(x0, y1, z0, c) * (1 - fx) + at(x1, y1, z0, c) * fx;
    const c01 = at(x0, y0, z1, c) * (1 - fx) + at(x1, y0, z1, c) * fx;
    const c11 = at(x0, y1, z1, c) * (1 - fx) + at(x1, y1, z1, c) * fx;
    const c0 = c00 * (1 - fy) + c10 * fy;
    const c1 = c01 * (1 - fy) + c11 * fy;
    out[c] = c0 * (1 - fz) + c1 * fz;
  }
  return out;
}

function sample1D(values, size, pos, c) {
  const x0 = Math.floor(pos);
  const x1 = Math.min(size - 1, x0 + 1);
  const f = pos - x0;
  return values[x0 * 3 + c] * (1 - f) + values[x1 * 3 + c] * f;
}

const byte = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));

// Write a parsed LUT into the textures the shader is already sampling.
export function bakeLut(parsed, textures) {
  if (parsed.is3D) {
    const data = textures.tex3.image.data;
    const n = LUT3D_SIZE;
    const scale = parsed.size - 1;
    let i = 0;
    for (let b = 0; b < n; b++) {
      const bz = (b / (n - 1)) * scale;
      for (let g = 0; g < n; g++) {
        const gy = (g / (n - 1)) * scale;
        for (let r = 0; r < n; r++) {
          const rx = (r / (n - 1)) * scale;
          const c = sample3D(parsed.values, parsed.size, rx, gy, bz);
          data[i++] = byte(c[0]);
          data[i++] = byte(c[1]);
          data[i++] = byte(c[2]);
          data[i++] = 255;
        }
      }
    }
    textures.tex3.needsUpdate = true;
  } else {
    const data = textures.tex1.image.data;
    const n = LUT1D_SIZE;
    const scale = parsed.size - 1;
    for (let i = 0; i < n; i++) {
      const pos = (i / (n - 1)) * scale;
      data[i * 4 + 0] = byte(sample1D(parsed.values, parsed.size, pos, 0));
      data[i * 4 + 1] = byte(sample1D(parsed.values, parsed.size, pos, 1));
      data[i * 4 + 2] = byte(sample1D(parsed.values, parsed.size, pos, 2));
      data[i * 4 + 3] = 255;
    }
    textures.tex1.needsUpdate = true;
  }
}

// The shader maps a display value into the LUT's own input range.
export function lutDomain(parsed) {
  const scale = [0, 0, 0];
  const offset = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const lo = parsed.domainMin[c];
    const hi = parsed.domainMax[c];
    scale[c] = 1 / (hi - lo);
    offset[c] = -lo / (hi - lo);
  }
  return { scale, offset };
}

// ---------------------------------------------------------------- persistence
//
// The parsed cube is kept at its own size (a 33^3 LUT is 108 KB as bytes, a
// 65^3 is 823 KB), not at the 65^3 the texture holds, so a phone's storage is
// not spent on data the file already describes.

export function recordFromParsed(parsed, name) {
  const rgb = new Uint8Array(parsed.values.length);
  for (let i = 0; i < parsed.values.length; i++) rgb[i] = byte(parsed.values[i]);
  return {
    id: hashBytes(rgb, `${parsed.is3D ? '3d' : '1d'}:${parsed.size}`),
    name: name || parsed.title || 'LUT',
    is3D: parsed.is3D,
    size: parsed.size,
    domainMin: parsed.domainMin.slice(),
    domainMax: parsed.domainMax.slice(),
    rgb,
  };
}

export function parsedFromRecord(record) {
  const values = new Float32Array(record.rgb.length);
  for (let i = 0; i < record.rgb.length; i++) values[i] = record.rgb[i] / 255;
  return {
    title: record.name,
    is3D: record.is3D,
    size: record.size,
    domainMin: record.domainMin.slice(),
    domainMax: record.domainMax.slice(),
    values,
  };
}

function hashBytes(bytes, salt) {
  let h = 2166136261 >>> 0;
  const s = salt || '';
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  for (let i = 0; i < bytes.length; i += 3) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= bytes.length;
  h = Math.imul(h, 16777619) >>> 0;
  return h.toString(16).padStart(8, '0');
}
