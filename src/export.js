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

export async function exportClip({ canvas, renderFrame, video, file, fps = 30, onProgress, isCancelled }) {
  if (!canEncodeVideo('avc')) {
    throw new Error('This browser has no hardware H.264 encoder.');
  }

  const width = video.videoWidth;
  const height = video.videoHeight;
  const duration = video.duration;
  const total = Math.max(1, Math.round(duration * fps));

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

  for (let i = 0; i < total; i++) {
    if (isCancelled && isCancelled()) {
      await output.cancel();
      return null;
    }
    const t = i / fps;
    await renderFrame(t, i);
    await videoSource.add(t, 1 / fps);
    if (onProgress) onProgress(i + 1, total);
  }

  await audioDone;
  await output.finalize();

  return {
    blob: new Blob([output.target.buffer], { type: 'video/mp4' }),
    width,
    height,
    fps,
    frames: total,
    audio: audioCodec,
  };
}
