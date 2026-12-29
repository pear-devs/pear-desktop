export type SoundReactiveStyle = 'wave' | 'pulse' | 'both';

/** What drives the pulse: the raw bass, or a beat grid detected from it. */
export type SoundReactiveSource = 'audio' | 'bpm';

export interface SoundReactiveConfig {
  enabled: boolean;
  style: SoundReactiveStyle;
  source: SoundReactiveSource;
  intensity: number;
  /** Pulses the current synced-lyrics line on the beat. */
  lyricsPulse: boolean;
}
