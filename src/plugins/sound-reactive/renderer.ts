import { waitForElement } from '@/utils/wait-for-element';

import type { SoundReactiveConfig } from './types';
import type { RendererContext } from '@/types/contexts';

const CANVAS_ID = 'sound-reactive-progress';
const PULSE_ID = 'sound-reactive-pulse';
const BAR_SELECTOR = '#progress-bar';
const VIDEO_LAYER_SELECTOR = '#ytmd-video-background';

// Everything below this is felt as the beat; the rest of the mix is melody
const BASS_MAX_HZ = 150;
const ATTACK_MS = 40;
const RELEASE_MS = 180;
const COLOR = '255, 44, 70';
const SAMPLE_RATE = 60;
const HISTORY_SIZE = 600;
const TEMPO_INTERVAL_MS = 900;

type ValueElement = HTMLElement & {
  value?: string | number;
  max?: string | number;
};

let config: SoundReactiveConfig = {
  enabled: true,
  style: 'both',
  source: 'bpm',
  intensity: 1,
  lyricsPulse: true,
};
let analyser: AnalyserNode | undefined;
let bassAnalyser: AnalyserNode | undefined;
let lowpass: BiquadFilterNode | undefined;
let floatBuffer: Float32Array<ArrayBuffer> | undefined;
let sink: GainNode | undefined;
let sourceNode: MediaElementAudioSourceNode | undefined;
let waveform: Uint8Array<ArrayBuffer> | undefined;
let canvas: HTMLCanvasElement | undefined;
let drawing: CanvasRenderingContext2D | null = null;
let bar: ValueElement | undefined;
let pulse: HTMLDivElement | undefined;
let video: HTMLVideoElement | undefined;
let observer: ResizeObserver | undefined;
let valueObserver: MutationObserver | undefined;
let motionQuery: MediaQueryList | undefined;
let frame: number | undefined;
let started = false;
let bass = 0;
let lastFrameAt = 0;
let cssWidth = 0;
let cssHeight = 0;
let reducedMotion = false;
let listening = false;
let audioEvents = 0;
let bpm = 0;
let confident = false;
let beat = 0;
let bpmDebug = '';
let lastTarget = 0;
let lastTempoAt = 0;
let lastBeatAt = 0;
let historyPos = 0;
let historyCount = 0;
const history = new Float32Array(HISTORY_SIZE);
let lyricsRoot: HTMLElement | undefined;

const analyseTempo = () => {
  const count = Math.min(historyCount, HISTORY_SIZE);
  if (count < 180) {
    confident = false;
    return;
  }

  const samples = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    samples[index] =
      history[(historyPos - count + index + HISTORY_SIZE) % HISTORY_SIZE];
  }

  let mean = 0;
  for (const value of samples) mean += value;
  mean /= count;
  let energy = 0;
  for (let index = 0; index < count; index += 1) {
    samples[index] -= mean;
    energy += samples[index] * samples[index];
  }
  energy /= count;

  // 70..170 BPM covers most music; outside it the correlation tends to pick
  // the eighth notes (double tempo) or every second beat (half tempo)
  const minLag = Math.round((60 / 170) * SAMPLE_RATE);
  const maxLag = Math.round((60 / 70) * SAMPLE_RATE);
  const scores = new Float32Array(maxLag + 1);
  let bestScore = 0;
  for (let candidate = minLag; candidate <= maxLag; candidate += 1) {
    let sum = 0;
    for (let index = 0; index + candidate < count; index += 1) {
      sum += samples[index] * samples[index + candidate];
    }
    const score = sum / (count - candidate);
    scores[candidate] = score;
    if (score > bestScore) bestScore = score;
  }

  // Several periods fit most tracks (beat, off-beat, bar). Take the one
  // nearest a typical listening tempo instead of the loudest correlation
  let lag = 0;
  let chosenBpm = 0;
  let chosenDistance = Infinity;
  for (let candidate = minLag; candidate <= maxLag; candidate += 1) {
    if (scores[candidate] < bestScore * 0.8) continue;
    const candidateBpm = (60 / candidate) * SAMPLE_RATE;
    const distance = Math.abs(candidateBpm - 110);
    if (distance < chosenDistance) {
      chosenDistance = distance;
      lag = candidate;
      chosenBpm = candidateBpm;
    }
  }
  bestScore = scores[lag];

  const confidence = energy > 0 ? bestScore / energy : 0;
  bpmDebug = `lag ${lag} conf ${confidence.toFixed(2)}`;
  confident = lag > 0 && confidence > 0.3;
  if (confident) {
    bpm = Math.round(chosenBpm);
    lastBeatAt = performance.now();
  }
};

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

