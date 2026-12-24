import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demo, edit } from './helpers.ts';
import { prepare, emit } from '../src/compiler.ts';
import { candidates, resolveProfile } from '../src/profiles.ts';
import { contract, validate, difference } from '../src/lab/contract.ts';
import { choose } from '../src/lab/run.ts';

test('profiles share TW IR without rewriting it or leaking validation probes', async () => {
  const source = await prepare(await demo());
  const before = JSON.stringify(source.ir);
  const outputs = new Set();
  for (const { profile } of candidates()) {
    const project = await emit(source, { profile,readability:false });
    const text = project.files.get('actors/actor_arrow/actor_arrow.gd');
    assert.doesNotMatch(text, /clock.capture/);
    assert.equal(text.includes('arg_distance: float'), profile.numericParameters);
    assert.equal(text.includes('range(20)'), profile.literalRepeat);
    outputs.add(text);
  }
  assert.equal(outputs.size, 4);
  assert.equal(JSON.stringify(source.ir), before);
  assert.throws(() => resolveProfile({ profile: { unknown: true } }), /Invalid optimization/);
});

test('the recorder rejects clock effects before running the original project', async () => {
  const b = await edit((blocks) => {
    blocks.up.opcode = 'control_wait';
    blocks.up.inputs = { DURATION: [1, [4, '1']] };
  });
  const source = await prepare(b);
  assert.throws(() => contract(source.ir, b), /control.wait/);
});

test('recordings bind the source and require balanced calls and a final step', async () => {
  const b = await demo();
  const { ir } = await prepare(b);
  const meta = contract(ir, b);
  const events = ['enter', 'exit', 'done', 'step'].map((kind, i) => [
    0,
    kind,
    i < 2 ? 'Wadvance %s' : i === 2 ? 'start' : '',
    i < 2 ? [12] : [],
    [{}, {}],
  ]);
  assert.equal(validate({ meta, events }, meta), 1);
  assert.throws(() => validate({ meta, events }, { ...meta, source: 'other' }), /metadata/);
  assert.throws(() => validate({ meta, events: events.slice(1) }, meta), /Unbalanced/);
  assert.throws(() => validate({ meta, events: events.slice(0, 2) }, meta), /Incomplete/);
});

test('the first divergence survives even if the final state agrees', () => {
  const a = [
    [0, 'enter'],
    [0, 'exit'],
    [0, 'step'],
  ];
  const b = [
    [0, 'enter'],
    [0, 'step'],
    [0, 'step'],
  ];
  assert.deepEqual(difference(a, b), { index: 1, expected: a[1], actual: b[1] });
  assert.equal(difference(a, a), null);
  assert.equal(difference(a, a.slice(0, 2)).actual, null);
  assert.equal(difference([], a).index, 0);
});

test('no selection without a matching baseline, mismatches never win, stable ties', () => {
  const base = { name: 'baseline', status: 'match', scriptBytes: 70 };
  const other = { name: 'fast', status: 'match', scriptBytes: 60 };
  assert.equal(choose([other]), null);
  assert.equal(choose([{ ...base, status: 'mismatch' }, other]), null);
  assert.equal(choose([base, other, { name: 'bug', status: 'mismatch', scriptBytes: 10 }]), other);
  assert.equal(choose([base, { ...other, scriptBytes: 70 }]), base);
});
