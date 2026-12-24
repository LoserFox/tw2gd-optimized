import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {prepare,emit,writeProject} from '../src/compiler.ts';
import {edit} from './helpers.ts';
import {godot} from '../src/lab/godot.ts';
test('named Godot signals enqueue in Scratch order and project InputMap retains deterministic replay',async t=>{
 const source=await prepare(await edit((b,p)=>{
   p.targets[0].broadcasts={hello:'Hello'};
   p.targets[0].variables.message=['message','Hello'];
   b.init.next='send';
   b.send={opcode:'event_broadcastandwait',parent:'init',next:'send_dynamic',inputs:{BROADCAST_INPUT:[1,[11,'HELLO','hello']]},fields:{},shadow:false,topLevel:false};
   b.send_dynamic={...b.send,opcode:'event_broadcast',parent:'send',next:'loop',inputs:{BROADCAST_INPUT:[3,[12,'message','message'],[11,'Hello','hello']]}};
   b.loop.parent='send_dynamic';
   b.recv={opcode:'event_whenbroadcastreceived',parent:null,next:'recv_set',inputs:{},fields:{BROADCAST_OPTION:['Hello','hello']},shadow:false,topLevel:true,x:50,y:400};
   b.recv_set={...b.inc,parent:'recv',next:null,inputs:{VALUE:[1,[4,'5']]}};
   b.key={opcode:'event_whenkeypressed',parent:null,next:'key_set',inputs:{},fields:{KEY_OPTION:['z',null]},shadow:false,topLevel:true,x:50,y:500};
   b.key_set={...b.inc,parent:'key',next:null,inputs:{VALUE:[1,[4,'9']]}};
   b.gt={...b.gt,opcode:'sensing_keypressed',inputs:{KEY_OPTION:[1,[10,'z']]}};
 }));
 const modern=await emit(source),baseline=await emit(source,{readability:{signalBroadcasts:false,nativeInputMap:false}});
 assert.deepEqual(modern.ir.errors,[]);
 const bus=modern.files.get('compat/events.gd'),actor=modern.files.get('actors/actor_arrow/actor_arrow.gd');
 assert.match(bus,/signal message_hello\(jobs: Array\)/);
 assert.match(bus,/message_hello.connect\(Callable\(scheduler, "_dispatch_broadcast"\)/);
 assert.match(actor,/clock.events.message_hello.emit\(jobs_/);
 assert.match(actor,/clock.events.send\(/);
 assert.match(actor,/clock.action_pressed\("scratch_key_z", "z"\)/);
 assert.match(modern.files.get('project.godot'),/\[input\][\s\S]*scratch_key_z=/);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw-native-integration-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 for(const [name,p] of [['modern',modern],['baseline',baseline]]){await writeProject(dir+'/'+name,p);godot(dir+'/'+name,'--import');}
 await fs.writeFile(dir+'/input.json',JSON.stringify([[5,'key','z',true],[23,'key','z',false]]));
 const events=name=>godot(dir+'/'+name,'--fixed-fps','30','--quit-after','27','--','--trace-behavior','--replay-input='+dir+'/input.json').split('\n').filter(l=>l.startsWith('TW2GD_BEHAVIOR ')).map(l=>JSON.parse(l.slice(15)));
 assert.deepEqual(events('modern'),events('baseline'));
 await fs.writeFile(dir+'/modern/test_input_map.gd',`extends SceneTree
func _initialize():
    assert(InputMap.has_action("scratch_key_z"))
    var bindings=InputMap.action_get_events("scratch_key_z")
    assert(bindings.size()==1 and bindings[0] is InputEventKey and bindings[0].keycode==KEY_Z)
    Input.action_press("scratch_key_z")
    assert(Input.is_action_pressed("scratch_key_z"))
    Input.action_release("scratch_key_z")
    quit()
`);
 godot(dir+'/modern','--script','res://test_input_map.gd');
});
test('editor asset resource keeps double precision center and texture metadata',async t=>{
 const x=1988.5195195195201,y=2047.4054054054054;
 const source=await prepare(await edit((b,p)=>{const c=p.targets[1].costumes[0];c.rotationCenterX=x;c.rotationCenterY=y;c.bitmapResolution=2;}));
 const project=await emit(source);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-resource-precision-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 await writeProject(dir+'/p',project);godot(dir+'/p','--import');
 const bits=n=>{const b=Buffer.alloc(8);b.writeDoubleLE(n);return b.toString('hex');};
 await fs.writeFile(dir+'/p/test_resource.gd',`extends SceneTree
const sMath=preload("res://compat/s_math.gd")
func _initialize():
    var resource=load("res://actors/actor_arrow/actor_arrow_assets.tres")
    var costume=resource.costumes()[0]
    assert(costume[0] is Texture2D)
    assert(is_same(costume[1],sMath.exact_float("${bits(x)}")))
    assert(is_same(costume[2],sMath.exact_float("${bits(y)}")))
    assert(costume[3]==2.0 and costume[4]=="default" and costume[5])
    resource.center_x[0]=123.25
    assert(resource.costumes()[0][1]==123.25)
    quit()
`);
 godot(dir+'/p','--script','res://test_resource.gd');
});
