// Export: the graded frames, encoded at full resolution by the phone's own
// hardware encoder through WebCodecs (via mediabunny). Not canvas recording.
//
// Video: every frame is rendered by the same shader the preview uses, then
// handed to the encoder. Audio: the original audio packets are copied through
// untouched, so the export keeps the clip's sound.
//
// Two ways to get the frames out of the clip, and the export picks one by
// measuring the device rather than assuming:
//
//   seek    - jump to each frame in turn and render it. Exact, and on a fast
//             decoder it is the quickest way through a short clip.
//   playback- play the clip once at its own speed and take each frame as the
//             browser presents it. Seeking is what makes a minute of footage
//             take minutes on a phone, and playback skips that cost entirely.
//             The catch is that a frame the browser never presents (because it
//             was busy) is a missing frame, so every gap is filled by seeking
//             that frame afterwards. Nothing is duplicated to cover a gap: a
//             duplicate frame is exactly the stutter this export was fixed for.
//
// Both paths write the same timestamps: frame N at N/fps with a duration of
// 1/fps, where fps is read from the clip's own packets.

import {
  Output, Mp4OutputFormat, BufferTarget, CanvasSource, EncodedAudioPacketSource,
  EncodedPacketSink, Input, BlobSource, ALL_FORMATS, canEncodeVideo,
} from 'mediabunny';

// Standard rates are fractions, not decimals: 29.97 is really 30000/1001.
// Writing 30 for a 29.97 clip drifts the picture against untouched audio.
const STANDARD_RATES = [
  24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60,
  100, 120000 / 1001, 120,
];

function snapRate(rate) {
  // the closest standard rate wins, so a measured 30 stays 30 and a measured
  // 29.97 becomes 30000/1001 rather than being rounded to a neighbour
  let best = null;
  let bestGap = Infinity;
  for (const r of STANDARD_RATES) {
    const gap = Math.abs(rate - r) / r;
    if (gap < bestGap) {
      bestGap = gap;
      best = r;
    }
  }
  if (best !== null && bestGap < 0.005) return best;
  return Math.round(rate * 1000) / 1000;
}

// What the clip actually runs at, read from the container rather than assumed.
// The packets give both the frame count and the spacing between frames, so the
// output can follow the source instead of imposing a rate on it.
async function readSourceTiming(file) {
  const empty = { fps: null, starts: null, durations: null, duration: null };
  if (!file) return empty;
  try {
    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    const track = await input.getPrimaryVideoTrack();
    if (!track) return empty;
    const sink = new EncodedPacketSink(track);
    const frames = [];
    let packet = await sink.getFirstPacket({ metadataOnly: true });
    while (packet && frames.length < 200000) {
      frames.push([packet.timestamp, packet.duration]);
      packet = await sink.getNextPacket(packet, { metadataOnly: true });
    }
    if (!frames.length) return empty;

    // packets do not always come back in presentation order, so sort them
    // before reading the spacing between frames
    frames.sort((a, b) => a[0] - b[0]);
    const starts = frames.map((f) => f[0]);
    const durations = frames.map((f) => f[1]);

    const deltas = [];
    for (let i = 1; i < starts.length; i++) deltas.push(starts[i] - starts[i - 1]);
    deltas.sort((a, b) => a - b);
    const median = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 0;
    const fps = median > 0 ? snapRate(1 / median) : null;
    const tail = durations[durations.length - 1] || median;
    return { fps, starts, durations, duration: starts[starts.length - 1] + tail };
  } catch (err) {
    return empty;
  }
}

// The moment in the clip that shows frame i: the middle of the frame's own
// display interval, so a seek that lands a few milliseconds off still returns
// that frame and not the one before it.
export function sampleTime(source, fps, i) {
  const step = 1 / fps;
  if (source.starts && source.starts[i] != null) {
    return source.starts[i] + (source.durations[i] || step) * 0.5;
  }
  return (i + 0.5) * step;
}

// Which frame a presented media time belongs to, from the container's own start
// times. A quarter of a frame of slack absorbs rounding in mediaTime.
function makeIndexer(source, fps, total) {
  const step = 1 / fps;
  if (!source.starts || !source.starts.length) {
    return (t) => Math.min(total - 1, Math.max(0, Math.round(t * fps)));
  }
  const starts = source.starts;
  return (t) => {
    const target = t + step * 0.25;
    let lo = 0;
    let hi = starts.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= target) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return Math.min(best, total - 1);
  };
}

function nextPresentedFrame(video, timeoutMs) {
  return new Promise((resolve) => {
    if (typeof video.requestVideoFrameCallback !== 'function') {
      resolve(null);
      return;
    }
    let settled = false;
    let handle = null;
    let timer = null;
    const finish = (meta) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (handle != null && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(handle); } catch (err) { /* already fired */ }
      }
      resolve(meta || null);
    };
    handle = video.requestVideoFrameCallback((now, meta) => finish(meta));
    timer = setTimeout(() => finish(null), timeoutMs);
  });
}

