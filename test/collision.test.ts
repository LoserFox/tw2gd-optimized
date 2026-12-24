import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {compile,writeProject} from '../src/compiler.ts';
import {demo} from './helpers.ts';
import {godot} from '../src/lab/godot.ts';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
test('native bitmap alpha and color sensing match pinned Scratch renderer CPU oracle',async t=>{
  const fixture=JSON.parse(await fs.readFile(path.join(__dirname,'fixtures/collision-cpu.json'),'utf8'));
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-collision-'));t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const out=path.join(temp,'project');await writeProject(out,await compile(await demo()));
  await fs.writeFile(path.join(out,'collision-cpu.json'),JSON.stringify(fixture));
  await fs.writeFile(path.join(out,'collision-test.gd'),`
extends SceneTree
const Actor = preload("res://compat/actor.gd")
const Collision = preload("res://compat/collision.gd")
class Clock extends Node:
  var stage_width:=480
  var stage_height:=360
  var high_quality:=false
  var renderer_semantics:=false
  var renderer_fencing:=true
  var mouse_scratch:=Vector2.ZERO
  var actors: Array=[]
  var pen=null
  func mark_redraw(_force=false): pass
func _initialize():
  var clock=Clock.new()
  root.add_child(clock)
  var fixture=JSON.parse_string(FileAccess.get_file_as_string("res://collision-cpu.json"))
  var stage=Actor.new();clock.add_child(stage);stage.setup(0,0,90,100,"all around",false,[],0);clock.actors.append(stage)
  for i in fixture.pixels.size():
    var image=Image.create_from_data(10,10,false,Image.FORMAT_RGBA8,PackedByteArray(fixture.pixels[i]))
    var actor=Actor.new();clock.add_child(actor)
    actor.scratch_name=str(i)
    actor.setup(0,0,90,100,"all around",true,[[ImageTexture.create_from_image(image),5.0,5.0,1.0,"bitmap",false]],0)
    actor.z_index=i
    clock.actors.append(actor)
  var results=[]
  for c in fixture.cases:
    for i in c.parts.size():
      var v=c.parts[i];var actor=clock.actors[i+1]
      actor.set_xy(v.x,v.y);actor.heading=v.dir;actor.size_percent=v.size;actor.visible=v.visible
      for e in actor.effects: actor.effects[e]=v.effects.get(e,0.0)
    var actor=clock.actors[1]
    results.append([
      Collision.touching_object(actor,"1"),
      Collision.touching_color(actor,[0,0,255]),
      Collision.touching_color(actor,[255,255,255]),
      Collision.touching_color(actor,[0,255,0]),
      Collision.touching_color(actor,[0,0,255],[255,0,0]),
      Collision.touching_object(actor,"_edge_")
    ])
  print("TW2GD_COLLISION ",JSON.stringify(results))
  quit()
`);
  godot(out,'--import');
  const log=godot(out,'--script','res://collision-test.gd');
  const actual=JSON.parse(log.split('\n').find(l=>l.startsWith('TW2GD_COLLISION ')).slice('TW2GD_COLLISION '.length));
  const mismatches=fixture.cases.flatMap((c,i)=>c.expected.flatMap((v,k)=>v===actual[i][k]?[]:[{case:i,query:k,expected:v,actual:actual[i][k],parts:c.parts}]));
  assert.equal(mismatches.length,0,JSON.stringify(mismatches));
});

test('Pen strokes and stamps match the expanded pinned software-WebGL reference',async t=>{
  const fixture=JSON.parse(await fs.readFile(path.join(__dirname,'fixtures/pen-collision.json'),'utf8'));
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-pen-collision-'));t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const out=path.join(temp,'project');await writeProject(out,await compile(await demo()));
  await fs.writeFile(path.join(out,'pen-collision.json'),JSON.stringify(fixture));
  await fs.writeFile(path.join(out,'pen-test.gd'),`
extends SceneTree
const Actor = preload("res://compat/actor.gd")
const Collision = preload("res://compat/collision.gd")
const Pen = preload("res://compat/pen_canvas.gd")
class Clock extends Node:
  var stage_width:=480
  var stage_height:=360
  var high_quality:=false
  var renderer_semantics:=false
  var renderer_fencing:=true
  var mouse_scratch:=Vector2.ZERO
  var actors: Array=[]
  var pen=null
  func mark_redraw(_force=false): pass
func sprite(clock,w,h,color):
  var image=Image.create_empty(w,h,false,Image.FORMAT_RGBA8);image.fill(color)
  var actor=Actor.new();clock.add_child(actor)
  actor.setup(0,0,90,100,"all around",true,[[ImageTexture.create_from_image(image),w/2.0,h/2.0,1.0,"bitmap",false]],0)
  actor.z_index=clock.actors.size()
  clock.actors.append(actor)
  return actor
func _initialize():
  var clock=Clock.new()
  root.add_child(clock)
  var fixture=JSON.parse_string(FileAccess.get_file_as_string("res://pen-collision.json"))
  var stage=Actor.new();clock.add_child(stage);stage.setup(0,0,90,100,"all around",false,[],0);clock.actors.append(stage)
  var tester=sprite(clock,2,2,Color.BLUE)
  var stamp=sprite(clock,10,10,Color.GREEN);stamp.hide()
  var pen=Pen.new();pen.cpu_enabled=true;clock.pen=pen;clock.add_child(pen)
  # SceneTree._initialize runs before nodes are ready; initialize the CPU
  # image explicitly here, as the generated runtime does on its _ready.
  if not pen.cpu_ink:
    pen.cpu_ink=Image.create_empty(480,360,false,Image.FORMAT_RGBA8)
    pen.headless=true
  var results=[]
  for c in fixture.cases:
    pen.clear_ink()
    if c.get("stamp",false):
      stamp.show();stamp.refresh();pen.stamp(stamp);stamp.hide()
    elif c.get("stroke") != null:
      var s=c.stroke
      pen.stroke(Vector2(s.a[0],-s.a[1]),Vector2(s.b[0],-s.b[1]),s.size,Color(s.color[0],s.color[1],s.color[2],s.color[3]))
    tester.set_xy(c.x,c.y)
    var values=[]
    for color in fixture.colors:
      values.append(Collision.touching_color(tester,color))
    var grouped=Collision.touching_colors(tester,fixture.colors)
    if grouped != values: push_error("Batched and individual color queries disagree")
    results.append(values)
  print("TW2GD_COLLISION ",JSON.stringify(results))
  quit()
`);
  godot(out,'--import');
  const log=godot(out,'--script','res://pen-test.gd');
  const actual=JSON.parse(log.split('\n').find(l=>l.startsWith('TW2GD_COLLISION ')).slice('TW2GD_COLLISION '.length));
  const mismatches=fixture.cases.flatMap((c,i)=>c.expected.flatMap((v,k)=>v===actual[i][k]?[]:[{case:i,query:k,expected:v,actual:actual[i][k],input:c}]));
  assert.equal(mismatches.length,0,JSON.stringify(mismatches));
  t.diagnostic(`${fixture.cases.length*fixture.colors.length-mismatches.length}/${fixture.cases.length*fixture.colors.length} reference results match; ${mismatches.length} tracked differences`);
});