const isAnimated = () => config.enabled && !reducedMotion;

// The pulse follows either the raw bass or the beat grid detected from it;
// the grid keeps a steady rhythm through quiet passages
const pulseLevel = () => {
  if (!config.enabled) return 0;
  if (config.source === 'bpm' && confident) return beat;
  return bass;
};

const syncCanvas = () => {
  if (!canvas || !bar) return;
  const rect = bar.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  cssWidth = Math.max(1, rect.width);
  cssHeight = Math.max(1, rect.height);
  canvas.style.left = `${rect.left}px`;
  canvas.style.top = `${rect.top}px`;
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  canvas.width = Math.round(cssWidth * ratio);
  canvas.height = Math.round(cssHeight * ratio);
  drawing?.setTransform(ratio, 0, 0, ratio, 0, 0);
};

const drawBar = (
  context: CanvasRenderingContext2D,
  played: number,
  centerY: number,
) => {
  const intensity = clamp(config.intensity, 0.5, 2);
  const level = pulseLevel();
  const pulseAmplitude = level * 9;
  const amplitude = (1.5 + pulseAmplitude) * intensity;
  context.save();
  context.beginPath();
  if (analyser && waveform && config.style !== 'pulse') {
    analyser.getByteTimeDomainData(waveform);
    const steps = Math.max(2, Math.round(played / 2));
    for (let step = 0; step <= steps; step += 1) {
      const ratio = step / steps;
      const sample = waveform[Math.floor(ratio * (waveform.length - 1))];
      const deviation = ((sample - 128) / 128) * amplitude;
      const x = ratio * played;
      if (step === 0) context.moveTo(x, centerY + deviation);
      else context.lineTo(x, centerY + deviation);
    }
  } else {
    context.moveTo(0, centerY);
    context.lineTo(played, centerY);
  }
  context.strokeStyle = `rgba(${COLOR}, 0.95)`;
  context.lineWidth = 1.5;
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.shadowColor = `rgba(${COLOR}, 0.9)`;
  const pulseGlow = level * 12;
  context.shadowBlur = reducedMotion ? 4 : 5 + pulseGlow;
  context.stroke();
  context.restore();

  if (!reducedMotion) {
    const pulseRadius = level * 2.4 * intensity;
    const radius = 2 + pulseRadius;
    const headGlow = level * 14;
    context.save();
    context.beginPath();
    context.arc(played, centerY, radius, 0, Math.PI * 2);
    context.fillStyle = `rgba(${COLOR}, 1)`;
    context.shadowColor = `rgba(${COLOR}, 1)`;
    context.shadowBlur = 8 + headGlow;
    context.fill();
    context.restore();
  }
};

const draw = () => {
  if (!drawing || !canvas || !bar) return;
  drawing.clearRect(0, 0, cssWidth, cssHeight);
  const value = Number(bar.value ?? 0);
  const max = Number(bar.max ?? 0) || 1;
  const played = clamp(value / max, 0, 1) * cssWidth;
  if (played <= 0) return;
  drawBar(drawing, played, cssHeight / 2);
};

const updatePulse = () => {
  if (!pulse) return;
  const shown =
    config.enabled && (config.style === 'pulse' || config.style === 'both');
  const level =
    shown && !reducedMotion
      ? clamp(pulseLevel() * 0.55 * config.intensity, 0, 0.65)
      : 0;
  pulse.style.opacity = level.toFixed(3);
};

// Beat tracking from bass onsets: the median gap between them gives the tempo,
// and the deviation decides whether that tempo can be trusted
const trackBeat = (now: number, elapsed: number, target: number) => {
  lastTarget = target;
  history[historyPos] = target;
  historyPos = (historyPos + 1) % HISTORY_SIZE;
  historyCount = Math.min(HISTORY_SIZE, historyCount + 1);

  // Autocorrelation over the last seconds: syncopation breaks interval
  // counting, but the beat still repeats at one period
  if (now - lastTempoAt > TEMPO_INTERVAL_MS) {
    lastTempoAt = now;
    analyseTempo();
  }

  const beatMs = bpm > 0 ? 60000 / bpm : 0;
  if (confident && beatMs > 0) {
    while (now - lastBeatAt >= beatMs) lastBeatAt += beatMs;
    const beatTarget = Math.exp(-((now - lastBeatAt) / 160));
    beat += (beatTarget - beat) * (1 - Math.exp(-elapsed / 25));
  } else {
    beat += (bass - beat) * (1 - Math.exp(-elapsed / 30));
  }
  if (!Number.isFinite(beat)) beat = 0;
};
// The active lyrics line takes the same beat through one CSS variable
const updateLyrics = (level: number) => {
  if (!config.lyricsPulse) {
    lyricsRoot?.style.removeProperty('--ytmd-sound-reactive-beat');
    return;
  }
  if (!lyricsRoot || !lyricsRoot.isConnected) {
    lyricsRoot =
      document.querySelector<HTMLElement>('#synced-lyrics-container') ??
      undefined;
  }
  lyricsRoot?.style.setProperty('--ytmd-sound-reactive-beat', level.toFixed(3));
};

