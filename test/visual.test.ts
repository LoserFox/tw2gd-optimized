import Zip from '@turbowarp/jszip';
import {createHash} from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { godot } from '../src/lab/godot.ts';
import { edit, demo } from './helpers.ts';
import { compile, writeProject } from '../src/compiler.ts';
import { normalizeWav } from '../src/audio.ts';

test('native effect parameters, pen point/atomic movement, stamp and clear', async (t) => {
  const effects = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
  const buffer = await edit((b, p) => {
    for (const id of Object.keys(b)) delete b[id];
    p.extensions = ['pen'];
    const rows = [
      ['event_whenflagclicked', {}, {}],
      ...effects.map((effect, i) => [
        'looks_seteffectto',
        { VALUE: [1, [4, String(i + 1)]] },
        { EFFECT: [effect, null] },
      ]),
      ['pen_clear', {}, {}],
      ['pen_setPenSizeTo', { SIZE: [1, [4, '3']] }, {}],
      ['pen_penDown', {}, {}],
      ['motion_gotoxy', { X: [1, [4, '10']], Y: [1, [4, '20']] }, {}],
      ['pen_stamp', {}, {}],
      ['pen_penUp', {}, {}],
      ['control_wait', { DURATION: [1, [4, '0']] }, {}],
      ['looks_cleargraphiceffects', {}, {}],
    ];
    for (const [i, [opcode, inputs, fields]] of rows.entries()) {
      b['b' + i] = {
        opcode,
        inputs,
        fields,
        next: i + 1 < rows.length ? 'b' + (i + 1) : null,
        parent: i ? 'b' + (i - 1) : null,
        topLevel: i === 0,
        shadow: false,
      };
    }
  });
  const result = await compile(buffer);
  assert.deepEqual(result.ir.errors, []);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-visual-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const dir = path.join(temp, 'project');
  await writeProject(dir, result);
  godot(dir, '--import');
  const output = godot(dir, '--fixed-fps', '30', '--quit-after', '4', '--', '--trace-visual');
  const frames = output
    .split('\n')
    .filter((l) => l.startsWith('TW2GD_VIS '))
    .map((l) => JSON.parse(l.slice(10)));
  assert.deepEqual(frames[0][1][1][0], Object.fromEntries(effects.map((e, i) => [e, i + 1])));
  const ink = frames[0][2];
  assert.equal(ink.length, 4);
  assert.deepEqual(ink[0], ['clear']);
  assert.deepEqual(ink[1], ['stroke', -120, 0, -120, 0, 3, 0, 0, 1, 1]);
  assert.deepEqual(ink[2], ['stroke', -120, 0, 10, 20, 3, 0, 0, 1, 1]);
  assert.equal(ink[3][0], 'stamp');
  assert.deepEqual(frames[1][1][1][0], Object.fromEntries(effects.map((e) => [e, 0])));
});

