
import type { PermissionState, PluginListenerHandle } from '@capacitor/core';

import type { RecorderRawErrorResult } from './errors';
import type { RecorderOptions, ResolvedRecorderOptions } from './options';

export * from './options';
export * from './errors';

// ============================================================
// State
// ============================================================

export type RecorderState =
  | 'idle'
  | 'initializing'
  | 'recording'
  | 'paused'
  | 'stopping'
  | 'canceling';

export interface RecorderStateResult {
  state: RecorderState;
}

// ============================================================
// Events
// ============================================================

export interface RecorderDurationResult {
  /**
   * RMS level in dBFS: [Left, Right].
   * Mono input uses the same value for both channels.
   */
  rmsDb: [number, number];

  /**
   * Peak level in dBFS: [Left, Right].
   * Mono input uses the same value for both channels.
   */
  peakDb: [number, number];

  /**
   * Effective recorded duration in milliseconds.
   * Paused time is excluded.
   */
  duration: number;
}

export interface RecorderDataResult {
  /** URI of the completed recording file (Android: file URI in app-owned storage). */
  uri: string;

  /** File size in bytes. */
  size: number;

  /** Effective audio duration in milliseconds. */
  duration: number;

  /** MIME type of the encoded audio file. */
  mimeType: string;

  /** Output audio sample rate in Hz. */
  sampleRate: number;

  /** Output sample size in bits. */
  sampleSize: number;

  /** Output audio channel count. */
  channelCount: number;
}

// ============================================================
// Permissions
// ============================================================

export type RecorderPermissionType = 'microphone';

export interface RecorderPermissionStatus {
  microphone: PermissionState;
}

export interface RecorderPluginPermissions {
  permissions: RecorderPermissionType[];
}

// ============================================================
// Recorder Plugin
// ============================================================

export interface RecorderPlugin {

  /**
   * Start a new recording session.
   *
   * Resolves when recording has successfully started.
   * Rejects if the session cannot be started.
   * Native Android V1 supports manual mode only: auto:true rejects.
   * Native Android V1 currently supports WAV output only.
   */
  start(value?: {
    auto?: boolean;
    options?: RecorderOptions;
  }): Promise<void>;

  /**
   * Pause the active recording session.
   *
   * Recording duration does not advance while paused.
   */
  pause(): Promise<void>;

  /**
   * Resume a paused recording session.
   */
  resume(): Promise<void>;

  /**
   * Stop recording and finalize the output file.
   *
   * Resolves only after the recording has been finalized
   * and the resulting file is available.
   *
   * Emits one 'data' event if the recording meets minDuration.
   * Short recordings are discarded without a 'data' or 'error' event.
   */
  stop(): Promise<void>;

  /**
   * Cancel the current recording session.
   *
   * Discards the recording without emitting a 'data' event.
   */
  cancel(): Promise<void>;

  /**
   * Get the current recording session state.
   *
   * The state is independent of Activity/WebView visibility.
   * Android may reject with INVALID_STATE before the Recorder Service is bound.
   * Do not treat a disconnected Bridge as proof that the Service is idle.
   */
  getState(): Promise<RecorderStateResult>;

  /**
   * Get the resolved recording options.
   *
   * Returns merged configuration values, not necessarily
   * the physical audio device's actual capture parameters.
   * Android may reject with INVALID_STATE before the Recorder Service is bound.
   */
  getOptions(): Promise<ResolvedRecorderOptions>;

  /**
   * Check microphone permission.
   */
  checkPermissions(): Promise<RecorderPermissionStatus>;

  /**
   * Request microphone permission.
   */
  requestPermissions(
    permissions?: RecorderPluginPermissions
  ): Promise<RecorderPermissionStatus>;

  /**
   * Recording state changes.
   */
  addListener(
    eventName: 'state',
    listener: (event: RecorderStateResult) => void,
  ): Promise<PluginListenerHandle>;

  /**
   * Recording duration and audio level updates.
   *
   * This is a snapshot event, not a lossless event stream.
   * Applications must not depend on receiving every update.
   */
  addListener(
    eventName: 'duration',
    listener: (event: RecorderDurationResult) => void,
  ): Promise<PluginListenerHandle>;

  /**
   * Completed recording file.
   */
  addListener(
    eventName: 'data',
    listener: (event: RecorderDataResult) => void,
  ): Promise<PluginListenerHandle>;

  /**
   * Asynchronous recording errors.
   *
   * Method failures are reported through Promise rejection.
   */
  addListener(
    eventName: 'error',
    listener: (event: RecorderRawErrorResult) => void,
  ): Promise<PluginListenerHandle>;

  /**
   * Remove all registered listeners for this plugin.
   */
  removeAllListeners(): Promise<void>;
}