const readBass = (elapsed: number) => {
  if (!bassAnalyser || !floatBuffer) {
    bass = 0;
    return 0;
  }
  // RMS of the low-passed signal: unlike the spectrum it keeps its dynamics
  // instead of pinning the bass bins at full scale on loud masters
  bassAnalyser.getFloatTimeDomainData(floatBuffer);
  let sum = 0;
  for (const value of floatBuffer) sum += value * value;
  const target = clamp(Math.sqrt(sum / floatBuffer.length) * 2.5, 0, 1);
  const scale = target > bass ? ATTACK_MS : RELEASE_MS;
  bass += (target - bass) * (1 - Math.exp(-elapsed / scale));
  return target;
};

const tick = (now: number) => {
  const elapsed = lastFrameAt === 0 ? 16 : Math.min(64, now - lastFrameAt);
  lastFrameAt = now;
  if (!analyser) attachAudio();
  if (!bar?.isConnected) ensureCanvas().catch(() => {});
  const target = readBass(elapsed);
  trackBeat(now, elapsed, target);
  updateLyrics(pulseLevel());
  draw();
  updatePulse();
  frame = requestAnimationFrame(tick);
};

const startLoop = () => {
  if (frame !== undefined || reducedMotion) return;
  lastFrameAt = 0;
  frame = requestAnimationFrame(tick);
};

const stopLoop = () => {
  if (frame === undefined) return;
  cancelAnimationFrame(frame);
  frame = undefined;
  bass = 0;
  beat = 0;
  confident = false;
  bpm = 0;
  historyCount = 0;
  historyPos = 0;
  lastBeatAt = 0;
  lastTempoAt = 0;
  updateLyrics(0);
  updatePulse();
};

const syncRunning = () => {
  if (!started) return;
  video = document.querySelector<HTMLVideoElement>('video') ?? video;
  if (!analyser) attachAudio();
  const playing = !!video && !video.paused && !document.hidden;
  if (playing) {
    startLoop();
  } else {
    stopLoop();
    draw();
  }
};

const ensureCanvas = async () => {
  if (canvas && bar?.isConnected) return;
  observer?.disconnect();
  observer = undefined;
  valueObserver?.disconnect();
  valueObserver = undefined;
  window.removeEventListener('resize', syncCanvas);
  canvas?.remove();
  canvas = undefined;
  drawing = null;
  bar = await waitForElement<ValueElement>(BAR_SELECTOR);
  if (!bar) return;
  canvas = document.createElement('canvas');
  canvas.id = CANVAS_ID;
  canvas.setAttribute('aria-hidden', 'true');
  document.body.append(canvas);
  drawing = canvas.getContext('2d');
  observer = new ResizeObserver(syncCanvas);
  observer.observe(bar);
  window.addEventListener('resize', syncCanvas);
  valueObserver = new MutationObserver(() => {
    if (!isAnimated()) draw();
  });
  valueObserver.observe(bar, { attributeFilter: ['value'] });
  syncCanvas();
};

const ensurePulse = () => {
  if (pulse || !config.enabled) return;
  const layer = document.querySelector(VIDEO_LAYER_SELECTOR);
  if (!layer) return;
  pulse = document.createElement('div');
  pulse.id = PULSE_ID;
  pulse.setAttribute('aria-hidden', 'true');
  layer.append(pulse);
};

const detachAudio = () => {
  sourceNode?.disconnect();
  sourceNode = undefined;
  analyser?.disconnect();
  analyser = undefined;
  bassAnalyser?.disconnect();
  bassAnalyser = undefined;
  lowpass?.disconnect();
  lowpass = undefined;
  sink?.disconnect();
  sink = undefined;
  // The context and the source belong to the app: disconnect only our graph
  floatBuffer = undefined;
  waveform = undefined;
  bass = 0;
};

