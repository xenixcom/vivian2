import type { TestAPI, TestCase } from '../test-api.ts';
import { config } from '../core/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';

type Event = { event: string; at: number; value?: any };
type EventRead = { events: Event[]; exitCode: number; failure?: 'missing_file' | 'invalid_output' };
export async function readEvents(api: TestAPI, report: string): Promise<EventRead> {
  const r = await api.read_action('fixture.events', true);
  if (r.code) return { events: [], exitCode: r.code };
  const source = r.out.toString();
  // adb exec-out can return exit=0 while the remote cat reports a missing file.
  if (/^cat: files\/vivian-test\/events\.txt: No such file or directory\r?\n?$/.test(source)) {
    return { events: [], exitCode: 0, failure: 'missing_file' };
  }
  // A concurrent append can expose an incomplete last line; never accept it as evidence.
  const complete = source.split('\n').slice(0, -1).filter(Boolean);
  const events: Event[] = [];
  for (const line of complete) {
    let event: Event;
    try { event = JSON.parse(line); }
    catch { return { events: [], exitCode: 0, failure: 'invalid_output' }; }
    if (!event || typeof event.event !== 'string' || !event.event || typeof event.at !== 'number' || !Number.isFinite(event.at)) {
      return { events: [], exitCode: 0, failure: 'invalid_output' };
    }
    events.push(event);
  }
  writeFileSync(`${report}/events.jsonl`, complete.length ? complete.join('\n') + '\n' : '');
  return { events, exitCode: 0 };
}
export async function wait(api: TestAPI, report: string, name: string): Promise<Event[]> {
  let readFailures = 0, lastReadExit = 0, missingFiles = 0;
  for (let i = 0; i < config.polling.appEvent.maxAttempts; i++) {
    const result = await readEvents(api, report);
    if (result.failure === 'invalid_output') api.fail('A-01: fixture.events invalid JSONL output');
    if (result.failure === 'missing_file') {
      missingFiles++;
      api.log(`[A-01] fixture.events missing file exit=0 attempt=${i + 1}\n`);
    } else if (result.exitCode) {
      readFailures++;
      lastReadExit = result.exitCode;
      api.log(`[A-01] fixture.events read failed exit=${lastReadExit} attempt=${i + 1}\n`);
    } else {
      const events = result.events;
      const error = events.find(x => ['error', 'command_error', 'entry_error', 'evidence_error'].includes(x.event));
      if (error) api.fail(`A-01: ${JSON.stringify(error)}`);
      if (events.some(x => x.event === name)) return events;
    }
    if (i + 1 < config.polling.appEvent.maxAttempts) await api.sleep(config.polling.appEvent.intervalMs);
  }
  if (missingFiles) api.fail(`A-01: no ${name} event (missing file reads=${missingFiles}, fixture read failures=${readFailures}, lastExit=${lastReadExit})`);
  if (readFailures) api.fail(`A-01: no ${name} event (fixture read failures=${readFailures}, lastExit=${lastReadExit})`);
  api.fail(`A-01: no ${name} event`);
  throw Error('unreachable');
}
export default { id: 'A-01', steps: [{ order: 10, async run(api) {
  if (process.env.VIVIAN_TEST_TARGET !== '1') api.fail('Use ./run test to select Vivian');
  const report = mkdtempSync(`reports/${api.platform}/a01-`);
  api.log(`[A-01] evidence: ${report}\n`);
  let capture:Buffer|undefined;
  let originalApiStatus:'PASS'|'FAIL'='FAIL';
  try {
  await api.run('app.start');
  api.log('[A-01] checkpoint=app_start_returned\n');
  if (api.platform === 'android') await api.wait_pid('running');
  api.log('[A-01] checkpoint=app_pid_verified\n');
  await wait(api, report, 'ready');
  api.log('[A-01] checkpoint=ready_received\n');
  await api.run('test.start');
  api.log('[A-01] checkpoint=start_request_returned\n');
  const started = (await wait(api, report, 'start_resolved')).find(x => x.event === 'start_resolved')!.value;
  if (started.state.state !== 'recording') api.fail('A-01: start did not reach recording');
  const quality = started.options.input.quality;
  if (quality.sampleRate !== 44100 || quality.channelCount !== 2) api.fail('A-01: medium options mismatch');
  api.log('[A-01] checkpoint=recording_verified\n');
  // MiniTools tone is 3 seconds; real host playback is the recording stimulus.
  await api.run('audio.play');
  api.log('[A-01] checkpoint=audio_play_returned\n');
  await api.run('audio.stop');
  api.log('[A-01] checkpoint=stop_request_returned\n');
  await wait(api, report, 'stop_resolved');
  api.log('[A-01] checkpoint=stop_resolved_received\n');
  await wait(api, report, 'wav_saved');
  api.log('[A-01] checkpoint=wav_saved_received\n');
  const finalRead = await readEvents(api, report);
  if (finalRead.failure) api.fail(`A-01: fixture.events final read failed reason=${finalRead.failure} exit=${finalRead.exitCode}`);
  if (finalRead.exitCode) api.fail(`A-01: fixture.events final read failed exit=${finalRead.exitCode}`);
  const events = finalRead.events;
  api.log('[A-01] checkpoint=final_events_read\n');
  const data = events.filter(x => x.event === 'data');
  const stop = events.filter(x => x.event === 'stop_resolved');
  if (events.some(x => ['error', 'command_error', 'entry_error', 'evidence_error'].includes(x.event))) api.fail('A-01: error evidence present');
  if (data.length !== 1 || stop.length !== 1 || stop[0].value.returnedVoid !== true || stop[0].value.state.state !== 'idle') api.fail('A-01: data count, stop return or idle mismatch');
  const wav = api.requireOK(await api.read_action('fixture.wav')).out;
  writeFileSync(`${report}/capture.wav`, wav);
  capture=wav;
  api.log('[A-01] checkpoint=wav_read_returned\n');
  if (wav.length <= 44 || wav.toString('ascii',0,4) !== 'RIFF' || wav.toString('ascii',8,16) !== 'WAVEfmt ' || wav.toString('ascii',36,40) !== 'data' || wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(34) !== 16 || wav.readUInt32LE(24) !== quality.sampleRate || wav.readUInt16LE(22) !== quality.channelCount || wav.readUInt32LE(4) !== wav.length-8 || wav.readUInt32LE(40) !== wav.length-44 || wav.readUInt16LE(32) !== quality.channelCount*2 || wav.readUInt32LE(28) !== quality.sampleRate*quality.channelCount*2 || (wav.length-44)%(quality.channelCount*2) !== 0) api.fail('A-01: invalid or unexpected PCM16 WAV');
  const result = data[0].value;
  const frames = (wav.length-44)/(quality.channelCount*2);
  if (result.duration !== Math.floor(frames*1000/quality.sampleRate)) api.fail('A-01: data duration does not match PCM frames');
  if (result.size !== wav.length || result.sampleRate !== quality.sampleRate || result.channelCount !== quality.channelCount || result.sampleSize !== 16) api.fail('A-01: data event metadata does not match WAV');
  api.pass('A-01: Recorder API, data event, idle and PCM16 WAV verified');
  api.log('[A-01] checkpoint=assertions_passed\n');
  originalApiStatus='PASS';
  } finally {
    // Diagnostic capture is separate from the API gate and later acoustic comparison.
    if(capture)await api.observeA01Capture(report,capture,originalApiStatus);
    else api.say('[A01_SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE');
  }
}}]} satisfies TestCase;