test('mono IMA ADPCM WAV converts to PCM, respecting the sample count', () => {
  const fmt = Buffer.alloc(28);
  fmt.write('fmt ');
  fmt.writeUInt32LE(20, 4);
  fmt.writeUInt16LE(17, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(22050, 12);
  fmt.writeUInt16LE(5, 20);
  fmt.writeUInt16LE(4, 22);
  fmt.writeUInt16LE(2, 24);
  fmt.writeUInt16LE(3, 26);
  const data = Buffer.alloc(14);
  data.write('data');
  data.writeUInt32LE(5, 4);
  data[12] = 0x70;
  const riff = Buffer.alloc(12);
  riff.write('RIFF');
  riff.writeUInt32LE(4 + fmt.length + data.length, 4);
  riff.write('WAVE', 8);
  const pcm = normalizeWav(Buffer.concat([riff, fmt, data]));
  assert.equal(pcm.readUInt16LE(20), 1);
  assert.equal(pcm.readUInt32LE(24), 22050);
  assert.equal(pcm.readUInt32LE(40), 6);
  assert.deepEqual([pcm.readInt16LE(44), pcm.readInt16LE(46), pcm.readInt16LE(48)], [0, 0, 13]);
  assert.throws(() => normalizeWav(Buffer.from('oops')), /Invalid WAV/);
});

test('native sound wait is interrupted by stop-all-sounds without ending scripts',async t=>{
  const src=await edit((b,p)=>{
    for(const id of Object.keys(b))delete b[id];
    const n=(opcode,parent,next,inputs={},fields={})=>({opcode,parent,next,inputs,fields,shadow:false,topLevel:false});
    b.a={...n('event_whenflagclicked',null,'play'),topLevel:true,x:10,y:10};
    b.play=n('sound_playuntildone','a','done',{SOUND_MENU:[1,[10,'tone']]});
    b.done=n('looks_say','play',null,{MESSAGE:[1,[10,'finished']]});
    b.b={...n('event_whenflagclicked',null,'wait'),topLevel:true,x:150,y:10};
    b.wait=n('control_wait','b','stop',{DURATION:[1,[4,'0.1']]});
    b.stop=n('sound_stopallsounds','wait','says');
    b.says=n('looks_say','stop',null,{MESSAGE:[1,[10,'stop']]});
  });
  const zip=await Zip.loadAsync(src);
  const project=JSON.parse(await zip.file('project.json').async('string'));
  const rate=8000,samples=8000,wav=Buffer.alloc(44+samples*2);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(samples*2,40);
  const hash=createHash('md5').update(wav).digest('hex');
  project.targets[1].sounds=[{name:'tone',assetId:hash,dataFormat:'wav',md5ext:hash+'.wav',rate,sampleCount:samples,format:''}];
  zip.file(hash+'.wav',wav);
  zip.file('project.json',JSON.stringify(project));
  const result=await compile(await zip.generateAsync({type:'nodebuffer'}));assert.deepEqual(result.ir.errors,[]);
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-audio-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const out=path.join(dir,'project');await writeProject(out,result);godot(out,'--import');
  // Stop must release the 1-second wait within 10 logical frames.
  const log=godot(out,'--fixed-fps','30','--quit-after','10','--','--trace-say');
  assert.deepEqual(log.split('\n').filter(l=>l.startsWith('TW2GD_SAY ')).map(l=>JSON.parse(l.slice(10))),['stop','finished']);
});

test('pen canvas aligns thin GPU strokes, batches items, skips ghost shaders and preserves order', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-pen-pool-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'project');
  await writeProject(out, await compile(await demo()));
  const projectGodot = await fs.readFile(path.join(out, 'project.godot'), 'utf8');
  assert.match(projectGodot, /config\/features=PackedStringArray\("4\.8", "GL Compatibility"\)/);
  assert.match(projectGodot, /textures\/canvas_textures\/default_texture_filter=0/);
  const penScript = await fs.readFile(path.join(out, 'compat/pen_canvas.gd'), 'utf8');
  assert.match(penScript, /canvas_item_set_draw_index/);
  assert.match(penScript, /DEFAULT_CANVAS_ITEM_TEXTURE_FILTER_NEAREST/);
  await fs.writeFile(path.join(out, 'pen_pool_test.gd'), `extends SceneTree
const Pen = preload("res://compat/pen_canvas.gd")
const Actor = preload("res://compat/actor.gd")
class Clock extends Node:
	var stage_width := 480
	var stage_height := 360
	var high_quality := false
	var renderer_semantics := false
	var renderer_fencing := true
	var pen
	func mark_redraw(_force := false): pass
func _initialize():
	var clock := Clock.new()
	root.add_child(clock)
	var pen := Pen.new()
	clock.pen = pen
	clock.add_child(pen)
	pen.headless = false
	pen.canvas_root = Node2D.new()
	root.add_child(pen.canvas_root)
	# Verify 0.5px offset matches CPU raster for 1px/3px strokes and not 2px/4px.
	pen.stroke(Vector2(0, 0), Vector2(10, 0), 1.0, Color.RED)
	assert(pen.pending[0][0] == 0 and pen.pending[0][1] == Vector2(240.5, 179.5))
	pen.stroke(Vector2(0, 0), Vector2(10, 0), 2.0, Color.RED)
	assert(pen.pending[1][0] == 0 and pen.pending[1][1] == Vector2(240.0, 180.0))
	pen.clear_ink()
	# Verify ghost-only skips ShaderMaterial on both Actor and Pen, while non-ghost restores cleanly.
	var img := Image.create_empty(8, 8, false, Image.FORMAT_RGBA8)
	img.fill(Color.GREEN)
	var tex := ImageTexture.create_from_image(img)
	var actor := Actor.new()
	clock.add_child(actor)
	actor.setup(0, 0, 90, 100, "all around", true, [[tex, 4.0, 4.0, 1.0, "sq", false]], 0)
	actor.set_effect("ghost", 50.0, false)
	assert(actor.sprite.material == null and is_equal_approx(actor.sprite.self_modulate.a, 0.5))
	actor.set_effect("brightness", -20.0, false)
	assert(actor.sprite.material == Actor._shared_brightness_material() and is_equal_approx(actor.sprite.self_modulate.a, 0.5) and is_equal_approx(actor.sprite.self_modulate.r, 0.4))
	actor.set_effect("color", 25.0, false)
	assert(actor.sprite.material is ShaderMaterial and actor.sprite.material != Actor._shared_brightness_material() and is_equal_approx(actor.sprite.self_modulate.a, 1.0))
	assert(is_equal_approx(actor.sprite.material.get_shader_parameter("ghost"), 50.0))
	actor.set_effect("color", 0.0, false)
	assert(actor.sprite.material == Actor._shared_brightness_material() and is_equal_approx(actor.sprite.self_modulate.a, 0.5))
	actor.set_effect("brightness", -100.0, false)
	assert(actor.sprite.material == null and is_equal_approx(actor.sprite.self_modulate.r, 0.0) and is_equal_approx(actor.sprite.self_modulate.a, 0.5))
	actor.set_effect("brightness", 0.0, false)
	assert(actor.sprite.material == null and is_equal_approx(actor.sprite.self_modulate.a, 0.5))
	# Verify ghost==100 drops material and skips invisible pen stamps.
	actor.set_effect("ghost", 100.0, false)
	assert(actor.sprite.material == null and is_equal_approx(actor.sprite.self_modulate.a, 0.0))
	pen.stamp(actor)
	assert(pen.pending.is_empty())
	actor.set_effect("ghost", 50.0, false)
	# Verify consecutive stroke + ghost + color/brightness + unshaded stamps merge into 1 CanvasItem,
	# and a geometric warp shader stamp splits draw order into a separate CanvasItem.
	pen.stroke(Vector2(0, 0), Vector2(10, 0), 2.0, Color.RED)
	pen.stamp(actor)
	assert(pen.pending.size() == 2 and pen.pending[1][0] == 1 and pen.pending[1][8].is_empty() and is_equal_approx(pen.pending[1][7], 0.5))
	actor.set_effect("brightness", 10.0, false)
	actor.set_effect("color", 25.0, false)
	pen.stamp(actor)
	assert(pen.pending.size() == 3 and not pen.pending[2][8].is_empty())
	actor.clear_effects()
	assert(actor.sprite.material == null and is_equal_approx(actor.sprite.self_modulate.a, 1.0))
	pen.stamp(actor)
	pen._build_draw_list()
	assert(pen.active_items.size() == 1 and pen.shader_pool.is_empty())
	assert(pen.atlas_entries.size() == 1 and pen.param_count == 3)
	pen._release_active_items()
	assert(pen.active_items.is_empty() and pen.item_pool.size() == 1)
	# Now verify geometric warp effect splits the batch and preserves draw order.
	pen.stroke(Vector2(0, 0), Vector2(10, 0), 2.0, Color.BLUE)
	actor.set_effect("whirl", 30.0, false)
	pen.stamp(actor)
	actor.clear_effects()
	pen.stamp(actor)
	pen._build_draw_list()
	assert(pen.active_items.size() == 3 and pen.shader_pool.size() == 1)
	pen._release_active_items()
	assert(pen.active_items.is_empty() and pen.item_pool.size() == 3)
	pen._exit_tree()
	quit()
`);
  godot(out, '--import');
  godot(out, '--script', 'res://pen_pool_test.gd');
});

