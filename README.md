# Look

Film looks for phone footage, in the browser. Pick a clip, choose a stock, watch it change while it plays.

Built on three.js r187 `WebGPURenderer` and TSL, with a WebGL2 fallback. No models, no server, no upload:
the clip never leaves the device.

**Stocks:** Clean, Portra 400, Vision3 250D, Vision3 500T, CineStill 800T, Eterna 500, HP5 Plus, Bleach Bypass.

**Pipeline** (src/grade.js): linear decode, exposure and white balance, bright-pass halation and bloom,
Hable film curve, per-stock print grade in display space, grain with a luminance response, vignette, fade.
Every control is a uniform, so nothing recompiles when you move a slider.

Export: the graded frames are encoded at the clip's full resolution by the phone's own H.264 encoder
through WebCodecs, using mediabunny. Not canvas recording, so no 960 px ceiling and no bitrate cap.
The original audio is copied through untouched. Frames are rendered one at a time and streamed into the
encoder, so memory stays flat however long the clip is.

Open `index.html` over http (not file://), because it loads ES modules.