const attachAudio = () => {
  const player = window.peardAudio;
  if (analyser || !player) return;
  const context = player.audioContext;
  sourceNode = player.audioSource;
  analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  waveform = new Uint8Array(analyser.fftSize);
  lowpass = context.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = BASS_MAX_HZ;
  lowpass.Q.value = 0.8;
  bassAnalyser = context.createAnalyser();
  bassAnalyser.fftSize = 2048;
  bassAnalyser.smoothingTimeConstant = 0;
  floatBuffer = new Float32Array(bassAnalyser.fftSize);
  // A near-silent sink keeps the analysers in the graph; a zero gain is pruned
  // by the audio engine, and the app already plays this source to destination
  sink = context.createGain();
  sink.gain.value = 0.0001;
  sourceNode.connect(analyser);
  analyser.connect(sink);
  sourceNode.connect(lowpass);
  lowpass.connect(bassAnalyser);
  bassAnalyser.connect(sink);
  sink.connect(context.destination);
  context.resume().catch(() => {});
};

const onAudioCanPlay = () => {
  audioEvents += 1;
  attachAudio();
  ensureCanvas().then(() => {
    ensurePulse();
    draw();
    syncRunning();
  });
};

// `start` can run after the app dispatches the first audio event, so the
// player-ready hook subscribes too; the first call wins
const listenForAudio = () => {
  if (listening) return;
  listening = true;
  document.addEventListener('peard:audio-can-play', onAudioCanPlay);
};

const onMotionChange = () => {
  reducedMotion = motionQuery?.matches ?? false;
  if (reducedMotion) {
    stopLoop();
    draw();
  } else {
    syncRunning();
  }
};

const removeElements = () => {
  observer?.disconnect();
  observer = undefined;
  valueObserver?.disconnect();
  valueObserver = undefined;
  window.removeEventListener('resize', syncCanvas);
  canvas?.remove();
  canvas = undefined;
  drawing = null;
  pulse?.remove();
  pulse = undefined;
  bar = undefined;
  lyricsRoot?.style.removeProperty('--ytmd-sound-reactive-beat');
  lyricsRoot = undefined;
};

export default {
  async start(context: RendererContext<SoundReactiveConfig>) {
    config = await context.getConfig();
    started = true;
    video = document.querySelector('video') ?? undefined;
    motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotion = motionQuery.matches;
    motionQuery.addEventListener('change', onMotionChange);
    listenForAudio();
    video?.addEventListener('play', syncRunning);
    video?.addEventListener('pause', syncRunning);
    video?.addEventListener('emptied', syncRunning);
    document.addEventListener('visibilitychange', syncRunning);
    await ensureCanvas();
    ensurePulse();
    draw();
    syncRunning();
  },

  stop() {
    started = false;
    stopLoop();
    listening = false;
    document.removeEventListener('peard:audio-can-play', onAudioCanPlay);
    document.removeEventListener('visibilitychange', syncRunning);
    motionQuery?.removeEventListener('change', onMotionChange);
    motionQuery = undefined;
    video?.removeEventListener('play', syncRunning);
    video?.removeEventListener('pause', syncRunning);
    video?.removeEventListener('emptied', syncRunning);
    video = undefined;
    detachAudio();
    removeElements();
  },

  onPlayerApiReady() {
    listenForAudio();
    syncRunning();
  },

  onConfigChange(newConfig: SoundReactiveConfig) {
    config = newConfig;
    if (!config.enabled) {
      stopLoop();
      updateLyrics(0);
      removeElements();
      return;
    }
    ensurePulse();
    syncCanvas();
    updateLyrics(config.lyricsPulse ? pulseLevel() : 0);
    draw();
    syncRunning();
  },
};

// The app dispatches `peard:audio-can-play` while it initialises, possibly
// before this plugin's start hook runs, so subscribe as soon as it is imported
listenForAudio();

if (window.electronIs?.dev?.()) {
  (window as unknown as Record<string, unknown>).__soundReactive = () => ({
    audioEvents,
    attached: Boolean(analyser),
    bass: Number(bass.toFixed(3)),
    beat: Number(beat.toFixed(3)),
    bpm,
    confident,
    source: config.source,
    contextState: analyser?.context.state,
    sampleRate: analyser?.context.sampleRate,
    binCount: analyser?.frequencyBinCount,
    peak: floatBuffer ? Math.max(...Array.from(floatBuffer)) : -1,
    wavePeak: waveform ? Math.max(...Array.from(waveform)) : -1,
    bpmDebug,
    level: Number(lastTarget.toFixed(3)),
    muted: video?.muted,
    volume: video?.volume,
    sameElement:
      window.peardAudio?.audioSource.mediaElement ===
      document.querySelector('video'),
    videos: [...document.querySelectorAll('video')].map((element) => ({
      class: element.className,
      currentTime: Number(element.currentTime.toFixed(1)),
      paused: element.paused,
      muted: element.muted,
      volume: element.volume,
    })),
  });
  (window as unknown as Record<string, unknown>).__soundReactiveNodes = () => ({
    analyser,
    sink,
  });
}
