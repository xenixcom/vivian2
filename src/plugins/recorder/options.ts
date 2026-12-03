import { type DeepReadonly, type DeepRequired, deepMerge } from './utils';

export interface RecorderPreset {
  sampleRate: number;
  channelCount: 1 | 2;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export const RECORDER_PRESETS: DeepReadonly<Record<'low' | 'medium' | 'high', RecorderPreset>> = {
  low: {
    sampleRate: 16_000,
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
  medium: {
    sampleRate: 44_100,
    channelCount: 2,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
  high: {
    sampleRate: 48_000,
    channelCount: 2,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
};

export interface RecorderOptions {
  input?: {
    /** Requested output format. Actual hardware capture may differ; Encoder converts to this target. */
    quality?: 'low' | 'medium' | 'high' | Partial<RecorderPreset>;
    volume?: number;
  };
  output?: {
    /** MP3/FLAC are reserved in the shared API; Android V1 rejects them on start(). */
    format?: 'wav' | 'mp3' | 'flac';
    /** 最小有效錄音時間（ms），0=不限制；不足則正常捨棄，不發 data/error */
    minDuration?: number;
    /** 最大有效錄音時間（ms），0=不限制；達到上限自動 Stop */
    maxDuration?: number;
    /** 單次連續 Pause 最大時間（ms），0=不限制；達到上限自動 Stop */
    maxSuspend?: number;
  };
  /** Reserved options: Android V1 does not play these tones yet. */
  notifications?: {
    enabled?: boolean;
    volume?: number;
    tones?: Partial<Record<'start' | 'pause' | 'resume' | 'stop' | 'error', string>>;
  };
  /** Android: Activity screen-on flag only; not a CPU wake lock or foreground-service control. */
  keepAwake?: boolean;
}

export type ResolvedRecorderOptions = Omit<DeepRequired<RecorderOptions>, 'input'> & {
  /** Android: requested processing effects that could not be enabled for the current capture. */
  unavailableEffects?: Array<'echoCancellation' | 'noiseSuppression' | 'autoGainControl'>;
  input: {
    quality: RecorderPreset;
    volume: number;
  };
};

type DefaultRecorderOptions = DeepReadonly<
  Omit<DeepRequired<RecorderOptions>, 'input'> & {
    input: {
      quality: 'low' | 'medium' | 'high';
      volume: number;
    };
  }
>;

export const DEFAULT_RECORDER_OPTIONS: DefaultRecorderOptions = {
  input: {
    quality: 'medium',
    volume: 1,
  },
  output: {
    format: 'wav',
    minDuration: 0,
    maxDuration: 3_600_000,
    maxSuspend: 0,
  },
  notifications: {
    // 通知設定，保留先不實作
    enabled: true,
    volume: 0.8,
    tones: {
      start: '/assets/tones/notifications/start.mp3',
      pause: '/assets/tones/notifications/pause.mp3',
      resume: '/assets/tones/notifications/resume.mp3',
      stop: '/assets/tones/notifications/stop.mp3',
      error: '/assets/tones/notifications/error.mp3',
    },
  },
  keepAwake: false,
};

export function resolveRecorderOptions(customOptions?: RecorderOptions): ResolvedRecorderOptions {
  const merged = deepMerge(DEFAULT_RECORDER_OPTIONS, customOptions);
  const rawQuality = customOptions?.input?.quality;

  return {
    ...merged,
    input: {
      ...merged.input,
      quality:
        typeof rawQuality === 'object'
          ? deepMerge(RECORDER_PRESETS.medium, rawQuality)
          : { ...RECORDER_PRESETS[rawQuality ?? DEFAULT_RECORDER_OPTIONS.input.quality] },
    },
  };
}
