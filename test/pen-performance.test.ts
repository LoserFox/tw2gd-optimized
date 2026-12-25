import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {prepare, emit, writeProject} from '../src/compiler.ts';
import {godot} from '../src/lab/godot.ts';
import {demo} from './helpers.ts';
import Zip from '@turbowarp/jszip';
import {crc32, deflateSync} from 'node:zlib';

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])) >>> 0);
  return Buffer.concat([head, data, crc]);
}

function flatPng(width, height, paint) {
  const rgba = Buffer.alloc(width * height * 4);
  paint((x, y, color) => {
    const at = (y * width + x) * 4;
    rgba[at] = color[0]; rgba[at + 1] = color[1]; rgba[at + 2] = color[2]; rgba[at + 3] = color[3];
  });
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('reuse pure coordinate math within a move and preserve independent random draws', async () => {
  const source = await prepare(await demo());
  const script = source.ir.targets[1].scripts[0];
  const constant = value => ({opcode:'constant', inputs:{value}});
  const sine = value => ({opcode:'op.sin', inputs:{value}});
  const pair = x => ({opcode:'motion.setXY', inputs:{x,y:structuredClone(x)}});
  const random = {opcode:'op.random',inputs:{low:constant(0),high:constant(90),useInts:true,useFloats:false}};
  script.body = [pair(sine(constant(30))),pair(sine(random)),pair(sine(constant(45)))];
  const normal = await emit(source);
  const fast = await emit(source,{vsync:false});
  const code = fast.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(code,/set_xy\(move_sin, move_sin\)/);
  assert.match(code,/set_xy\(move_sin_2, move_sin_2\)/);
  assert.equal(code.match(/(?:scratch_random|clock\.random_unit)\(/g)?.length,2);
  assert.doesNotMatch(normal.files.get('project.godot'),/vsync_mode=0/);
  assert.match(fast.files.get('project.godot'),/window\/vsync\/vsync_mode=0/);
  assert.equal(fast.files.get('project.godot').match(/physics_ticks_per_second=\d+/)[0],
    normal.files.get('project.godot').match(/physics_ticks_per_second=\d+/)[0]);
});

test('group literal color tests across flag stores only, preserve key conditions and writes', async () => {
  const source = await prepare(await demo());
  const target = source.ir.targets[1];
  const body = target.scripts[0].body;
  const constant = value => ({opcode:'constant', inputs:{value}});
  const check = (color, key = false) => {
    const left = {opcode:'sensing.touchingColor', inputs:{color:constant(color)}};
    const right = {opcode:'keyboard.pressed', inputs:{key:constant('left arrow')}};
    return {opcode:'control.if', inputs:{
      condition:key ? {opcode:'op.and', inputs:{left,right}} : left,
      whenTrue:{blocks:[structuredClone(body[0])]}, whenFalse:{blocks:[]}
    }};
  };
  const stamp = {opcode:'pen.stamp', inputs:{}};
  const pair = [check([255,255,255]), check([0,255,255],true)];
  const costume = {opcode:'looks.switchCostume',inputs:{costume:constant(target.costumes[0].name)}};
  target.scripts[0].body = [costume, ...pair, stamp, check([255,0,0])];
  const output = await emit(source);
  const script = output.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(script,/switch_costume\("default", 0\)/);
  assert.match(script,/hits_colors\[1\] and .*action_pressed/);
  assert.equal(script.match(/Collision\.touching_colors\(/g)?.length,1);
  assert.equal(script.match(/Collision\.touching_color\(/g)?.length,1);
  assert.match(output.files.get('project.godot'),/limit_catch_up=true/);
  pair[0].inputs.whenTrue.blocks.push(stamp);
  const unsafe = await emit(source);
  assert.doesNotMatch(unsafe.files.get('actors/actor_arrow/actor_arrow.gd'),/touching_colors/);
});

test('one patch handles quantized duplicate colors, costume names and pen state survive reuse', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-pen-fast-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const out = path.join(dir,'game');
  await writeProject(out, await emit(await prepare(await demo())));
  await fs.writeFile(path.join(out,'batch.gd'),`
extends SceneTree
const Actor = preload("res://compat/actor.gd")
const Collision = preload("res://compat/collision.gd")
class Patch extends RefCounted:
  const PATCH_SIZE := 64
  var patch_cache_origin := Vector2i.ZERO
  var surface := true
  var has_ink := false
  var headless := false
  var calls := 0
  func render_scene_patch(own, _candidates):
    calls += 1
    patch_cache_origin = Vector2i(own.position)
    var image = Image.create_empty(64,64,false,Image.FORMAT_RGBA8)
    image.fill(Color.RED)
    # Snapping may expand the hitbox by one pixel on either side.
    var center = Vector2i(240,180) - patch_cache_origin
    image.set_pixelv(center,Color.BLUE)
    image.set_pixelv(center - Vector2i(3,3),Color.GREEN)
    return image.get_data()
class Clock extends Node:
  var stage_width := 480
  var stage_height := 360
  var high_quality := false
  var renderer_semantics := false
  var actors := []
  var pen := Patch.new()
  func mark_redraw(_force=false): pass
func _initialize():
  var c = Clock.new()
  root.add_child(c)
  var stage = Actor.new()
  c.add_child(stage)
  stage.setup(0,0,90,100,"all around",false,[],0)
  var a = Actor.new()
  c.add_child(a)
  c.actors = [stage,a]
  var img = Image.create_empty(6,6,false,Image.FORMAT_RGBA8)
  img.fill(Color.WHITE)
  img.set_pixel(0,0,Color.TRANSPARENT)
  var tex = ImageTexture.create_from_image(img)
  var costumes = []
  for label in ["first","2","2","next costume"]:
    costumes.append([tex,3.0,3.0,1.0,label,false])
  a.setup(0,0,90,100,"all around",true,costumes,0)
  var hits = Collision.touching_colors(a,["#ff0000","#00ff00","#0000ff","#f80100"])
  var indices = []
  a.switch_costume("2")
  indices.append(a.costume)
  a.switch_costume("next costume")
  indices.append(a.costume)
  a.switch_costume(1.0)
  indices.append(a.costume)
  a.outfits = [costumes[1],costumes[0]]
  a.switch_costume("first",0)
  indices.append(a.costume)
  a.pen_color("#ffbf00")
  var old = [a.pen_ink,a.pen_params.duplicate(),a.pen_shade]
  a.pen_param("transparency",80)
  a.pen_color("#00ffff")
  a.pen_color("#ffbf00")
  print("RESULT ",JSON.stringify([hits,c.pen.calls,indices,old == [a.pen_ink,a.pen_params,a.pen_shade]]))
  quit()
`);
  godot(out,'--import');
  const log = godot(out,'--script','res://batch.gd');
  assert.deepEqual(JSON.parse(log.split('\n').find(l=>l.startsWith('RESULT ')).slice(7)),
    [[true,false,true,true],1,[1,3,0,1],true]);
});

test('hoists pure loop-invariant math before a synchronous repeat loop', async () => {
  const source = await prepare(await demo());
  const target = source.ir.targets[1];
  target.vars.push({id:'local_x', name:'local x', type:'', scope:'sprite', value:0});
  const constant = value => ({opcode:'constant', inputs:{value}});
  const read = () => ({opcode:'var.get', inputs:{variable:target.vars[0]}});
  const sine = () => ({opcode:'op.sin', inputs:{value:read()}});
  const pair = () => ({opcode:'motion.setXY', inputs:{x:sine(), y:sine()}});
  target.scripts[0].body = [{opcode:'control.repeat', inputs:{times:constant(4), do:{blocks:[pair()]}}}];
  const code = (await emit(source)).files.get('actors/actor_arrow/actor_arrow.gd');
  const hoist = code.indexOf('var hoist_sin');
  const loop = code.indexOf('for _i1 in range(4):');
  assert.ok(hoist >= 0 && hoist < loop, code);
  assert.equal(code.match(/var hoist_sin/g)?.length, 1);
  assert.match(code.slice(loop), /set_xy\(hoist_sin, hoist_sin\)/);
});

test('keeps loop math in place when the loop rewrites one of its inputs', async () => {
  const source = await prepare(await demo());
  const target = source.ir.targets[1];
  target.vars.push({id:'local_x', name:'local x', type:'', scope:'sprite', value:0});
  const constant = value => ({opcode:'constant', inputs:{value}});
  const read = () => ({opcode:'var.get', inputs:{variable:target.vars[0]}});
  const sine = () => ({opcode:'op.sin', inputs:{value:read()}});
  const pair = () => ({opcode:'motion.setXY', inputs:{x:sine(), y:sine()}});
  const write = {opcode:'var.set', inputs:{variable:target.vars[0], value:constant(1)}};
  target.scripts[0].body = [{opcode:'control.repeat', inputs:{times:constant(4), do:{blocks:[write, pair()]}}}];
  const code = (await emit(source)).files.get('actors/actor_arrow/actor_arrow.gd');
  assert.doesNotMatch(code, /var hoist_/);
});

test('trim textures round-trip through the asset resource with a logical size', async () => {
  const zip = await Zip.loadAsync(await demo());
  const project = JSON.parse(await zip.file('project.json').async('string'));
  const costume = project.targets[1].costumes[0];
  const art = flatPng(1024, 1024, (set) => {
    for (let y = 400; y < 432; y++) for (let x = 500; x < 532; x++) set(x, y, [255, 0, 0, 255]);
    set(0, 0, [0, 0, 0, 1]);
  });
  zip.file('trim-source.png', art);
  costume.md5ext = 'trim-source.png';
  costume.assetId = 'trim-source';
  costume.dataFormat = 'png';
  zip.file('project.json', JSON.stringify(project));

  const source = await prepare(await zip.generateAsync({type: 'nodebuffer'}));
  const output = await emit(source, {trimTextures: 2});
  const tres = output.files.get('actors/actor_arrow/actor_arrow_assets.tres');
  const pages = /sparse_pages = \{(.*)\}/.exec(tres);
  assert.ok(pages, tres);
  const entry = JSON.parse('[' + /0: \[([^\]]*)\]/.exec(pages[1])[1] + ']');
  assert.deepEqual(entry.slice(1, 4), [1024, 1024, 33]);
  assert.deepEqual(entry.slice(5, 10), [500, 400, 32, 32, 1]);
});
