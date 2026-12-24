import { ensureFixtures } from '../scripts/fetch-fixtures.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compile, writeProject } from '../src/cli.ts';
import { demo, edit } from './helpers.ts';
import { record } from '../src/lab/record.ts';
import { replay } from '../src/lab/godot.ts';

test('real TW lowering including mutation, scopes, variant and block provenance', async () => {
  const { ir, files } = await compile(await demo());
  assert.deepEqual(ir.errors, []);
  const target = ir.targets[1];
  const [set, loop, check] = target.scripts[0].body;
  assert.equal(set.inputs.variable.scope, 'stage');
  assert.equal(loop.opcode, 'control.repeat');
  assert.equal(loop.yields, true);
  assert.equal(loop.inputs.do.blocks[0].inputs.variant, 'Wadvance %s');
  assert.equal(target.procedures[0].warp, true);
  assert.match(files.get('actors/actor_arrow/actor_arrow.gd'), /arg_distance: float/);
  assert.match(files.get('actors/actor_arrow/actor_arrow.gd'), /set_x\(scratch_x \+ arg_distance\)/);
  assert.equal(target.procedures[0].yields, false);
  assert.equal(check.inputs.whenTrue.blocks[0].blockId, 'up');
  assert.match(files.get('actors/actor_arrow/actor_arrow.gd'), /for _i1 in range\(20\):/);
});

test('unsupported operations on separate stacks both produce diagnostics', async () => {
  const buffer = await edit((b) => {
    b.up.opcode = 'sensing_setdragmode';
    b.up.inputs = {};
    b.up.fields = {DRAG_MODE:['draggable',null]};
    b.more = { ...b.start, next: 'clear' };
    b.clear = { ...b.up, opcode: 'sensing_setdragmode', parent: 'more' };
  });
  const { ir, files } = await compile(buffer);
  assert.deepEqual(
    ir.errors.map((e) => [e.block, e.opcode]),
    [
      ['up', 'sensing_setdragmode'],
      ['clear', 'sensing_setdragmode'],
    ],
  );
  assert.equal(files.size, 0);
});

test('a cyclic stack fails before entering the IR walker', async () => {
  await assert.rejects(compile(await edit((b) => (b.loop.next = 'init'))), /Cyclic block/);
});

test('source strings cannot inject GDScript, identifiers stay unique', async () => {
  const buffer = await edit((b, p) => {
    p.targets[1].variables = { a: ['if', 0], b: ['if', 1], c: ['分 数', 3] };
    b.init.inputs.VALUE = [1, [10, 'a"\nfunc bad():']];
  });
  const { files } = await compile(buffer);
  assert.match(files.get('actors/actor_arrow/actor_arrow.gd'), /var v_if_2: (Variant|float)/);
  assert.doesNotMatch(files.get('actors/actor_arrow/actor_arrow.gd'), /^func bad/m);
});

test('negative half, list snapshots, warp and non-warp loops agree at yield boundaries', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  for (const variant of ['demo', 'lists']) {
    const buffer =
      variant === 'demo'
        ? await demo()
        : await edit((b, p) => {
            p.targets[1].lists = { history: ['history', []] };
            b.inc.next = 'add';
            b.add = {
              ...b.inc,
              parent: 'inc',
              next: null,
              opcode: 'data_addtolist',
              fields: { LIST: ['history', 'history'] },
              inputs: { ITEM: [3, 'round', [10, '']] },
            };
            b.round = {
              ...b.gt,
              opcode: 'operator_round',
              parent: 'add',
              inputs: { NUM: [1, [4, '-1.5']] },
            };
          });
    const events = record(buffer, 'start');
    const expected = events.filter((e) => e[1] === 'step');
    assert.equal(events.length, 62);
    assert.deepEqual(events[0].slice(0, 4), [0, 'enter', 'Wadvance %s', [12]]);
    assert.equal(events[0][4][0].variables['score-id'], 0);
    assert.equal(events[1][4][0].variables['score-id'], 1);
    for (const simplify of [true, false]) {
      const result = await compile(buffer, { simplify, probe: simplify });
      assert.deepEqual(result.ir.errors, []);
      const out = path.join(temp, variant + String(simplify));
      await writeProject(out, result);
      await assert.rejects(writeProject(out, result), { code: 'EEXIST' });
      assert.equal(expected.length, 21);
      assert.equal(expected.at(-1)[4][1].y, 40);
      if (variant === 'lists') assert.equal(expected.at(-1)[4][1].variables.history[0], -1);
      const actual = replay(out, expected.length);
      assert.deepEqual(actual, simplify ? events : expected);
    }
  }
});

test('one string call site keeps the parameter dynamic for the whole variant', async () => {
  const buffer = await edit((b) => {
    b.check.next = 'again';
    b.again = { ...b.call, parent: 'check', inputs: { arg: [1, [10, 'hello']] } };
  });
  const { files } = await compile(buffer,{readability:{numericArguments:false}});
  assert.match(files.get('actors/actor_arrow/actor_arrow.gd'), /arg_distance: Variant/);
  assert.match(files.get('actors/actor_arrow/actor_arrow.gd'), /number\(arg_distance\)/);
});

test('TW upstream default SB3 imports without loading extension code', async () => {
  const fixturesRoot = await ensureFixtures();
  const buffer = await fs.readFile(path.join(fixturesRoot, 'default.sb3'));
  const { ir, files } = await compile(buffer);
  assert.deepEqual(ir.errors, []);
  assert.ok(files.has('main.tscn'));
  assert.ok(files.has('actors/actor_stage/actor_stage.tscn'));
  assert.ok(files.has('actors/actor_stage/assets/0.svg'));
});
