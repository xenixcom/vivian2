// Injected only by `vite build --mode test`. No product or native API changes.
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Recorder } from '../../src/plugins/recorder';

const directory = Directory.Data;
const folder = 'vivian-test';
const path = (name: string) => `${folder}/${name}`;
let writes: Promise<void> = Promise.resolve();
let writeError: unknown;
function record(event: string, value?: unknown): Promise<void> {
  const line = JSON.stringify({ event, at: Date.now(), value }) + '\n';
  writes = writes.then(async () => {
    await Filesystem.appendFile({ directory, path: path('events.txt'), data: line, encoding: Encoding.UTF8 });
  }).catch(error => { writeError = error; console.error('Vivian test evidence write failed', error); });
  return writes;
}
function describe(error: unknown) {
  if (error && typeof error === 'object') {
    return { ...error, message: String((error as Error).message ?? error) };
  }
  return String(error);
}
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
// Read-only cache snapshots: a failed listing is not an empty directory.
async function recorderCache() {
  const roots = await Filesystem.readdir({ directory: Directory.Cache, path: '' });
  const present = roots.files.some(file => file.name === 'recorder');
  if (!present) return { present, files: [] };
  const entries = await Filesystem.readdir({ directory: Directory.Cache, path: 'recorder' });
  const files = await Promise.all(entries.files.map(async file => {
    const stat = await Filesystem.stat({ directory: Directory.Cache, path: `recorder/${file.name}` });
    return { name: file.name, size: stat.size, type: stat.type };
  }));
  return { present, files };
}
// A-03 reads the checkpoint only after the native Pause has completed.
async function savePausedWav(name: 'pause-first.wav' | 'pause-second.wav') {
  const cache = await recorderCache();
  if (!cache.present || cache.files.length !== 1) throw Error('Expected one Recorder cache file');
  const file = cache.files[0];
  if (file.type !== 'file' || !file.name.endsWith('.wav') || !Number.isSafeInteger(file.size) || file.size <= 44 || file.size > 8 * 1024 * 1024) throw Error('Invalid or oversized pause checkpoint');
  const read = await Filesystem.readFile({ directory: Directory.Cache, path: `recorder/${file.name}` });
  if (typeof read.data !== 'string') throw Error('Pause checkpoint was not base64');
  const after = await recorderCache();
  if (!after.present || after.files.length !== 1 || after.files[0].name !== file.name || after.files[0].size !== file.size || after.files[0].type !== 'file') throw Error('Pause checkpoint changed during read');
  await Filesystem.writeFile({ directory, path: path(name), data: read.data });
  const saved = await Filesystem.stat({ directory, path: path(name) });
  if (saved.size !== file.size) throw Error('Pause checkpoint copy size mismatch');
  return { name: file.name, size: file.size };
}
const launchMarker = 'VIVIAN_A01_HARNESS_DIAG';
console.info(`${launchMarker} module_entered`);
async function init() {
  console.info(`${launchMarker} filesystem_begin`);
  // Host clears this directory before launch. The entry never starts recording on its own.
  await Filesystem.writeFile({ directory, path: path('events.txt'), data: '', encoding: Encoding.UTF8, recursive: true });
  console.info(`${launchMarker} filesystem_created`);
  let dataWrites: Promise<void> = Promise.resolve();
  let evidenceError: unknown;
  await Recorder.addListener('state', value => { void record('state', value); });
  // Poll heartbeat replaces high-rate duration evidence during Stop diagnostics.
  await Recorder.addListener('error', value => { void record('error', value); });
  await Recorder.addListener('data', value => {
    void record('data', value);
    // Capture the actual URI before another start can clear the Recorder cache.
    dataWrites = dataWrites.then(async () => {
      const read = await Filesystem.readFile({ path: value.uri });
      if (typeof read.data !== 'string') throw Error('Native WAV was not base64');
      await Filesystem.writeFile({ directory, path: path('capture.wav'), data: read.data });
      await record('wav_saved', { uri: value.uri, size: value.size });
    }).catch(async error => { evidenceError = error; await record('evidence_error', describe(error)); });
  });
  // Android may briefly reject state queries before its service binds.
  let ready = false;
  let lastReadinessError: unknown;
  for (let i = 0; i < 40; i++) {
    try { if ((await Recorder.getState()).state === 'idle') { ready = true; break; } }
    catch (error) { lastReadinessError = describe(error); }
    await sleep(250);
  }
  if (!ready) throw Error(`Recorder did not become idle: ${JSON.stringify(lastReadinessError)}`);
  // Discard stale requests left by previous app instance on hot reinstall.
  for (const pending of (await Filesystem.readdir({ directory, path: folder })).files) {
    if (pending.name === 'start.request' || pending.name === 'stop.request' || pending.name === 'cancel.request' || pending.name === 'pause.request' || pending.name === 'resume.request') {
      await Filesystem.deleteFile({ directory, path: path(pending.name) });
    }
  }
  await record('ready');
  console.info(`${launchMarker} ready_write_returned`);
  let stopPhase = 'idle';
  let lastBeat = performance.now();
  setInterval(() => {
    const now = performance.now();
    if (stopPhase !== 'idle') console.info(`${launchMarker} stop_heartbeat phase=${stopPhase} gap_ms=${Math.round(now - lastBeat)}`);
    lastBeat = now;
  }, 3000);
  const stopMark = (phase: string) => { stopPhase = phase; console.info(`${launchMarker} ${phase}`); };
  let lastPollAt = 0;
  let lastStartAt: number | undefined;
  let pausedAt: number | undefined;
  for (;;) {
    if (writeError) throw writeError;
    const files = (await Filesystem.readdir({ directory, path: folder })).files.map(file => file.name);
    const now = Date.now();
    if (now - lastPollAt >= 3000) {
      lastPollAt = now;
      await record('poll', { stopPending: files.includes('stop.request') });
    }
    for (const command of ['start', 'stop', 'cancel', 'pause', 'resume'] as const) {
      const request = `${command}.request`;
      if (!files.includes(request)) continue;
      await Filesystem.deleteFile({ directory, path: path(request) });
      await record('command', command);
      try {
        if (command === 'start') {
          if ((await Recorder.checkPermissions()).microphone !== 'granted') throw Error('Microphone permission not granted');
          if ((await Recorder.getState()).state !== 'idle') throw Error('Recorder is not idle');
          await Recorder.start({ auto: false, options: { input: { quality: 'medium' } } });
          lastStartAt = performance.now();
          pausedAt = undefined;
          await record('start_resolved', { state: await Recorder.getState(), options: await Recorder.getOptions() });
        } else if (command === 'pause') {
          if ((await Recorder.getState()).state !== 'recording') throw Error('Pause requires recording');
          const result = await Recorder.pause();
          const state = await Recorder.getState();
          if (state.state !== 'paused') throw Error('Pause did not reach paused');
          const snapshot = await savePausedWav('pause-first.wav');
          pausedAt = performance.now();
          await record('pause_resolved', { returnedVoid: result === undefined, state, snapshot });
        } else if (command === 'resume') {
          if (pausedAt === undefined || (await Recorder.getState()).state !== 'paused') throw Error('Resume without observed Pause');
          const observedMs = performance.now() - pausedAt;
          const snapshot = await savePausedWav('pause-second.wav');
          if ((await Recorder.getState()).state !== 'paused') throw Error('Recorder left paused during snapshot');
          await record('resume_before', { state: { state: 'paused' }, observedMs, snapshot });
          const result = await Recorder.resume();
          pausedAt = undefined;
          await record('resume_resolved', { returnedVoid: result === undefined, state: await Recorder.getState(), options: await Recorder.getOptions() });
        } else if (command === 'cancel') {
          if (lastStartAt === undefined) throw Error('Cancel without observed Start');
          const state = await Recorder.getState();
          const cache = await recorderCache();
          await record('cancel_before', { state, cache, recordingMs: performance.now() - lastStartAt });
          const result = await Recorder.cancel();
          const resolvedAt = performance.now();
          await record('cancel_resolved', { returnedVoid: result === undefined, state: await Recorder.getState(), cache: await recorderCache() });
          // Bounded post-resolution observation; not a guarantee against all future events.
          await sleep(1000);
          const observedState = await Recorder.getState();
          const observedCache = await recorderCache();
          if (writeError) throw writeError;
          await record('cancel_observed', { observedMs: performance.now() - resolvedAt, state: observedState, cache: observedCache });
          lastStartAt = undefined;
          pausedAt = undefined;
        } else {
          // Distinguish request ingestion from native Stop completion.
          stopMark('stop_evidence_begin');
          await record('stop_invoked');
          stopMark('stop_call_begin');
          const result = await Recorder.stop();
          stopMark('stop_call_returned');
          await record('stop_returned', { returnedVoid: result === undefined });
          stopMark('stop_state_begin');
          const stoppedState = await Recorder.getState();
          stopMark('stop_state_returned');
          await record('stop_resolved', { returnedVoid: result === undefined, state: stoppedState });
          stopMark('stop_data_wait');
          await dataWrites;
          stopMark('idle');
          if (evidenceError) throw evidenceError;
          pausedAt = undefined;
        }
      } catch (error) { await record('command_error', { command, error: describe(error) }); }
    }
    await sleep(100);
  }
}
void init().catch(async error => { console.info(`${launchMarker} init_failed`); await record('entry_error', describe(error)); console.error('Vivian test entry failed', error); });
