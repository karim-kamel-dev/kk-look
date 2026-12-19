// The look pipeline.
//
// One node graph, driven entirely by uniforms, so switching a film stock or
// moving a slider never recompiles a shader.
//
// Order of operations, which is the order light actually goes through a lens
// and a piece of film:
//   1. decode the video frame from sRGB to linear light
//   2. exposure and white balance
//   3. bright pass, blurred: this is the light that scatters in the film base
//      (halation) and in the lens (bloom)
//   4. film tone curve with a soft shoulder (Hable)
//   5. grade in display space: per-stock lift/slope/power, contrast S-curve,
//      saturation, split toning
//   6. halation and bloom added back
//   7. grain, vignette, fade
//   8. back to linear, so the renderer's own output transform does the sRGB
//      encode once and only once

import * as THREE from 'three/webgpu';
import {
  Fn, vec2, vec3, vec4, float, uniform, texture, texture3D, uv,
  mix, clamp, max, min, pow, step, dot, smoothstep, fract, length,
  convertToTexture,
} from 'three/tsl';
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js';

const srgbToLinear = Fn(([c]) => {
  const lo = c.mul(1.0 / 12.92);
  const hi = pow(c.add(0.055).mul(1.0 / 1.055), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
});

const linearToSrgb = Fn(([c]) => {
  const lo = c.mul(12.92);
  const hi = pow(c, vec3(1.0 / 2.4)).mul(1.055).sub(0.055);
  return mix(lo, hi, step(vec3(0.0031308), c));
});

// Hable's filmic curve. Per-channel, so highlights desaturate the way film
// does instead of just clipping.
const filmCurve = Fn(([c, w]) => {
  const A = float(0.15), B = float(0.50), C = float(0.10);
  const D = float(0.20), E = float(0.02), F = float(0.30);

  const f = (x) => x.mul(x.mul(A).add(C.mul(B)))
    .add(D.mul(E))
    .div(x.mul(x.mul(A).add(B)).add(D.mul(F)))
    .sub(E.div(F));

  return f(max(c, vec3(0))).div(f(vec3(w)));
});

// Dave Hoskins' hash: stable, no sine banding at high coordinates.
const hash21 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031));
  const d = dot(p3, vec3(p3.y, p3.z, p3.x).add(33.33));
  const q = p3.add(d);
  return fract(q.x.add(q.y).mul(q.z));
});

