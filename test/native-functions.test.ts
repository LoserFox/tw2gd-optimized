import { fileURLToPath } from 'node:url';
import {degreeFractions,foldDegrees} from '../src/native-functions.ts';
import {namespaceMath} from '../src/readability.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {prepare,emit,writeProject} from '../src/compiler.ts';
import {edit,demo} from './helpers.ts';
import {godot,replay} from '../src/lab/godot.ts';
import {spawnSync} from 'node:child_process';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
test('function candidates retain actual counterexamples and reviewer comments',async t=>{
 const source=await prepare(await edit((b,p)=>{
   p.targets[0].lists={mixed:['mixed',['1','ABC']]};
   const fixtures=[
     ['round','operator_round',{NUM:[1,[4,'-1.5']]},{}],
     ['length','operator_length',{STRING:[1,[10,'😀']]},{}],
     ['sin','operator_mathop',{NUM:[1,[4,'90']]},{OPERATOR:['sin',null]}],
     ['mod','operator_mod',{NUM1:[1,[4,'-5']],NUM2:[1,[4,'3']]},{}],
     ['find','data_itemnumoflist',{ITEM:[1,[4,'1']]},{LIST:['mixed','mixed']}],
     ['contains','data_listcontainsitem',{ITEM:[1,[10,'abc']]},{LIST:['mixed','mixed']}]
   ];
   let previous='check';
   for(const [name,opcode,inputs,fields] of fixtures as [string, string, any, any][]){
     const id='set_'+name,expr='expr_'+name;
     p.targets[0].variables[name]=[name,0];
     b[previous].next=id;
     b[id]={...b.init,parent:previous,next:null,fields:{VARIABLE:[name,name]},inputs:{VALUE:[3,expr,[10,'0']]}};
     b[expr]={opcode,parent:id,next:null,inputs,fields,shadow:false,topLevel:false};
     previous=id;
   }
 }));
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-function-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const probe=await emit(source,{operatorMode:'off',functionMode:'probe'});
 await writeProject(dir+'/probe',probe);godot(dir+'/probe','--import');
 const log=godot(dir+'/probe','--fixed-fps','30','--quit-after','25','--','--trace');
 await fs.writeFile(dir+'/probe.log',log);
 const extracted=spawnSync(process.execPath,[path.join(__dirname,'../scripts/operator-profile.ts'),dir+'/probe/operator-sites.json',dir+'/profile.json',dir+'/probe.log'],{encoding:'utf8'});
 assert.equal(extracted.status,0,extracted.stderr);
 const profile=JSON.parse(await fs.readFile(dir+'/profile.json','utf8'));
 const examples=(Object.values(profile.sites) as any[]).map(x=>x.example).filter(Boolean);
 const rounding=examples.find(x=>x.operation==='round');
 assert.deepEqual(rounding.input[0],{type:'float',value:-1.5});
 assert.equal(rounding.expected.value,-1);assert.equal(rounding.actual.value,-2);
 const unicode=examples.find(x=>x.operation==='length');
 assert.equal(unicode.expected.value,2);assert.equal(unicode.actual.value,1);
 const modulo=examples.find(x=>x.operation==='mod');
 assert.equal(modulo.expected.value,1);assert.equal(modulo.actual.value,-2);
 const find=examples.find(x=>x.operation==='list_index');assert.equal(find.expected.value,1);assert.equal(find.actual.value,0);
 const contains=examples.find(x=>x.operation==='list_has');assert.equal(contains.expected.value,true);assert.equal(contains.actual.value,false);
 const trial=await emit(source,{operatorMode:'off',functionMode:'trial',operatorProfile:profile});
 assert.match(trial.files.get('actors/actor_arrow/actor_arrow.gd'),/sin\(PI \/ 2\.0\)/);
 assert.match(trial.files.get('actors/actor_arrow/actor_arrow.gd'),/foldDegrees: constant mathematical angle/);
 const unfolded=await emit(source,{operatorMode:'off',functionMode:'trial',operatorProfile:profile,readability:{foldDegrees:false}});
 assert.match(unfolded.files.get('actors/actor_arrow/actor_arrow.gd'),/sin\(deg_to_rad\(90\.0\)\)/);
 assert.match(trial.files.get('actors/actor_arrow/actor_arrow.gd'),/Scratch semantics: sMath\.round_value.*\[TW-/);
 const review=JSON.parse(trial.files.get('operator-review.json'));
 assert.ok(review.review.some(r=>r.example?.operation==='round'));
 assert.ok(review.review.some(r=>r.example?.operation==='length'));
 assert.match(trial.files.get('operator-review.md'),/Human decision/);
 assert.ok(review.review.every(r=>r.file&&r.line));
 const reviewedRound=review.review.find(r=>r.example?.operation==='round');
 const decisions={[reviewedRound.reviewId]:{decision:'native',reason:'Test explicit human acceptance of a known rounding deviation'}};
 await assert.rejects(emit(source,{operatorMode:'off',functionMode:'trial',operatorProfile:profile,operatorDecisions:decisions}),/allow-reviewed-deviations/);
 const reviewed=await emit(source,{operatorMode:'off',functionMode:'trial',operatorProfile:profile,operatorDecisions:decisions,allowReviewedDeviations:true});
 assert.match(reviewed.files.get('actors/actor_arrow/actor_arrow.gd'),/Explicit human-reviewed native deviation/);
 assert.match(reviewed.files.get('actors/actor_arrow/actor_arrow.gd'),/roundf\(-1\.5\)/);

 const baseline=await emit(source);
 await writeProject(dir+'/baseline',baseline);await writeProject(dir+'/trial',trial);
 assert.deepEqual(replay(dir+'/trial',25),replay(dir+'/baseline',25));
});
test('a replay can inject the Scratch sensing wall clock without changing live behavior',async t=>{
 const source=await prepare(await edit((b,p)=>{
   p.targets[0].variables.clock_days=['clock days',0];
   b.check.next='save_clock';
   b.save_clock={...b.init,parent:'check',next:null,fields:{VARIABLE:['clock days','clock_days']},inputs:{VALUE:[3,'clock_reporter',[10,'0']]}};
   b.clock_reporter={opcode:'sensing_dayssince2000',parent:'save_clock',next:null,inputs:{},fields:{},shadow:false,topLevel:false};
 }));
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-clock-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 await writeProject(dir+'/project',await emit(source));godot(dir+'/project','--import');
 const run=()=>godot(dir+'/project','--fixed-fps','30','--quit-after','24','--','--trace','--clock-epoch-ms=1800000000000').split('\n').filter(l=>l.startsWith('TW2GD ')).map(l=>JSON.parse(l.slice(6)));
 const a=run(),b=run();assert.deepEqual(a,b);
 assert.ok(a.at(-1)[1][0].variables.clock_days>9800);
});
test('canonical degree folding is bit-equal to the installed Godot conversion',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-degrees-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.writeFile(root+'/project.godot','config_version=5\n');
 const angles=[...degreeFractions.keys(),...Array.from(degreeFractions.keys(),x=>-x)];
 const rows=angles.map(x=>`    [${Object.is(x,-0)?'-0.0':x+'.0'}, ${foldDegrees({opcode:'constant',inputs:{value:x}})}],`);
 await fs.writeFile(root+'/test.gd',`extends SceneTree
func _initialize():
    var cases = [
${rows.join('\n')}
    ]
    for c in cases:
        if not is_same(deg_to_rad(c[0]),c[1]) or (c[1]==0.0 and not is_same(1.0/deg_to_rad(c[0]),1.0/c[1])):
            push_error("Angle fold mismatch: "+str(c))
            quit(1)
            return
    quit()
`);
 godot(root,'--script','res://test.gd');
});
test('Scratch headings and mathematical angles are separate from Godot Y-down coordinates',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-heading-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await writeProject(root+'/p',await emit(await prepare(await demo())));
 const text=`extends SceneTree
const Actor=preload("res://compat/actor.gd")
class Clock extends Node:
    var stage_width=480
    var stage_height=360
    var renderer_semantics=false
    var renderer_fencing=false
    func mark_redraw(_force=false): pass
func _initialize():
    var clock=Clock.new()
    root.add_child(clock)
    var stage=Actor.new()
    clock.add_child(stage)
    stage.setup(0,0,90,100,"all around",true,[],0)
    var sprite=Actor.new()
    clock.add_child(sprite)
    sprite.setup(0,0,90,100,"all around",true,[],0)
    var cases=[[0.0,0.0,10.0,-90.0],[90.0,10.0,0.0,0.0],[180.0,0.0,-10.0,90.0],[-90.0,-10.0,0.0,-180.0]]
    for c in cases:
        sprite.set_xy(0,0)
        sprite.turn_to(c[0])
        sprite.move_steps(10.0)
        sprite.refresh()
        if not is_equal_approx(sprite.scratch_x,c[1]) or not is_equal_approx(sprite.scratch_y,c[2]) or not sprite.position.is_equal_approx(Vector2(240+c[1],180-c[2])) or not is_equal_approx(sprite.rotation_degrees,c[3]):
            push_error("Heading mismatch "+str(c))
            quit(1)
            return
    quit()
`;
 await fs.writeFile(root+'/p/test_heading.gd',text);
 godot(root+'/p','--script','res://test_heading.gd');
});
test('sMath is a standalone pure compatibility class and emitted calls are namespaced',async t=>{
 assert.equal(namespaceMath('    x = scratch_add(number(v), "number(1)") # scratch_add(1,2)'), '    x = sMath.add(sMath.number(v), "number(1)") # scratch_add(1,2)');
 const source=await prepare(await edit(b=>{b.init.inputs.VALUE=[1,[10,'hello']];}));
 const modern=await emit(source),legacy=await emit(source,{readability:{sMathClass:false}});
 assert.ok(modern.files.has('compat/s_math.gd'));
 assert.match(modern.files.get('actors/actor_arrow/actor_arrow.gd'),/sMath\./);
 assert.doesNotMatch(legacy.files.get('actors/actor_arrow/actor_arrow.gd'),/sMath\./);
 // Purely finite-numeric projects should statically eliminate sMath arithmetic/comparison calls.
 const pureDemo=await emit(await prepare(await demo()));
 assert.doesNotMatch(pureDemo.files.get('actors/actor_arrow/actor_arrow.gd'),/sMath\.(add|subtract|multiply|divide|greater|less|equal|number)\(/);
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-smath-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await writeProject(root+'/modern',modern);await writeProject(root+'/legacy',legacy);
 await fs.writeFile(root+'/modern/test_smath.gd',`extends SceneTree
const sMath=preload("res://compat/s_math.gd")
func _initialize():
    assert(sMath.add("1",2)==3.0)
    assert(sMath.equal("1",1.0))
    assert(sMath.round_value(-1.5)==-1.0)
    assert(sMath.mod(-5.0,3.0)==1.0)
    assert(sMath.sin_deg(90.0)==1.0)
    assert(sMath.cos_deg(180.0)==-1.0)
    assert(is_nan(sMath.asin_deg(2.0)))
    quit()
`);
 godot(root+'/modern','--script','res://test_smath.gd');
 assert.deepEqual(replay(root+'/modern',25),replay(root+'/legacy',25));
});