export async function exportClip({
  canvas,
  video,
  file,
  renderNow,
  seekExact,
  strategy = 'auto',
  fps: fallbackFps = 30,
  onRate,
  onProgress,
  onPhase,
  onPlan,
  isCancelled,
}) {
  if (!canEncodeVideo('avc')) {
    throw new Error('This browser has no hardware H.264 encoder.');
  }

  const startedAt = performance.now();

  // the canvas carries the framing that was on screen, which is not always the
  // clip's own size once a crop is applied
  const width = canvas.width;
  const height = canvas.height;

  if (onPhase) onPhase('reading the clip');
  // the clip's own rate, so frame N lands on a real frame N and never on a
  // repeat of the frame before it
  const source = await readSourceTiming(file);
  const fps = source.fps || fallbackFps;
  const duration = source.duration || video.duration || 0;
  const total = Math.max(1, source.starts ? source.starts.length : Math.round(duration * fps));
  const step = 1 / fps;
  if (onRate) onRate(fps);

  // A stock quality preset gave about 2.7 Mbit/s at 720p, which turns grain
  // into mush and rings around every edge - it looks like an old broadcast.
  // Film grain needs bits: roughly a fifth of a bit per pixel per frame.
  const bitrate = Math.round(
    Math.min(40e6, Math.max(3e6, width * height * fps * 0.2)),
  );

  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
  const videoSource = new CanvasSource(canvas, { codec: 'avc', bitrate });
  output.addVideoTrack(videoSource, { frameRate: fps });

  // audio: copy the original packets, no re-encode
  let audioSource = null;
  let audioSink = null;
  let audioCodec = null;
  let audioMeta = null;
  if (file) {
    try {
      const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
      const track = await input.getPrimaryAudioTrack();
      if (track) {
        audioCodec = track.codec;
        audioSource = new EncodedAudioPacketSource(track.codec);
        audioSink = new EncodedPacketSink(track);
        audioMeta = await track.getDecoderConfig();
        output.addAudioTrack(audioSource);
      }
    } catch (err) {
      audioSource = null;
      audioSink = null;
    }
  }

  await output.start();

  let audioDone = Promise.resolve();
  if (audioSink && audioSource) {
    audioDone = (async () => {
      try {
        let packet = await audioSink.getFirstPacket();
        let first = true;
        while (packet) {
          if (first && audioMeta) {
            await audioSource.add(packet, { decoderConfig: audioMeta });
            first = false;
          } else {
            await audioSource.add(packet);
          }
          packet = await audioSink.getNextPacket(packet);
        }
      } catch (err) {
        // a codec the container cannot carry should not kill the picture
      }
    })();
  }

  // Encoder backpressure: CanvasSource.add() snapshots the canvas the moment it
  // is called, so a frame is safe as soon as it is added; the promise it
  // returns only says the encoder wants to catch up. Holding a few in flight
  // keeps a frame callback from waiting on the encoder.
  const pending = [];
  const encodeAt = (i) => {
    renderNow(i);
    const p = videoSource.add(i * step, step);
    pending.push(p);
    if (pending.length > 8) return pending.shift();
    return null;
  };
  const drain = async () => {
    while (pending.length) {
      const p = pending.shift();
      try { await p; } catch (err) { /* surfaced by finalize */ }
    }
  };

  // -------------------------------------------------------------- capture paths

  async function captureSeeked(progressOffset = 0) {
    let done = 0;
    for (let i = 0; i < total; i++) {
      if (isCancelled && isCancelled()) return null;
      await seekExact(sampleTime(source, fps, i), step * 0.75);
      const back = encodeAt(i);
      if (back) await back;
      done++;
      if (onProgress) onProgress(i + 1, total);
    }
    return { mode: 'seek', presented: 0, filled: done, gaps: 0 };
  }

  async function capturePlayback() {
    const stats = { mode: 'playback', presented: 0, filled: 0, gaps: 0 };
    const indexAt = makeIndexer(source, fps, total);
    let ended = false;
    const onEnded = () => { ended = true; };
    video.addEventListener('ended', onEnded);

    if (onPhase) onPhase('starting playback');
    await seekExact(sampleTime(source, fps, 0), step * 0.75);
    try {
      await video.play();
    } catch (err) {
      video.removeEventListener('ended', onEnded);
      return null;
    }

    let next = 0;
    let silent = 0;
    const started = performance.now();
    const limitMs = duration * 1000 * 1.5 + 30000;

    while (next < total) {
      if (isCancelled && isCancelled()) {
        video.pause();
        video.removeEventListener('ended', onEnded);
        return null;
      }
      if (performance.now() - started > limitMs) break;

      const meta = await nextPresentedFrame(video, 400);
      if (!meta) {
        // the browser has stopped presenting frames (a background tab, a locked
        // screen, a stalled decoder). Before anything has been written, hand
        // back to the seek path; part-way through, finish the rest by seeking.
        if (++silent > 20) {
          video.pause();
          video.removeEventListener('ended', onEnded);
          if (next === 0) return null;
          break;
        }
        if (ended) break;
        continue;
      }
      silent = 0;

      const i = indexAt(meta.mediaTime);
      if (i < next) continue; // a frame we already wrote, or a re-presented one

      if (i > next) {
        // the browser skipped frames it never presented: fill them properly, by
        // seeking each one, instead of repeating the frame before it
        stats.gaps++;
        video.pause();
        for (let k = next; k < i && k < total; k++) {
          if (isCancelled && isCancelled()) {
            video.removeEventListener('ended', onEnded);
            return null;
          }
          await seekExact(sampleTime(source, fps, k), step * 0.75);
          const back = encodeAt(k);
          if (back) await back;
          stats.filled++;
          if (onProgress) onProgress(k + 1, total);
        }
        next = Math.min(i, total);
        // frame i was presented while we were paused, so playback will not hand
        // it to us again: take it from the frame we are sitting on, then carry
        // on from the one after it
        if (next < total) {
          await seekExact(sampleTime(source, fps, next), step * 0.75);
          const back = encodeAt(next);
          if (back) await back;
          stats.filled++;
          next++;
          if (onProgress) onProgress(next, total);
        }
        try {
          await video.play();
        } catch (err) {
          break;
        }
        // if playback keeps dropping far more frames than it presents, it is
        // not keeping up on this device: finish the rest by seeking, which is
        // never worse than the frame-by-frame path
        if (stats.filled > 20 && stats.presented * 2 < stats.filled) break;
        continue;
      }

      const back = encodeAt(i);
      if (back) await back;
      stats.presented++;
      next = i + 1;
      if (onProgress) onProgress(next, total);
    }

    video.pause();
    video.removeEventListener('ended', onEnded);

    // anything the playback never reached (the end of the clip, or a break)
    for (let k = next; k < total; k++) {
      if (isCancelled && isCancelled()) return null;
      await seekExact(sampleTime(source, fps, k), step * 0.75);
      const back = encodeAt(k);
      if (back) await back;
      stats.filled++;
      if (onProgress) onProgress(k + 1, total);
    }
    return stats;
  }

  // Which path is faster on this device is a measurement, not a guess. Two
  // numbers decide it: what one seek costs, and what one frame costs to render
  // and hand to the encoder. Playback can only beat seeking if a frame's work
  // fits inside a frame - otherwise the browser presents far fewer frames than
  // the clip has and every missing one has to be seeked anyway.
  let mode = strategy;
  if (mode === 'auto') {
    if (onPhase) onPhase('measuring');

    let renderMs = 0;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      renderNow(k);
      renderMs = performance.now() - t0; // the last one is the warmed-up cost
    }

    const probes = [0.12, 0.5, 0.86]
      .map((f) => Math.floor(total * f))
      .filter((i) => i > 0 && i < total);
    let seekMs = 0;
    for (const i of probes) {
      const t0 = performance.now();
      await seekExact(sampleTime(source, fps, i), step * 0.75);
      seekMs += performance.now() - t0;
    }
    if (probes.length) seekMs /= probes.length;

    const frameMs = 1000 / fps;
    const seekEstimate = (seekMs + renderMs) * total;
    const keepsUp = probes.length > 0 && renderMs * 2 < frameMs;
    const playEstimate = keepsUp ? duration * 1000 + 1200 : Infinity;
    // Playback is the default whenever a frame fits inside a frame: its cost is
    // the clip's own running time plus whatever it has to fill, and filling
    // stops paying for itself if the browser keeps dropping frames. Seeking is
    // only chosen when playback cannot keep up at all, or when the probes say
    // seeking is clearly cheaper than playing the clip once.
    mode = keepsUp && seekEstimate > playEstimate * 0.75 ? 'playback' : 'seek';
    if (onPlan) onPlan({ mode, seekMs, renderMs, seekEstimate, playEstimate, keepsUp });
  }

  let capture = null;
  if (mode === 'playback') {
    capture = await capturePlayback();
    // playback refused or stalled before writing anything: the seek path still
    // finishes the job, it just takes longer
    if (!capture) mode = 'seek';
  }
  if (mode === 'seek') {
    capture = await captureSeeked();
  }
  if (!capture) {
    await output.cancel();
    return null;
  }

  await drain();
  await audioDone;
  await output.finalize();

  return {
    blob: new Blob([output.target.buffer], { type: 'video/mp4' }),
    width,
    height,
    fps,
    fpsKnown: Boolean(source.fps),
    frames: total,
    audio: audioCodec,
    capture,
    seconds: (performance.now() - startedAt) / 1000,
  };
}
