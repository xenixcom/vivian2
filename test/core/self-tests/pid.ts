import assert from 'node:assert/strict';
import type { Check } from './core.ts';
import { classify_pid, poll_pid } from '../tests.ts';
import { Exit } from '../session.ts';
import forceStop from '../../demos/force-stop.ts';
import type { TestAPI } from '../../test-api.ts';

const result = (code: number, out = '', err = '') => ({code, out: Buffer.from(out), err: Buffer.from(err)});
const running = result(0, '3074\n');
const stopped = result(1);
const options = {maxAttempts: 3, intervalMs: 250};

export async function pidChecks(check: Check) {
  await check('PID classifier: running, absent and malformed readback', () => {
    assert.equal(classify_pid(running), 'running');
    assert.equal(classify_pid(stopped), 'stopped');
    for (const r of [result(0), result(0, '0'), result(0, '-1'), result(0, '12 34'), result(0, '9007199254740992'), result(1, ' '), result(1, '123'), result(0, '123', 'unexpected stderr')]) {
      assert.throws(() => classify_pid(r), /PID query failed/);
    }
  });
  await check('PID polling: immediate running/stopped and no unnecessary delay', async () => {
    for (const [expected, r] of [['running', running], ['stopped', stopped]] as const) {
      let reads = 0;
      assert.equal(await poll_pid(expected, async () => {reads++; return r;}, async () => {assert.fail('Unexpected delay');}, options), true);
      assert.equal(reads, 1);
    }
  });
  await check('PID polling: delayed running/stopped and final attempt succeeds', async () => {
    for (const [expected, sequence] of [['running', [stopped, stopped, running]], ['stopped', [running, running, stopped]]] as const) {
      let reads = 0;
      const delays: number[] = [], observed: number[] = [];
      assert.equal(await poll_pid(expected, async () => sequence[reads++], async ms => {delays.push(ms);}, options, (_, attempt) => {observed.push(attempt);}), true);
      assert.equal(reads, 3); assert.deepEqual(delays, [250, 250]); assert.deepEqual(observed, [1, 2, 3]);
    }
  });
  await check('PID polling: persistent mismatch exhausts the bound without extra delay', async () => {
    for (const [expected, r] of [['running', stopped], ['stopped', running]] as const) {
      let reads = 0;
      const delays: number[] = [];
      assert.equal(await poll_pid(expected, async () => {reads++; return r;}, async ms => {delays.push(ms);}, options), false);
      assert.equal(reads, 3); assert.deepEqual(delays, [250, 250]);
    }
  });
  await check('PID polling: transport, timeout and spawn errors never mean stopped', async () => {
    for (const r of [result(1, '', 'adb: device offline'), result(1, '', 'adb: device not found'), result(142), result(126), result(127), result(143), result(2), result(0)]) {
      let reads = 0;
      await assert.rejects(poll_pid('stopped', async () => {reads++; return r;}, async () => {assert.fail('Unexpected delay');}, options), /PID query failed/);
      assert.equal(reads, 1);
    }
  });
  await check('PID polling: preserves interruption and probe rejection', async () => {
    const interrupt = new Exit(130);
    await assert.rejects(poll_pid('running', async () => {throw interrupt;}, async () => {assert.fail('Unexpected delay');}, options), e => e === interrupt);
  });
  await check('Force-stop demo: Android readback and iOS flow retain operation order', async () => {
    for (const platform of ['android', 'ios']) {
      for (const step of forceStop.steps.slice(0, 2)) {
        const trace: string[] = [];
        const api = {platform,
          run: async (action: string) => {trace.push(action);},
          wait_pid: async (state: string) => {trace.push(`pid:${state}`);},
          sleep: async (ms: number) => {trace.push(`sleep:${ms}`);},
          count: async (name: string) => {trace.push(`count:${name}`); return 7;},
          wait_event: async (name: string, old: number) => {trace.push(`event:${name}:${old}`);},
          pass: () => {trace.push('pass');}
        } as unknown as TestAPI;
        await step.run(api);
        assert.deepEqual(trace, ['app.start', platform === 'android' ? 'pid:running' : 'sleep:1000', 'fault.stop', ...(platform === 'android' ? ['pid:stopped'] : []), 'count:capture_started', 'app.start', 'event:capture_started:7', 'pass']);
      }
    }
  });
  await check('Force-stop demo: failed readback aborts before further mutations', async () => {
    for (const failedState of ['running', 'stopped']) {
      const trace: string[] = [];
      const failure = new Exit(1);
      const api = {platform:'android',
        run: async (action: string) => {trace.push(action);},
        wait_pid: async (state: string) => {trace.push(`pid:${state}`); if (state === failedState) throw failure;},
        count: async () => {assert.fail('Unexpected capture read');},
        pass: () => {assert.fail('Unexpected PASS');}
      } as unknown as TestAPI;
      await assert.rejects(forceStop.steps[0].run(api), e => e === failure);
      assert.deepEqual(trace, failedState === 'running' ? ['app.start', 'pid:running'] : ['app.start', 'pid:running', 'fault.stop', 'pid:stopped']);
    }
  });
}