test('costume library keeps entries lazy with bounded LRU cache and exact metadata', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-lazy-assets-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'project');
  await writeProject(out, await compile(await demo()));
  const tres = await fs.readFile(path.join(out, 'actors/actor_arrow/actor_arrow_assets.tres'), 'utf8');
  assert.doesNotMatch(tres, /type="Texture2D" path=/);
  assert.match(tres, /texture_paths = PackedStringArray/);
  assert.match(tres, /res:\/\/actors\/actor_arrow\/assets\//);
  const scene = await fs.readFile(path.join(out, 'actors/actor_arrow/actor_arrow.tscn'), 'utf8');
  assert.match(scene, /type="Node2D"/);
  assert.match(scene, /\[node name="Sprite" type="Sprite2D" parent="\."\]/);
  assert.doesNotMatch(scene, /\[node name="(?:Pen|Audio|Speech|Collision)"/);
  await fs.writeFile(path.join(out, 'lazy_test.gd'), `extends SceneTree
func _initialize():
	var lib = load("res://actors/actor_arrow/actor_arrow_assets.tres")
	var entries: Array = lib.costume_entries()
	assert(entries.size() == 1 and entries[0][0] == null)
	assert(lib._texture_cache.is_empty())
	var tex = lib.load_texture(0)
	assert(tex is Texture2D and lib._texture_cache.size() == 1)
	# Verify eager compatibility API still returns Texture2D.
	var eager: Array = lib.costumes()
	assert(eager[0][0] is Texture2D)
	# Verify LRU eviction obeys MAX_TEXTURE_CACHE.
	var img := Image.create_empty(2, 2, false, Image.FORMAT_RGBA8)
	var dummy := ImageTexture.create_from_image(img)
	var total: int = lib.MAX_TEXTURE_CACHE + 10
	for i in total:
		lib._texture_cache[1000 + i] = dummy
		lib._touch(lib._texture_order, lib._texture_cache, 1000 + i, lib.MAX_TEXTURE_CACHE)
	assert(lib._texture_cache.size() == lib.MAX_TEXTURE_CACHE)
	quit()
`);
  godot(out, '--import');
  godot(out, '--script', 'res://lazy_test.gd');
});
