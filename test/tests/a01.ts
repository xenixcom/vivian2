import type { TestAPI, TestCase } from '../test-api.ts';
import { config } from '../core/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';

type Event = { event: string; at: number; value?: any };
async function readEvents(api: TestAPI, report: string): Promise<Event[]> {
  const r = await api.read_action('fixture.events', true);
  if (r.code) return [];
  const source = r.out.toString();
  writeFileSync(`${report}/events.jsonl`, source);
  // A concurrent append can expose an incomplete last line; never accept it as evidence.
  return source.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
}
async function wait(api: TestAPI, report: string, name: string): Promise<Event[]> {
  for (let i = 0; i < config.polling.appEvent.maxAttempts; i++) {
    const events = await readEvents(api, report);
    const error = events.find(x => ['error', 'command_error', 'entry_error', 'evidence_error'].includes(x.event));
    if (error) api.fail(`A-01: ${JSON.stringify(error)}`);
    if (events.some(x => x.event === name)) return events;
    await api.sleep(config.polling.appEvent.intervalMs);
  }
  api.fail(`A-01: no ${name} event`);
  throw Error('unreachable');
}
export default { id: 'A-01', steps: [{ order: 10, async run(api) {
  if (process.env.VIVIAN_TEST_TARGET !== '1') api.fail('Use ./run test to select Vivian');
  const report = mkdtempSync(`reports/${api.platform}/a01-`);
  api.log(`[A-01] evidence: ${report}\n`);
  await api.run('app.start');
  if (api.platform === 'android') await api.wait_pid('running');
  await wait(api, report, 'ready');
  await api.run('test.start');
  const started = (await wait(api, report, 'start_resolved')).find(x => x.event === 'start_resolved')!.value;
  if (started.state.state !== 'recording') api.fail('A-01: start did not reach recording');
  const quality = started.options.input.quality;
  if (quality.sampleRate !== 44100 || quality.channelCount !== 2) api.fail('A-01: medium options mismatch');
  // MiniTools tone is 3 seconds; real host playback is the recording stimulus.
  await api.run('audio.play');
  await api.run('audio.stop');
  await wait(api, report, 'stop_resolved');
  await wait(api, report, 'wav_saved');
  const events = await readEvents(api, report);
  const data = events.filter(x => x.event === 'data');
  const stop = events.filter(x => x.event === 'stop_resolved');
  if (events.some(x => ['error', 'command_error', 'entry_error', 'evidence_error'].includes(x.event))) api.fail('A-01: error evidence present');
  if (data.length !== 1 || stop.length !== 1 || stop[0].value.returnedVoid !== true || stop[0].value.state.state !== 'idle') api.fail('A-01: data count, stop return or idle mismatch');
  const wav = api.requireOK(await api.read_action('fixture.wav')).out;
  writeFileSync(`${report}/capture.wav`, wav);
  if (wav.length <= 44 || wav.toString('ascii',0,4) !== 'RIFF' || wav.toString('ascii',8,16) !== 'WAVEfmt ' || wav.toString('ascii',36,40) !== 'data' || wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(34) !== 16 || wav.readUInt32LE(24) !== quality.sampleRate || wav.readUInt16LE(22) !== quality.channelCount || wav.readUInt32LE(4) !== wav.length-8 || wav.readUInt32LE(40) !== wav.length-44 || wav.readUInt16LE(32) !== quality.channelCount*2 || wav.readUInt32LE(28) !== quality.sampleRate*quality.channelCount*2 || (wav.length-44)%(quality.channelCount*2) !== 0) api.fail('A-01: invalid or unexpected PCM16 WAV');
  const result = data[0].value;
  const frames = (wav.length-44)/(quality.channelCount*2);
  if (result.duration !== Math.floor(frames*1000/quality.sampleRate)) api.fail('A-01: data duration does not match PCM frames');
  if (result.size !== wav.length || result.sampleRate !== quality.sampleRate || result.channelCount !== quality.channelCount || result.sampleSize !== 16) api.fail('A-01: data event metadata does not match WAV');
  api.pass('A-01: Recorder API, data event, idle and PCM16 WAV verified');
}}]} satisfies TestCase;
