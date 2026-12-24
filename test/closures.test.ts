import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { edit } from './helpers.ts';
import { prepare, emit, writeProject } from '../src/compiler.ts';
import { record } from '../src/lab/record.ts';
import { contract, validate, difference } from '../src/lab/contract.ts';
import { replay, replayClosures } from '../src/lab/godot.ts';
import { effects, extractCases, replayInputs, expectedCases } from '../src/lab/closures.ts';

// Inner procedure writes both a stage scalar and a sprite-local list; the outer
// procedure moves its sprite. A non-closure variable intentionally diverges
// from its project default before either procedure is called.
async function nested() {
  return edit((b, p) => {
    p.targets[1].lists = { history: ['history', []] };
    p.targets[1].variables = { unrelated: ['unrelated', 7] };
    b.init.next = 'noise';
    b.noise = {
      ...b.init,
      parent: 'init',
      next: 'loop',
      fields: { VARIABLE: ['unrelated', 'unrelated'] },
      inputs: { VALUE: [1, [4, '99']] },
    };
    b.loop.parent = 'noise';
    b.loop.inputs.TIMES = [1, [4, '3']];
    const mutation = {
      ...b.proto.mutation,
      proccode: 'append',
      argumentids: '[]',
      argumentnames: '[]',
      argumentdefaults: '[]',
    };
    b.move.next = 'inner';
    b.inner = { ...b.call, parent: 'move', inputs: {}, mutation };
    b.innerDef = { ...b.definition, next: 'inc', inputs: { custom_block: [1, 'innerProto'] } };
    b.innerProto = { ...b.proto, parent: 'innerDef', inputs: {}, mutation };
    b.inc.parent = 'innerDef';
    b.inc.next = 'add';
    b.add = {
      ...b.inc,
      parent: 'inc',
      next: null,
      opcode: 'data_addtolist',
      fields: { LIST: ['history', 'history'] },
      inputs: { ITEM: [3, [12, 'score', 'score-id'], [10, '']] },
    };
  });
}
test('nested closure footprints, isolated replay and counterexamples in Godot', async (t) => {
  const buffer = await nested();
  const source = await prepare(buffer);
  const meta = contract(source.ir, buffer);
  const summaries = effects(source.ir);
  const outer = summaries.find((s) => s.variant === 'Wadvance %s');
  const inner = summaries.find((s) => s.variant === 'Wappend');
  assert.deepEqual(outer.calls, ['Wappend']);
  assert.deepEqual(outer.write, [
    [0, 'variables', 'score-id'],
    [1, 'variables', 'history'],
    [1, 'x', null],
  ]);
  assert.deepEqual(inner.write, [
    [0, 'variables', 'score-id'],
    [1, 'variables', 'history'],
  ]);
  assert.deepEqual(outer.read, outer.write);
  const recording = { meta, events: record(buffer, meta.entry) };
  const steps = validate(recording, meta);
  const closures = extractCases(source.ir, recording, summaries);
  assert.equal(closures.cases.length, 6);
  const incomplete = structuredClone(summaries);
  incomplete.find((s) => s.variant === 'Wappend').write = [];
  assert.throws(() => extractCases(source.ir, recording, incomplete), /write footprint missed/);
  const invalid = structuredClone(recording);
  invalid.events[0][4][1].variables.history = null;
  assert.throws(() => extractCases(source.ir, invalid), /Invalid closure variable/);
  assert.equal(closures.cases[0].enter, 0);
  assert.equal(closures.cases[0].exit, 3);
  const inputs = replayInputs(closures, recording);
  const expected = expectedCases(closures, recording);
  assert.equal(recording.events[0][4][1].variables.unrelated, 99);
  assert.equal(inputs[0].before[1].variables.unrelated, 7);
  assert.equal(inputs[1].before[1].x, -120); // inner does not depend on x
  assert.deepEqual(inputs[4].before[1].variables.history, [1, 2]);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-closure-test-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const project = await emit(source, { probe: true });
  await writeProject(temp + '/probe', project);
  assert.deepEqual(replay(temp + '/probe', steps), recording.events);
  const input = temp + '/probe/closure-input.json';
  await fs.writeFile(input, JSON.stringify(inputs));
  assert.deepEqual(replayClosures(temp + '/probe'), expected);
  // Introduce a bad optimization that reads an unrelated variable. The
  // original full run happens to set it to 99, masking the bug; an isolated
  // case resets it to 7 and therefore exposes the unauthorized dependency.
  const file = temp + '/probe/actors/actor_arrow/actor_arrow.gd';
  const original = await fs.readFile(file, 'utf8');
  assert.match(original, /set_x\(scratch_x \+ arg_distance\)/);
  await fs.writeFile(file, original.replace(
    '    set_x(scratch_x + arg_distance)',
    '    set_x(scratch_x + arg_distance + (1.0 if v_unrelated == 7 else 0.0))',
  ));
  assert.deepEqual(replay(temp + '/probe', steps), recording.events);
  const mismatch = difference(expected, replayClosures(temp + '/probe'));
  assert.equal(mismatch.index, 0);
  assert.equal(mismatch.actual.events[1][4][1].x, -107);
  assert.equal(mismatch.expected.events[1][4][1].x, -108);
  const clean = await emit(source);
  assert.doesNotMatch(
    clean.files.get('actors/actor_arrow/actor_arrow.gd'),
    /restore_snapshot|invoke_procedure|clock.capture/,
  );
  assert.doesNotMatch(clean.files.get('compat/main.gd').toString(), /closure-replay/);
});
test('reject a random list index rather than pretending it is a deterministic closure', async () => {
  const buffer = await edit((b, p) => {
    p.targets[1].lists = { history: ['history', [1, 2]] };
    b.inc.next = 'remove';
    b.remove = {
      ...b.inc,
      parent: 'inc',
      next: null,
      opcode: 'data_deleteoflist',
      fields: { LIST: ['history', 'history'] },
      inputs: { INDEX: [1, [10, 'random']] },
    };
  });
  const source = await prepare(buffer);
  assert.throws(() => contract(source.ir, buffer), /Potential random list index/);
  assert.throws(() => effects(source.ir), /Potential random list index/);
});
