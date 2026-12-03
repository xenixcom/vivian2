import assert from 'node:assert/strict';
import type { Check } from './core.ts';
import { poll_power } from '../tests.ts';
import { Exit } from '../session.ts';

const result = (out: string, code = 0) => ({code, out: Buffer.from(out), err: Buffer.alloc(0)});
const state = (wakefulness: string, changing: boolean) => result(`  mWakefulness=${wakefulness}\n  mWakefulnessChanging=${changing}\n`);
const options = {maxAttempts: 3, intervalMs: 250};

export async function powerChecks(check: Check) {
  await check('Power polling: settled Awake/Asleep returns immediately', async () => {
    for (const expected of ['Awake', 'Asleep']) {
      let reads = 0;
      assert.equal(await poll_power(expected, async () => {reads++; return state(expected, false);}, async () => {assert.fail('Unexpected delay');}, options), true);
      assert.equal(reads, 1);
    }
  });
  await check('Power polling: target reached but changing waits until settled', async () => {
    for (const expected of ['Awake', 'Asleep']) {
      const sequence = [state(expected, true), state(expected, true), state(expected, false)];
      let reads = 0;
      const delays: number[] = [], observed: boolean[] = [];
      assert.equal(await poll_power(expected, async () => sequence[reads++], async ms => {delays.push(ms);}, options, ready => {observed.push(ready);}), true);
      assert.equal(reads, 3); assert.deepEqual(delays, [250, 250]); assert.deepEqual(observed, [false, false, true]);
    }
  });
  await check('Power polling: incomplete, ambiguous, mismatched or failed readback never passes', async () => {
    for (const r of [state('Awake', true), state('Asleep', false), result('mWakefulness=Awake'), result('mWakefulnessChanging=false'), result('mWakefulness=AwakeOther\nmWakefulnessChanging=false'), result('mWakefulness=Awake\nmWakefulnessChanging=false\nmWakefulnessChanging=true'), result('mWakefulness=Awake\nmWakefulnessChanging=false', 142), result('')]) {
      let reads = 0;
      const delays: number[] = [];
      assert.equal(await poll_power('Awake', async () => {reads++; return r;}, async ms => {delays.push(ms);}, options), false);
      assert.equal(reads, 3); assert.deepEqual(delays, [250, 250]);
    }
  });
  await check('Power polling: interruption propagates without delay', async () => {
    const interrupt = new Exit(130);
    await assert.rejects(poll_power('Awake', async () => {throw interrupt;}, async () => {assert.fail('Unexpected delay');}, options), e => e === interrupt);
  });
}
