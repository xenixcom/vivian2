// Offline regression tests for Vivian A-01 event-read diagnostics (no emulator).
// Run from repository root: node --experimental-strip-types --test scripts/test_a01_event_reads.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEvents, wait } from '../test/tests/a01.ts';

function fixture(responses) {
  const report = mkdtempSync(join(tmpdir(), 'vivian-a01-event-read-'));
  const messages = [];
  let index = 0;
  const api = {
    async read_action(name) {
      assert.equal(name, 'fixture.events');
      return responses[Math.min(index++, responses.length - 1)];
    },
    async sleep() {},
    log(message) { messages.push(message); },
    fail(message) { throw Error(message); },
  };
  return { report, api, messages, close() { rmSync(report, { recursive: true, force: true }); } };
}
const missing = { code: 1, out: Buffer.alloc(0) };
const adbTimeout = { code: 142, out: Buffer.alloc(0) };
const empty = { code: 0, out: Buffer.from('') };
const ready = { code: 0, out: Buffer.from('{"event":"ready","at":1}\n') };

test('transient ADB read failure is observed but does not fail a later valid event', async () => {
  const f = fixture([missing, adbTimeout, ready]);
  try {
    const result = await wait(f.api, f.report, 'ready');
    assert.equal(result[0].event, 'ready');
    assert.equal(f.messages.length, 2);
    assert.match(f.messages[0], /exit=1 attempt=1/);
    assert.match(f.messages[1], /exit=142 attempt=2/);
    assert.match(readFileSync(join(f.report, 'events.jsonl'), 'utf8'), /"event":"ready"/);
  } finally { f.close(); }
});

test('repeated ADB errors are not silently reported as no App event', async () => {
  const f = fixture([adbTimeout]);
  try {
    await assert.rejects(wait(f.api, f.report, 'ready'), /no ready event \(fixture read failures=80, lastExit=142\)/);
    assert.equal(f.messages.length, 80);
  } finally { f.close(); }
});

test('successful empty reads still report missing App event without transport-error attribution', async () => {
  const f = fixture([empty]);
  try {
    await assert.rejects(wait(f.api, f.report, 'ready'), /^Error: A-01: no ready event$/);
    assert.equal(f.messages.length, 0);
  } finally { f.close(); }
});

test('final evidence read reports command failure instead of accepting empty evidence', async () => {
  const f = fixture([adbTimeout]);
  try {
    const result = await readEvents(f.api, f.report);
    assert.equal(result.exitCode, 142);
    assert.deepEqual(result.events, []);
  } finally { f.close(); }
});

test('incomplete JSONL line never becomes accepted evidence', async () => {
  const f = fixture([{ code: 0, out: Buffer.from('{"event":"ready","at":1}') }]);
  try {
    const result = await readEvents(f.api, f.report);
    assert.deepEqual(result.events, []);
  } finally { f.close(); }
});

test('Recorder error event still fails immediately, unchanged by read diagnostics', async () => {
  const f = fixture([{ code: 0, out: Buffer.from('{"event":"command_error","at":1,"value":{"command":"start"}}\n') }]);
  try {
    await assert.rejects(wait(f.api, f.report, 'start_resolved'), /A-01:.*command_error/);
  } finally { f.close(); }
});

const remoteMissing = { code: 0, out: Buffer.from('cat: files/vivian-test/events.txt: No such file or directory\n') };
test('real adb missing-file stdout is retried and never saved as events', async () => {
  const f = fixture([remoteMissing, ready]);
  try {
    const first = await readEvents(f.api, f.report);
    assert.equal(first.exitCode, 0);
    assert.equal(first.failure, 'missing_file');
    assert.equal(existsSync(join(f.report, 'events.jsonl')), false);
    const result = await wait(f.api, f.report, 'ready');
    assert.equal(result[0].event, 'ready');
    assert.equal(readFileSync(join(f.report, 'events.jsonl'), 'utf8'), ready.out.toString());
  } finally { f.close(); }
});
test('missing-file polling remains bounded and reports the real exit status', async () => {
  const f = fixture([remoteMissing]);
  try {
    await assert.rejects(wait(f.api, f.report, 'ready'), /missing file reads=80, fixture read failures=0, lastExit=0/);
    assert.equal(f.messages.length, 80);
    assert.equal(existsSync(join(f.report, 'events.jsonl')), false);
  } finally { f.close(); }
});
test('missing-file stdout followed by ready uses existing polling', async () => {
  const f = fixture([remoteMissing, ready]);
  try {
    assert.equal((await wait(f.api, f.report, 'ready'))[0].event, 'ready');
    assert.match(f.messages[0], /missing file exit=0 attempt=1/);
  } finally { f.close(); }
});
test('invalid complete JSONL and invalid event shape fail closed without overwriting valid evidence', async () => {
  for (const invalid of ['cat: permission denied\n', 'null\n', '{}\n', '{"event":"ready","at":"bad"}\n']) {
    const f = fixture([ready, { code: 0, out: Buffer.from(invalid) }]);
    try {
      await readEvents(f.api, f.report);
      await assert.rejects(wait(f.api, f.report, 'ready'), /invalid JSONL output/);
      assert.equal(readFileSync(join(f.report, 'events.jsonl'), 'utf8'), ready.out.toString());
    } finally { f.close(); }
  }
});
test('valid complete events are saved without an incomplete trailing record', async () => {
  const f = fixture([{ code: 0, out: Buffer.from(ready.out.toString() + '{"event":"partial"') }]);
  try {
    assert.equal((await readEvents(f.api, f.report)).events.length, 1);
    assert.equal(readFileSync(join(f.report, 'events.jsonl'), 'utf8'), ready.out.toString());
  } finally { f.close(); }
});
