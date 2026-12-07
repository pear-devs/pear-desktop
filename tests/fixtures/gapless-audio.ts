export function wav(seconds: number) {
  const rate = 8000,
    frames = rate * seconds;
  const bytes = new ArrayBuffer(44 + frames * 2),
    view = new DataView(bytes);
  const str = (at: number, text: string) =>
    [...text].forEach((x, i) => view.setUint8(at + i, x.charCodeAt(0)));
  str(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, 'data');
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++)
    view.setInt16(44 + i * 2, Math.sin(i * 0.2) * 6000, true);
  return bytes;
}

// Encode a non-periodic synthetic next song with the browser's real Opus
// encoder. No microphone, music file, account, URL or remote request is used.
export async function opus(seconds = 11) {
  const context = new AudioContext();
  const buffer = context.createBuffer(
    1,
    context.sampleRate * seconds,
    context.sampleRate,
  );
  const data = buffer.getChannelData(0);
  let seed = 23,
    smoothed = 0;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    smoothed = smoothed * 0.8 + (seed / 0xffffffff - 0.5) * 0.2;
    data[i] = smoothed * 2;
  }
  const destination = context.createMediaStreamDestination();
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(destination);
  const recorder = new MediaRecorder(destination.stream, {
    mimeType: 'audio/webm;codecs=opus',
    audioBitsPerSecond: 64000,
  });
  const chunks: Blob[] = [];
  recorder.ondataavailable = ({ data }) => chunks.push(data);
  const ended = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
  });
  source.onended = () => recorder.stop();
  recorder.start();
  await context.resume();
  source.start();
  await ended;
  destination.stream.getTracks().forEach((track) => track.stop());
  await context.close();
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}