export function buildGrade(videoTexture, curveTexture, lut3DTexture, lut1DTexture) {
  const u = {
    // light
    exposure: uniform(0),
    warmth: uniform(0),
    white: uniform(6),
    wb: uniform(new THREE.Vector3(1, 1, 1)),
    // grade
    contrast: uniform(0),
    saturation: uniform(1),
    lift: uniform(new THREE.Vector3()),
    slope: uniform(new THREE.Vector3(1, 1, 1)),
    power: uniform(new THREE.Vector3(1, 1, 1)),
    shadowTint: uniform(new THREE.Vector3()),
    highlightTint: uniform(new THREE.Vector3()),
    // film
    halation: uniform(0),
    halationTint: uniform(new THREE.Vector3(1, 0.4, 0.2)),
    bloom: uniform(0.1),
    grain: uniform(0),
    grainSize: uniform(1.6),
    grainChroma: uniform(0.3),
    vignette: uniform(0),
    fade: uniform(0),
    bw: uniform(0),
    bwWeights: uniform(new THREE.Vector3(0.3, 0.59, 0.11)),
    // runtime
    frame: uniform(0),
    resolution: uniform(new THREE.Vector2(1280, 720)),
    uvScale: uniform(new THREE.Vector2(1, 1)),
    uvOffset: uniform(new THREE.Vector2(0, 0)),
    flipY: uniform(0),
    compare: uniform(0),
    // grading curves, sampled from a baked lookup texture
    curveOn: uniform(0),
    // imported LUT: one 3D texture and one 1D strip are always bound, and the
    // uniforms pick which one is read, so importing a look never recompiles
    lutOn: uniform(0),
    lutStrength: uniform(1),
    lut1D: uniform(0),
    lutScale: uniform(new THREE.Vector3(1, 1, 1)),
    lutOffset: uniform(new THREE.Vector3(0, 0, 0)),
  };

  // three decodes the sRGB video texture to linear light for us
  // orientation is calibrated once at runtime (see calibrateOrientation), because
  // video textures do not arrive the same way on every renderer backend
  const baseUV = uv().mul(u.uvScale).add(u.uvOffset);
  const srcUV = vec2(baseUV.x, mix(baseUV.y, float(1).sub(baseUV.y), u.flipY));
  const lin = clamp(texture(videoTexture, srcUV).rgb, 0, 1);

  // exposure, white balance, temperature
  const evGain = pow(float(2), u.exposure);
  const tempGain = vec3(
    float(1).add(u.warmth.mul(0.13)),
    float(1).sub(u.warmth.mul(0.035)),
    float(1).sub(u.warmth.mul(0.13)),
  );
  const exposed = lin.mul(evGain).mul(u.wb).mul(tempGain);

  // the light that scatters: everything above the film's shoulder
  // only real highlights scatter; a lower threshold makes every mid-tone edge
  // glow, which reads as a soft duplicate outline laid over the picture
  const bright = max(exposed.sub(vec3(0.88)), vec3(0));

  // the halo has to be the same size relative to the picture at any render
  // resolution, otherwise the preview is a soft glow and the export is a tight
  // rim tracing every highlight
  const rel = u.resolution.y.div(405.0);
  const halo = gaussianBlur(convertToTexture(bright), vec2(rel), 11, { resolutionScale: 0.5 }).rgb;

  // and it must not pile up against the frame border, which reads as a hard
  // bright line along the edge of the picture
  const edgeDist = min(min(uv().x, float(1).sub(uv().x)), min(uv().y, float(1).sub(uv().y)));
  const edgeMask = smoothstep(0.0, 0.035, edgeDist);
  const haloMasked = halo.mul(edgeMask);

  // film curve, then into display space for grading
  const mapped = clamp(filmCurve(exposed, u.white), 0, 1);
  let g = linearToSrgb(mapped);

  // per-stock print grade (ASC CDL shape)
  g = max(g.mul(u.slope).add(u.lift), vec3(0)).pow(u.power);

  // contrast as an S-curve, so it never clips hard
  const s = g.mul(g).mul(g.mul(-2).add(3));
  g = mix(g, s, u.contrast);

  // saturation
  const luma = dot(g, vec3(0.2126, 0.7152, 0.0722));
  g = mix(vec3(luma), g, u.saturation);

  // split toning: cool shadows, warm highlights, or whatever the stock does
  const shadowW = float(1).sub(smoothstep(0.0, 0.55, luma));
  const highlightW = smoothstep(0.45, 1.0, luma);
  g = g.add(u.shadowTint.mul(shadowW)).add(u.highlightTint.mul(highlightW));

  // Grading curves, after the stock's own grade so they shape the picture the
  // stock produced, and before halation, grain and vignette so those still sit
  // on top like film rather than being curved themselves. Per-channel first,
  // then the composite curve on the result, which is the order a grading app
  // uses. A flat curve is skipped entirely, so existing stocks are untouched.
  const curveAt = (v, ch) => texture(curveTexture, vec2(clamp(v, 0, 1), 0.5))[ch];
  const perChannel = vec3(curveAt(g.x, 'x'), curveAt(g.y, 'y'), curveAt(g.z, 'z'));
  const curved = vec3(
    curveAt(perChannel.x, 'w'),
    curveAt(perChannel.y, 'w'),
    curveAt(perChannel.z, 'w'),
  );
  g = mix(g, curved, u.curveOn);

  // Imported LUT, after the curves and before the film layers.
  //
  // A .cube is a complete transform written for a normalised picture, not a
  // nudge: it carries its own contrast and colour. So it goes last in the
  // colour chain, where it sees the image the stock and the curves produced and
  // its result is not re-shaped by anything after it. Before the curves would
  // mean grading the LUT's output rather than the picture, which breaks the
  // look its author made. Halation, grain, vignette and fade stay on top of it,
  // like film over a print.
  //
  // The domain maps a display value into the range the file declares: most are
  // 0..1, but a file written for a wider range says so, and sampling it as if
  // it were 0..1 would crush the picture.
  const lutCoord = clamp(g.mul(u.lutScale).add(u.lutOffset), 0, 1);
  const lut3 = texture3D(lut3DTexture, lutCoord).rgb;
  const lut1 = vec3(
    texture(lut1DTexture, vec2(lutCoord.x, 0.5)).x,
    texture(lut1DTexture, vec2(lutCoord.y, 0.5)).y,
    texture(lut1DTexture, vec2(lutCoord.z, 0.5)).z,
  );
  const lutColor = mix(lut3, lut1, u.lut1D);
  g = mix(g, clamp(lutColor, 0, 1), u.lutOn.mul(u.lutStrength));

  // halation and bloom, added in display space
  g = g.add(haloMasked.mul(u.halationTint).mul(u.halation).mul(0.7));
  g = g.add(haloMasked.mul(u.bloom).mul(0.8));

  // grain: monochrome by default, with a little chroma noise, strongest in the
  // midtones and nearly gone in the blacks and the highlights
  const gp = uv().mul(u.resolution).div(u.grainSize.mul(rel));
  const f1 = vec2(u.frame.mul(37.0), u.frame.mul(17.0));
  const f2 = vec2(u.frame.mul(53.0).add(11.0), u.frame.mul(29.0).add(7.0));
  const nA = hash21(gp.add(f1));
  const nB = hash21(gp.add(vec2(43.1, 17.7)).add(f1));
  const nC = hash21(gp.add(vec2(91.3, 55.2)).add(f2));
  const mono = nA;
  const chroma = vec3(nA, nB, nC);
  const noise = mix(vec3(mono), chroma, u.grainChroma).sub(vec3(0.5));
  const resp = smoothstep(0.02, 0.28, luma).mul(float(1).sub(smoothstep(0.72, 1.0, luma)));
  g = g.add(noise.mul(u.grain).mul(resp).mul(0.16));

  // vignette
  const d = uv().sub(0.5).mul(vec2(1.0, 0.9));
  const vig = smoothstep(0.32, 0.82, length(d));
  g = g.mul(float(1).sub(vig.mul(u.vignette)));

  // fade: raises the blacks and compresses the range, like a print left to age
  g = g.mul(float(1).sub(u.fade.mul(0.55))).add(u.fade.mul(0.42));

  // black and white
  const bwv = dot(g, u.bwWeights);
  g = mix(g, vec3(bwv), u.bw);

  g = clamp(g, 0, 1);

  // hold to compare against the untouched frame
  const plain = linearToSrgb(clamp(lin, 0, 1));
  g = mix(g, plain, u.compare);

  return {
    node: vec4(srgbToLinear(g), 1),
    rawNode: vec4(lin, 1),
    debugNodes: {
      solid: vec4(0.1, 0.5, 0.9, 1),
      uv: vec4(uv().x, uv().y, 0, 1),
      sample: vec4(texture(videoTexture, vec2(0.5, 0.5)).rgb, 1),
    },
    uniforms: u,
  };
}
