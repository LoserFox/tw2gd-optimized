import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { compile, writeProject } from '../src/compiler.ts';
import Zip from '@turbowarp/jszip';

async function sb3(project: any, assets: Record<string, string>) {
  const zip = new Zip();
  zip.file('project.json', JSON.stringify(project));
  for (const [name, content] of Object.entries(assets)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function simpleProject() {
  const rect = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#003aff"/></svg>';
  const bg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#000000"/></svg>';
  return sb3({
    targets: [
      {
        isStage: true,
        name: 'Stage',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [
          { name: 'bg', dataFormat: 'svg', assetId: 'bg', md5ext: 'bg.svg', rotationCenterX: 240, rotationCenterY: 180 },
        ],
        sounds: [],
        volume: 100,
      },
      {
        isStage: false,
        name: 'Probe',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [
          { name: 'box', dataFormat: 'svg', assetId: 'box', md5ext: 'box.svg', rotationCenterX: 4, rotationCenterY: 4 },
        ],
        sounds: [],
        volume: 100,
        visible: true,
        x: 0,
        y: 0,
        size: 100,
        direction: 90,
        draggable: false,
        rotationStyle: 'all around',
      },
    ],
    monitors: [],
    extensions: ['pen'],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
  }, { 'bg.svg': bg, 'box.svg': rect });
}

test('collision=analytic CLI option patches main.gd and validates invalid values', async () => {
  const buf = await simpleProject();
  const resOn = await compile(buf, { collision: 'analytic' });
  const mainOn = String(resOn.files.get('compat/main.gd'));
  assert.match(mainOn, /var analytic_collision := true/);

  const resOff = await compile(buf, { collision: 'off' });
  const mainOff = String(resOff.files.get('compat/main.gd'));
  assert.match(mainOff, /var analytic_collision := false/);

  await assert.rejects(
    () => compile(buf, { collision: 'bogus' as any }),
    /Invalid collision mode/,
  );
});

test('collision=analytic matches GPU pixel sensing across strokes, occlusion, warps, translucency, and color cliffs', { skip: !process.env.GODOT }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-analytic-gpu-'));
  try {
    const buf = await simpleProject();
    const outDir = path.join(dir, 'proj');
    const compiled = await compile(buf, { collision: 'analytic' });
    await writeProject(outDir, compiled);
    execFileSync(process.env.GODOT!, ['--headless', '--audio-driver', 'Dummy', '--path', outDir, '--import'], {
      stdio: 'pipe',
      timeout: 30000,
    });

    const harness = `extends SceneTree
const Collision = preload("res://compat/collision.gd")

var root_node: Node
var done := false
var step := 0

func _initialize() -> void:
	var packed: PackedScene = load("res://main.tscn")
	root_node = packed.instantiate()
	root.add_child(root_node)

func _cmp(actor, targets: Array, label: String, diffs: Array) -> Array:
	root_node.analytic_collision = true
	var a_res: Array[bool] = Collision.touching_colors(actor, targets)
	root_node.analytic_collision = false
	var p_res: Array[bool] = Collision.touching_colors(actor, targets)
	if a_res != p_res:
		diffs.append("%s: analytic=%s pixel=%s" % [label, str(a_res), str(p_res)])
	return a_res

func _process(_delta: float) -> bool:
	step += 1
	if step < 2 or done:
		return false
	done = true
	var pen = root_node.get_pen()
	var probe = root_node.actors[1]
	var targets := [[255.0, 255.0, 255.0], [255.0, 190.0, 0.0], [0.0, 255.0, 255.0]]
	var diffs: Array = []

	# 1. Horizontal, vertical, diagonal, and dot strokes + occluded background stroke.
	pen.clear_ink()
	# Background white stroke that will be occluded by a multi-strip opaque black box!
	pen.stroke(Vector2(-120.0, 0.0), Vector2(120.0, 0.0), 10.0, Color(1, 1, 1, 1))
	for i in range(-3, 4):
		var yy := float(i) * 5.0
		pen.stroke(Vector2(-120.0, yy), Vector2(120.0, yy), 6.0, Color(0, 0, 0, 1))
	# Visible bones on top of black box:
	# Horizontal white bone at y = -40 (Scratch y=40 -> screen y=140)
	pen.stroke(Vector2(-80.0, -40.0), Vector2(80.0, -40.0), 10.0, Color(1, 1, 1, 1))
	# Vertical orange bone at x = 60
	pen.stroke(Vector2(60.0, -80.0), Vector2(60.0, 80.0), 10.0, Color(1.0, 190.0 / 255.0, 0.0, 1.0))
	# Diagonal cyan bone from (-90, 20) to (-10, 100)
	pen.stroke(Vector2(-90.0, 20.0), Vector2(-10.0, 100.0), 12.0, Color(0.0, 1.0, 1.0, 1.0))
	# Dot white bone at (110, 60)
	pen.stroke(Vector2(110.0, 60.0), Vector2(110.0, 60.0), 14.0, Color(1, 1, 1, 1))

	# Sweep a grid of 100 positions across the stage!
	for gx in range(-100, 121, 20):
		for gy in range(-80, 101, 20):
			probe.set_xy(float(gx), float(gy))
			_cmp(probe, targets, "grid(%d,%d)" % [gx, gy], diffs)

	# Explicitly check occluded center (0, 0) hits analytic fast path and returns all false!
	var hits_before: int = root_node.analytic_hits
	probe.set_xy(0.0, 0.0)
	var occl_res := _cmp(probe, targets, "occluded_center", diffs)
	var occl_analytic_hit: bool = root_node.analytic_hits > hits_before

	# Explicitly check definite white hit at (0, 40) [Scratch y=40 -> Pen y=-40]
	hits_before = root_node.analytic_hits
	probe.set_xy(0.0, 40.0)
	var white_res := _cmp(probe, targets, "white_hit", diffs)
	var white_analytic_hit: bool = root_node.analytic_hits > hits_before

	# Explicitly check definite diagonal cyan hit at (-50, -60) [Pen (-50, 60)]
	probe.set_xy(-50.0, -60.0)
	var diag_res := _cmp(probe, targets, "diag_cyan_hit", diffs)

	# Explicitly check boundary margin triggers fallback
	var fb_before: int = int(root_node.analytic_fallback_reasons.get("boundary_margin", 0))
	probe.set_xy(0.0, 31.0)
	_cmp(probe, targets, "boundary_edge", diffs)
	var boundary_fb: bool = int(root_node.analytic_fallback_reasons.get("boundary_margin", 0)) > fb_before

	# 2. Translucent stroke fallback
	pen.clear_ink()
	pen.stroke(Vector2(-30.0, 0.0), Vector2(30.0, 0.0), 10.0, Color(1, 1, 1, 0.5))
	probe.set_xy(0.0, 0.0)
	_cmp(probe, targets, "translucent_stroke", diffs)

	# 3. Color quantization boundary fallback (near 247.5 / 248 threshold)
	pen.clear_ink()
	pen.stroke(Vector2(-30.0, 0.0), Vector2(30.0, 0.0), 10.0, Color(247.55 / 255.0, 1.0, 1.0, 1.0))
	probe.set_xy(0.0, 0.0)
	_cmp(probe, targets, "color_quant", diffs)

	# 4. Warp effect fallback on actor (whirl)
	pen.clear_ink()
	pen.stroke(Vector2(-30.0, 0.0), Vector2(30.0, 0.0), 10.0, Color(1, 1, 1, 1))
	probe.set_effect("whirl", 50.0, false)
	probe.set_xy(0.0, 0.0)
	_cmp(probe, targets, "actor_whirl", diffs)
	probe.clear_effects()

	# 5. Warp effect fallback on stamp (fisheye)
	pen.clear_ink()
	probe.set_effect("fisheye", 50.0, false)
	probe.set_xy(0.0, 0.0)
	probe.pen_stamp()
	probe.clear_effects()
	_cmp(probe, targets, "stamp_fisheye", diffs)

	# 6. Exact opaque stamp occlusion in front of matching stroke -> resolves analytically
	hits_before = root_node.analytic_hits
	pen.clear_ink()
	pen.stroke(Vector2(-30.0, 0.0), Vector2(30.0, 0.0), 10.0, Color(1, 1, 1, 1))
	probe.set_xy(0.0, 0.0)
	probe.set_sprite_size(250.0)
	probe.pen_stamp()
	probe.set_sprite_size(100.0)
	var stamp_occl_res := _cmp(probe, targets, "occluded_by_stamp_exact", diffs)
	var stamp_occl_analytic_hit: bool = root_node.analytic_hits > hits_before

	# 7. Semi-transparent stamp over non-matching black box -> resolves analytically via 1D blend segment
	hits_before = root_node.analytic_hits
	pen.clear_ink()
	pen.stroke(Vector2(-30.0, 0.0), Vector2(30.0, 0.0), 30.0, Color(0, 0, 0, 1))
	probe.set_effect("ghost", 50.0, false)
	probe.set_xy(0.0, 0.0)
	probe.pen_stamp()
	probe.clear_effects()
	var semi_seg_res := _cmp(probe, targets, "translucent_stamp_over_black", diffs)
	var semi_seg_analytic_hit: bool = root_node.analytic_hits > hits_before

	# 8. Semi-transparent stamp over matching white stroke -> triggers translucent_stamp fallback
	pen.clear_ink()
	pen.stroke(Vector2(-30.0, 0.0), Vector2(30.0, 0.0), 10.0, Color(1, 1, 1, 1))
	probe.set_effect("ghost", 50.0, false)
	probe.set_xy(0.0, 0.0)
	probe.pen_stamp()
	probe.clear_effects()
	_cmp(probe, targets, "translucent_stamp_over_target", diffs)

	print("ANALYTIC_TEST ", JSON.stringify({
		"diffs": diffs,
		"hits": root_node.analytic_hits,
		"fallbacks": root_node.analytic_fallbacks,
		"reasons": root_node.analytic_fallback_reasons,
		"occl_res": occl_res,
		"occl_analytic_hit": occl_analytic_hit,
		"white_res": white_res,
		"white_analytic_hit": white_analytic_hit,
		"diag_res": diag_res,
		"boundary_fb": boundary_fb,
		"stamp_occl_res": stamp_occl_res,
		"stamp_occl_analytic_hit": stamp_occl_analytic_hit,
		"semi_seg_res": semi_seg_res,
		"semi_seg_analytic_hit": semi_seg_analytic_hit,
	}))
	quit()
	return true
`;
    const scriptPath = path.join(dir, 'run_analytic.gd');
    await fs.writeFile(scriptPath, harness, 'utf8');
    const out = execFileSync(
      process.env.GODOT!,
      ['--audio-driver', 'Dummy', '--path', outDir, '--script', scriptPath],
      { encoding: 'utf8', timeout: 30000 },
    );
    const line = out.split(/\r?\n/).find((l) => l.startsWith('ANALYTIC_TEST '));
    assert.ok(line, 'Expected ANALYTIC_TEST output, got:\n' + out);
    const res = JSON.parse(line.slice('ANALYTIC_TEST '.length));
    assert.deepEqual(res.diffs, [], 'Analytic vs GPU pixel sensing disagreed: ' + JSON.stringify(res.diffs));
    assert.ok(res.hits >= 60, `Expected >=60 analytic hits across sweep, got ${res.hits}`);
    assert.deepEqual(res.occl_res, [false, false, false]);
    assert.equal(res.occl_analytic_hit, true, 'Multi-strip black box occlusion should resolve analytically');
    assert.deepEqual(res.white_res, [true, false, false]);
    assert.equal(res.white_analytic_hit, true, 'Definite horizontal white bone hit should resolve analytically');
    assert.deepEqual(res.diag_res, [false, false, true]);
    assert.equal(res.boundary_fb, true, 'Boundary edge should trigger boundary_margin fallback');
    assert.ok((res.reasons.translucent_stroke || 0) >= 1, 'Expected translucent_stroke fallback');
    assert.ok((res.reasons.color_quant || 0) >= 1, 'Expected color_quant fallback');
    assert.ok((res.reasons.actor_warp || 0) >= 1, 'Expected actor_warp fallback');
    assert.ok((res.reasons.stamp_warp || 0) >= 1, 'Expected stamp_warp fallback');
    assert.deepEqual(res.stamp_occl_res, [false, false, false]);
    assert.equal(res.stamp_occl_analytic_hit, true, 'Opaque stamp occluding target stroke should resolve analytically');
    assert.deepEqual(res.semi_seg_res, [false, false, false]);
    assert.equal(res.semi_seg_analytic_hit, true, 'Semi-transparent non-matching stamp over black should resolve analytically');
    assert.ok((res.reasons.translucent_stamp || 0) + (res.reasons.occluded_by_stroke || 0) >= 1, 'Expected translucent_stamp or occluded_by_stroke fallback');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
