import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { prepare, emit, writeProject } from '../src/compiler.ts';
import { demo } from './helpers.ts';

const c = (value: any) => ({ opcode: 'constant', type: 1, inputs: { value } });

test('--lift=bones lifts direct segment intent and preserves visual state when needed', async () => {
  const source = await prepare(await demo());
  const target = source.ir.targets[1];
  target.scripts[0].body = [
    { opcode: 'motion.setXY', inputs: { x: c(-50), y: c(20) } },
    { opcode: 'motion.setDirection', inputs: { direction: c(90) } },
    { opcode: 'looks.switchCostume', inputs: { costume: c(target.costumes[0].name) } },
    { opcode: 'looks.setSize', inputs: { size: c(50) } },
    { opcode: 'pen.down', inputs: {} },
    { opcode: 'motion.setXY', inputs: { x: c(50), y: c(20) } },
    { opcode: 'pen.up', inputs: {} },
    { opcode: 'pen.stamp', inputs: {} },
  ];

  const off = await emit(source, { lift: 'off' });
  const offCode = off.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.doesNotMatch(offCode, /pen_draw_segment/);

  const on = await emit(source, { lift: 'bones' });
  const onCode = on.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(onCode, /pen_draw_segment\(-50\.0, 20\.0, 50\.0, 20\.0\)/);
  // Stamp follows the segment, so direction/costume/size must still be applied before stamping.
  assert.match(onCode, /turn_to\(90\.0\)/);
  assert.match(onCode, /switch_costume\(/);
  assert.match(onCode, /set_sprite_size\(50\.0\)/);
  assert.match(onCode, /pen_stamp\(\)/);
});

test('--lift=bones batches pure synchronous segment repeat loops into PackedVector2Array', async () => {
  const source = await prepare(await demo());
  const target = source.ir.targets[1];
  const xVar = { id: 'v_loop_x', name: 'loop_x', scope: 'target', value: 0 };
  target.vars.push(xVar);
  target.procedures.push({
    id: 'p_draw_batch',
    variant: 'draw_batch',
    name: 'draw_batch',
    warp: true,
    args: [],
    body: [
      {
        opcode: 'control.repeat',
        inputs: {
          times: c(10),
          do: {
            blocks: [
              { opcode: 'motion.setXY', inputs: { x: { opcode: 'var.get', inputs: { variable: xVar } }, y: c(-40) } },
              { opcode: 'pen.down', inputs: {} },
              { opcode: 'motion.setXY', inputs: { x: { opcode: 'var.get', inputs: { variable: xVar } }, y: c(40) } },
              { opcode: 'pen.up', inputs: {} },
            ],
          },
        },
      },
    ],
  });
  target.scripts[0].body = [
    { opcode: 'procedures.call', inputs: { variant: 'draw_batch', arguments: [] } },
  ];

  const on = await emit(source, { lift: 'bones' });
  const code = on.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(code, /PackedVector2Array\(\)/);
  assert.match(code, /pen_draw_segments\(/);
});

test('--lift=bones lifts positioner/mover bone pattern and falls back when unprovable', async () => {
  const source = await prepare(await demo());
  const target = source.ir.targets[1];
  const xVar = { id: 'v_bone_x', name: 'bone_x', scope: 'target', value: 0 };
  target.vars.push(xVar);
  const posVariant = 'move_to_%s_%s_%s';
  const moverVariant = 'step_move_%s';
  const stampProcVariant = 'cap_stamp';

  target.procedures = [
    {
      id: 'p_pos',
      variant: posVariant,
      name: 'move_to %s %s %s',
      warp: true,
      args: ['x', 'y', 'stamp'],
      body: [
        { opcode: 'motion.setDirection', inputs: { direction: c(0) } },
        {
          opcode: 'motion.setXY',
          inputs: {
            x: { opcode: 'procedures.argument', type: 1, inputs: { index: 0 } },
            y: { opcode: 'procedures.argument', type: 1, inputs: { index: 1 } },
          },
        },
        { opcode: 'motion.setDirection', inputs: { direction: c(90) } },
        { opcode: 'looks.switchCostume', inputs: { costume: c(target.costumes[0].name) } },
        { opcode: 'looks.setSize', inputs: { size: c(50) } },
        {
          opcode: 'control.if',
          inputs: {
            condition: {
              opcode: 'op.equals',
              type: 1,
              inputs: {
                left: { opcode: 'procedures.argument', type: 1, inputs: { index: 2 } },
                right: c('1'),
              },
            },
            whenTrue: { blocks: [{ opcode: 'pen.stamp', inputs: {} }] },
            whenFalse: { blocks: [] },
          },
        },
      ],
    },
    {
      id: 'p_mover',
      variant: moverVariant,
      name: 'step_move %s',
      warp: true,
      args: ['dx'],
      body: [
        {
          opcode: 'var.set',
          inputs: {
            variable: xVar,
            value: {
              opcode: 'op.add',
              type: 1,
              inputs: {
                left: { opcode: 'var.get', type: 1, inputs: { variable: xVar } },
                right: { opcode: 'procedures.argument', type: 1, inputs: { index: 0 } },
              },
            },
          },
        },
        {
          opcode: 'procedures.call',
          inputs: {
            variant: posVariant,
            arguments: [{ opcode: 'var.get', type: 1, inputs: { variable: xVar } }, c(0), c('')],
          },
        },
      ],
    },
    {
      id: 'p_stamp',
      variant: stampProcVariant,
      name: 'cap_stamp',
      warp: true,
      args: [],
      body: [
        { opcode: 'procedures.call', inputs: { variant: moverVariant, arguments: [c(3)] } },
        { opcode: 'pen.stamp', inputs: {} },
      ],
    },
  ];

  // Pattern 1: exhaustive pen_down -> mover -> pen_up -> cap_stamp (provably lifts to __pos + __seg).
  // Pattern 2: non-exhaustive pen_down -> if without else (must NOT lift because false branch draws a dot).
  target.scripts[0].body = [
    { opcode: 'procedures.call', inputs: { variant: posVariant, arguments: [c(0), c(0), c('')] } },
    { opcode: 'pen.down', inputs: {} },
    { opcode: 'procedures.call', inputs: { variant: moverVariant, arguments: [c(40)] } },
    { opcode: 'pen.up', inputs: {} },
    { opcode: 'procedures.call', inputs: { variant: stampProcVariant, arguments: [] } },
    { opcode: 'pen.down', inputs: {} },
    {
      opcode: 'control.if',
      inputs: {
        condition: { opcode: 'op.greater', inputs: { left: { opcode: 'var.get', inputs: { variable: xVar } }, right: c(0) } },
        whenTrue: {
          blocks: [
            { opcode: 'procedures.call', inputs: { variant: moverVariant, arguments: [c(10)] } },
          ],
        },
        whenFalse: { blocks: [] },
      },
    },
    { opcode: 'pen.up', inputs: {} },
  ];

  const on = await emit(source, { lift: 'bones' });
  const code = on.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(code, /__pos\(/);
  assert.match(code, /__seg\(/);
  assert.match(code, /if clock\.renderer_semantics and clock\.renderer_fencing:/);
  // The non-exhaustive pen_down + if-without-else must keep its pen_down() call.
  assert.match(code, /pen_down\(\)/);

  // When another target reads a built-in visual property via sensing.of, deadVisualExitProcs
  // is disabled, while locally overwritten visual states still safely lift.
  const stageVar = { id: 'v_obs', name: 'obs', scope: 'stage', value: 0 };
  source.ir.targets[0].vars.push(stageVar);
  source.ir.targets[0].scripts.push({
    ...structuredClone(target.scripts[0]),
    id: 'obs',
    body: [
      {
        opcode: 'var.set',
        inputs: {
          variable: stageVar,
          value: { opcode: 'sensing.of', type: 1, inputs: { object: c(target.name), property: 'direction' } },
        },
      },
    ],
  });
  const obsEmit = await emit(source, { lift: 'bones' });
  const obsCode = obsEmit.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(obsCode, /__seg\(/);
});

test('1:1 same-process same-frame side-by-side pixel equivalence for lifted vs original pen paths', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-lift-px-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'game');
  await writeProject(out, await emit(await prepare(await demo()), { lift: 'bones' }));

  const probeScript = `
extends SceneTree

const PenCanvas = preload("res://compat/pen_canvas.gd")
const Actor = preload("res://compat/actor.gd")

class MockClock extends Node:
	var stage_width := 480
	var stage_height := 360
	var high_quality := true
	var renderer_semantics := true
	var renderer_fencing := false
	var misc_limits := false
	var pen: PenCanvas
	func get_pen() -> PenCanvas:
		return pen
	func mark_redraw(_flag := false) -> void:
		pass

var c_ref: MockClock
var c_opt: MockClock
var p_ref: PenCanvas
var p_opt: PenCanvas
var a_ref: Actor
var a_opt: Actor
var fence_ok := false
var step := 0

func _make_actor(clock_node: MockClock, stage_node: Actor) -> Actor:
	var a := Actor.new()
	a.clock = clock_node
	a.stage = stage_node
	a.visible = false
	a.scratch_x = 0.0
	a.scratch_y = 0.0
	a.heading = 90.0
	a._setup_complete = true
	return a

func _initialize() -> void:
	# Side-by-side in the same process, same frame: two identical PenCanvas SubViewports.
	c_ref = MockClock.new()
	c_opt = MockClock.new()
	root.add_child(c_ref)
	root.add_child(c_opt)

	p_ref = PenCanvas.new()
	p_opt = PenCanvas.new()
	c_ref.add_child(p_ref)
	c_opt.add_child(p_opt)
	c_ref.pen = p_ref
	c_opt.pen = p_opt

	var st_ref := Actor.new()
	var st_opt := Actor.new()
	c_ref.add_child(st_ref)
	c_opt.add_child(st_opt)
	a_ref = _make_actor(c_ref, st_ref)
	a_opt = _make_actor(c_opt, st_opt)
	c_ref.add_child(a_ref)
	c_opt.add_child(a_opt)

	# 1. Opaque horizontal & vertical bones, diagonal strokes, translucent strokes, and zero-length dots.
	var cases := [
		[-180.0, 120.0, 180.0, 120.0, 6.0, "#ffffff", 0.0],
		[-120.0, -140.0, -120.0, 140.0, 6.0, "#00ffff", 0.0],
		[60.0, -90.0, 60.0, 80.0, 12.0, "#ffbf00", 0.0],
		[-150.0, -100.0, 140.0, 95.0, 8.0, "#ff4466", 0.0],
		[150.0, -80.0, -110.0, 110.0, 5.0, "#44ff88", 0.0],
		[-100.0, 0.0, 100.0, 0.0, 10.0, "#ffffff", 50.0],
		[0.0, -100.0, 0.0, 100.0, 10.0, "#00ffff", 40.0],
		[25.0, 25.0, 25.0, 25.0, 7.0, "#ffff00", 0.0],
	]

	for row in cases:
		a_ref.pen_size(row[4], false)
		a_ref.pen_color(row[5])
		a_ref.pen_param("transparency", row[6], false)
		a_ref.set_xy(row[0], row[1])
		a_ref.pen_down()
		a_ref.set_xy(row[2], row[3])
		a_ref.pen_up()

		a_opt.pen_size(row[4], false)
		a_opt.pen_color(row[5])
		a_opt.pen_param("transparency", row[6], false)
		a_opt.pen_draw_segment(row[0], row[1], row[2], row[3])

	# 2. Batched PackedVector2Array segments (axis-aligned opaque)
	a_ref.pen_size(6.0, false)
	a_ref.pen_color("#ffffff")
	a_ref.pen_param("transparency", 0.0, false)
	a_opt.pen_size(6.0, false)
	a_opt.pen_color("#ffffff")
	a_opt.pen_param("transparency", 0.0, false)
	var pts := PackedVector2Array()
	for i in range(8):
		var x := -160.0 + float(i) * 40.0
		a_ref.set_xy(x, -130.0)
		a_ref.pen_down()
		a_ref.set_xy(x, -40.0)
		a_ref.pen_up()
		pts.append(Vector2(x, -130.0))
		pts.append(Vector2(x, -40.0))
	a_opt.pen_draw_segments(pts)

	# 3. Verify renderer_fencing fallback produces identical final position
	c_ref.renderer_fencing = true
	c_opt.renderer_fencing = true
	a_ref.set_xy(999.0, 999.0)
	a_ref.pen_down()
	a_ref.set_xy(-999.0, -999.0)
	a_ref.pen_up()
	a_opt.pen_draw_segment(999.0, 999.0, -999.0, -999.0)
	fence_ok = is_equal_approx(a_ref.scratch_x, a_opt.scratch_x) and is_equal_approx(a_ref.scratch_y, a_opt.scratch_y)

func _process(_delta: float) -> bool:
	step += 1
	if step < 2:
		return false
	var d_ref: PackedByteArray = p_ref.ensure_gpu_image()
	var d_opt: PackedByteArray = p_opt.ensure_gpu_image()
	var diff_pixels := 0
	var max_delta := 0
	var ink_pixels := 0
	for i in range(0, d_ref.size(), 4):
		if d_ref[i + 3] > 0:
			ink_pixels += 1
		var dr := absi(int(d_ref[i]) - int(d_opt[i]))
		var dg := absi(int(d_ref[i + 1]) - int(d_opt[i + 1]))
		var db := absi(int(d_ref[i + 2]) - int(d_opt[i + 2]))
		var da := absi(int(d_ref[i + 3]) - int(d_opt[i + 3]))
		var m := maxi(maxi(dr, dg), maxi(db, da))
		if m > 0:
			diff_pixels += 1
			if m > max_delta:
				max_delta = m
	print("RESULT ", JSON.stringify({
		"bytes": d_ref.size(),
		"ink_pixels": ink_pixels,
		"diff_pixels": diff_pixels,
		"max_delta": max_delta,
		"fence_ok": fence_ok,
	}))
	quit(0 if (diff_pixels == 0 and ink_pixels > 0 and fence_ok) else 1)
	return true
`;
  await fs.writeFile(path.join(out, 'lift_px.gd'), probeScript);

  // Must run with GPU OpenGL (not --headless) so SubViewport pen rendering is active.
  const godotExe = process.env.GODOT || 'godot';
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(godotExe, ['--audio-driver', 'Dummy', '--path', out, '--script', path.join(out, 'lift_px.gd')], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Godot lift_px.gd timed out:\n${text}`));
    }, 30000);
    let text = '';
    child.stdout.on('data', (d) => { text += d.toString(); });
    child.stderr.on('data', (d) => { text += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(text);
      else reject(new Error(`Godot exited ${code}:\n${text}`));
    });
  });

  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
  assert.ok(line, `Missing RESULT line in Godot output:\n${stdout}`);
  const result = JSON.parse(line.slice('RESULT '.length));
  assert.ok(result.ink_pixels > 500, `Expected non-empty pen output, got ${result.ink_pixels} ink pixels`);
  assert.equal(result.diff_pixels, 0, `Expected 0 pixel differences, got ${result.diff_pixels} (max delta ${result.max_delta})`);
  assert.equal(result.fence_ok, true, 'Expected fencing fallback to match exact fenced coordinates');
});
