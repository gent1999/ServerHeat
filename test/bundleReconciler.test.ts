// Automatic bundle reconciliation (ServerHeat): timer rules only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileIntervalMinutes, startBundleReconciler, webhookHeld } from '../src/lib/bundleReconciler';

test('interval parsing and HOLD detection', () => {
  for (const v of [undefined, '', '0', 'x', '1.5', '5000']) assert.equal(reconcileIntervalMinutes(v), 0);
  assert.equal(reconcileIntervalMinutes('15'), 15);
  assert.equal(webhookHeld(undefined), false);
  assert.equal(webhookHeld('live'), false);
  assert.equal(webhookHeld('hold'), true);
  assert.equal(webhookHeld('typo'), true); // fails closed
});

test('held -> no pass; busy -> no overlap; error -> logged', async () => {
  let held = true; let calls = 0; const logs: string[] = [];
  let release!: () => void;
  const r = startBundleReconciler({ minutes: 5, setTimer: () => ({}), isHeld: () => held, log: (s) => logs.push(s),
    run: () => { calls++; if (calls === 1) return new Promise((res) => { release = () => res([{ outcome: 'completed', session: 'cs_9' }]); }); throw new Error('boom'); } });
  assert.equal(await r.tick(), 'held');
  held = false;
  const first = r.tick();
  assert.equal(await r.tick(), 'busy');
  release(); assert.equal(await first, 'changed');
  assert.ok(logs.some((l) => l.includes('cs_9')));
  assert.equal(await r.tick(), 'error');
});
