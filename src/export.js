// Export: the graded frames, encoded at full resolution by the phone's own
// hardware encoder through WebCodecs (via mediabunny). Not canvas recording.
//
// Video: every frame is rendered by the same shader the preview uses, then
// handed to the encoder. Audio: the original audio packets are copied through
// untouched, so the export keeps the clip's sound.

import {
  Output, Mp4OutputFormat, BufferTarget, CanvasSource, EncodedAudioPacketSource,
  EncodedPacketSink, Input, BlobSource, ALL_FORMATS, QUALITY_HIGH, canEncodeVideo,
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

export async function exportClip({ canvas, renderFrame, video, file, fps: fallbackFps = 30, onRate, onProgress, isCancelled }) {
  if (!canEncodeVideo('avc')) {
    throw new Error('This browser has no hardware H.264 encoder.');
  }

  // the canvas carries the framing that was on screen, which is not always the
  // clip's own size once a crop is applied
  const width = canvas.width;
  const height = canvas.height;

  // the clip's own rate, so frame N lands on a real frame N and never on a
  // repeat of the frame before it
  const source = await readSourceTiming(file);
  const fps = source.fps || fallbackFps;
  const duration = source.duration || video.duration;
  const total = Math.max(1, source.starts ? source.starts.length : Math.round(duration * fps));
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

  // sample the middle of each frame's display interval: a seek that lands a
  // few milliseconds early or late still returns the right frame instead of
  // the one before it
  const step = 1 / fps;
  const last = Math.max(0, duration - 0.002);
  for (let i = 0; i < total; i++) {
    if (isCancelled && isCancelled()) {
      await output.cancel();
      return null;
    }
    // the middle of the frame's own display interval, taken from the container:
    // a seek that lands a few milliseconds off still returns that frame and not
    // the one before it
    const sample = source.starts
      ? Math.min(last, source.starts[i] + (source.durations[i] || step) * 0.5)
      : Math.min(last, (i + 0.5) * step);
    await renderFrame(sample, i);
    // the timestamp is the frame's own position, not whatever the seek returned
    await videoSource.add(i * step, step);
    if (onProgress) onProgress(i + 1, total);
  }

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
  };
}
