import type { TestAPI, TestCase } from '../test-api.ts';
import { config } from '../core/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readEvents } from './a01.ts';

type Event = Awaited<ReturnType<typeof readEvents>>['events'][number];
const forbidden = new Set(['data', 'wav_saved', 'error', 'command_error', 'entry_error', 'evidence_error']);
function requireEvidence(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(`A-02: ${message}`);
}
export function newEvents(before: Event[], current: Event[]): Event[] {
  requireEvidence(current.length >= before.length && before.every((e, i) => JSON.stringify(e) === JSON.stringify(current[i])), 'event stream replaced or truncated');
  return current.slice(before.length);
}
export function verifyCancel(events: Event[]) {
  requireEvidence(!events.some(e => forbidden.has(e.event)), 'unexpected data or error event');
  const one = (name: string) => {
    const found = events.filter(e => e.event === name);
    requireEvidence(found.length === 1, `expected one ${name}`);
    return found[0];
  };
  const commands = events.filter(e => e.event === 'command').map(e => e.value);
  requireEvidence(JSON.stringify(commands) === '["start","cancel"]', 'unexpected command sequence');
  const start = one('start_resolved'), before = one('cancel_before'), resolved = one('cancel_resolved'), observed = one('cancel_observed');
  requireEvidence(events.indexOf(start) < events.indexOf(before) && events.indexOf(before) < events.indexOf(resolved) && events.indexOf(resolved) < events.indexOf(observed), 'invalid event order');
  requireEvidence(start.value?.state?.state === 'recording' && before.value?.state?.state === 'recording', 'recording state not verified');
  requireEvidence(Number.isFinite(before.value?.recordingMs) && before.value.recordingMs >= 3000, 'recording interval shorter than 3 seconds');
  const cache = before.value?.cache;
  requireEvidence(cache?.present === true && Array.isArray(cache.files) && cache.files.length === 1, 'active cache file not verified');
  const file = cache.files[0];
  requireEvidence(file?.type === 'file' && typeof file.name === 'string' && file.name.endsWith('.wav') && Number.isSafeInteger(file.size) && file.size > 44, 'active WAV has no verified PCM bytes');
  const empty = (value: any) => typeof value?.cache?.present === 'boolean' && Array.isArray(value.cache.files) && value.cache.files.length === 0;
  requireEvidence(resolved.value?.returnedVoid === true && resolved.value?.state?.state === 'idle' && empty(resolved.value), 'Cancel did not resolve void/idle with empty cache');
  requireEvidence(Number.isFinite(observed.value?.observedMs) && observed.value.observedMs >= 1000 && observed.value?.state?.state === 'idle' && empty(observed.value), 'post-Cancel observation incomplete');
}
async function awaitEvent(api: TestAPI, report: string, baseline: Event[], name: string): Promise<Event[]> {
  for (let i = 0; i < config.polling.appEvent.maxAttempts; i++) {
    const r = await readEvents(api, report);
    if (r.failure === 'invalid_output') api.fail('A-02: invalid event output');
    if (!r.failure && !r.exitCode) {
      const fresh = newEvents(baseline, r.events);
      if (fresh.some(e => forbidden.has(e.event))) api.fail('A-02: unexpected data or error event');
      if (fresh.some(e => e.event === name)) return r.events;
    }
    if (i + 1 < config.polling.appEvent.maxAttempts) await api.sleep(config.polling.appEvent.intervalMs);
  }
  return api.fail(`A-02: no ${name} event`);
}
export default { id: 'A-02', steps: [{ order: 20, async run(api) {
  if (process.env.VIVIAN_TEST_TARGET !== '1') api.fail('Use ./run test to select Vivian');
  const report = mkdtempSync(`reports/${api.platform}/a02-`);
  api.log(`[A-02] evidence: ${report}\n`);
  let baseline: Event[];
  if (api.caseIds.has('A-01')) {
    // A-01 precedes A-02 in the same suite; preserve its prior data events.
    const r = await readEvents(api, report);
    if (r.failure || r.exitCode || !r.events.some(e => e.event === 'stop_resolved')) api.fail('A-02: previous case evidence missing');
    baseline = r.events;
  } else {
    await api.run('app.start');
    if (api.platform === 'android') await api.wait_pid('running');
    baseline = await awaitEvent(api, report, [], 'ready');
  }
  await api.run('test.start');
  await awaitEvent(api, report, baseline, 'start_resolved');
  await api.sleep(3000);
  await api.run('test.cancel');
  await awaitEvent(api, report, baseline, 'cancel_observed');
  const final = await readEvents(api, report);
  if (final.failure || final.exitCode) api.fail('A-02: final event read failed');
  verifyCancel(newEvents(baseline, final.events));
  writeFileSync(`${report}/evidence.json`, JSON.stringify({ schema: 1, case: 'A-02', status: 'PASS', required: ['events.jsonl'] }));
  api.pass('A-02: Cancel returned void, idle, active WAV removed and no data in observation window');
}}]} satisfies TestCase;
