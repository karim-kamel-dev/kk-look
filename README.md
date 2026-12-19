# Look

Film looks for phone footage, in the browser. Pick a clip, choose a stock, grade it, export it.

Built on three.js r187 `WebGPURenderer` and TSL, with a WebGL2 fallback. No models, no server, no upload:
the clip never leaves the device.

Live: https://karim-kamel-dev.github.io/kk-look/

**Stocks:** Clean, Portra 400, Vision3 250D, Vision3 500T, CineStill 800T, Eterna 500, HP5 Plus, Bleach Bypass.

**Controls:** exposure, contrast, warmth, saturation, halation, grain, vignette, fade, plus render detail.
Composite and per-channel curves. Imported `.cube` LUTs, 3D and 1D. Named looks saved on the device.
Hold to compare against the original. Fill crops to the screen, and the export writes that crop.

**Pipeline** (src/grade.js): linear decode, exposure and white balance, bright-pass halation and bloom,
Hable film curve, per-stock print grade in display space, contrast, saturation, split toning,
curves (per channel then composite), imported LUT, halation and bloom added back, grain, vignette, fade.
Every control is a uniform, so nothing recompiles when you move a slider.

**Where the LUT sits, and why:** after the curves, before halation and grain. A `.cube` is a complete
transform written for a normalised picture - it carries its own contrast and colour - so it goes last in
the colour chain: it sees the image the stock and the curves produced, and nothing after it re-shapes its
result. Before the curves would mean grading the LUT's output instead of the picture, which breaks the
look its author made. Halation, grain, vignette and fade stay on top of it, like film over a print.

**LUT storage** (src/store.js): the imported cube goes into IndexedDB, not localStorage - a 65^3 LUT is
close to a megabyte and localStorage is only a few megabytes for the whole origin. The id of the active
LUT is remembered, so it comes back with the page. The shader samples one fixed 3D texture and one fixed
1D texture, allocated at boot, so importing a look writes into them instead of rebuilding the node graph.

**Export** (src/export.js): WebCodecs through mediabunny, at the clip's own frame rate read from its
packets, with the audio packets copied through untouched. Frame N is written at N/fps, so a 29.97 clip
stays 30000/1001 instead of drifting against its own audio.

Two ways to get the frames, chosen by measuring the device at the start of the export:
play the clip through once and take each frame as the browser presents it (fast - seeking is what makes a
minute of footage take minutes on a phone), or seek each frame (exact, and quicker on a short clip when
the decoder is fast). A frame the browser never presented during playback is filled by seeking it, never
by repeating the frame before it: a duplicate frame is the stutter the export was fixed for.
`?capture=seek` or `?capture=playback` forces one path.

Open `index.html` over http (not file://), because it loads ES modules.
