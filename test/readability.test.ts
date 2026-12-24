import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {prepare,emit,writeProject} from '../src/compiler.ts';
import {keys,parseReadability,resolveReadability,wrapLines} from '../src/readability.ts';
import {demo,edit} from './helpers.ts';
import {replay} from '../src/lab/godot.ts';
test('readability switches are independent, composable and validated',()=>{
  assert.deepEqual(parseReadability(['--compact']),resolveReadability(false));
  assert.deepEqual(parseReadability(['--readable']),resolveReadability(true));
  const options=parseReadability(['--readability=splitAssets,sourceMap','--readable-mathHelpers','--no-readable-sourceMap']);
  assert.deepEqual(keys.filter(k=>options[k]),['splitAssets','mathHelpers']);
  assert.throws(()=>parseReadability(['--readability=madeUp']),/Unknown/);
  assert.throws(()=>resolveReadability({sourceMap:42}),/Invalid/);
  const line='    f("This literal, with escaped \\"quote\\" and brackets [()] must not split", number(a), number(b), number(c), number(d))';
  const formatted=wrapLines([line],90).lines;
  assert.equal(formatted.length,2);
  assert.ok(formatted[0].includes('must not split"'));
});
test('readable asset tables, source map, and context-free proof preserve observed behavior',async t=>{
  // Two hats force the native scheduler; the movement procedure is
  // synchronous and does not consume or manipulate a thread context.
  const source=await prepare(await edit(b=>{b.another={...b.start,next:null};}));
  const before=JSON.stringify(source.ir);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-readable-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const legacy=await emit(source,{readability:false});
  const readable=await emit(source,{readability:true});
  assert.deepEqual(legacy.ir.errors,[]);
  assert.deepEqual(readable.ir.errors,[]);
  const old=legacy.files.get('actors/actor_arrow/actor_arrow.gd'),pretty=readable.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(old,/func proc_advance\(_ctx,/);
  assert.match(pretty,/func proc_advance\(arg_distance:/);
  assert.match(pretty,/scratch_assets\.costume_entries\(\)/);
  assert.ok(readable.files.has('actors/actor_arrow/actor_arrow_assets.tres'));
  const scriptAssets=await emit(source,{readability:{nativeAssetResources:false}});
  assert.match(scriptAssets.files.get('actors/actor_arrow/actor_arrow.gd'),/Assets\.costumes\(\)/);
  assert.ok(!legacy.files.has('source-map.json'));
  const map=JSON.parse(readable.files.get('source-map.json'));
  for(const actor of map.actors){
    const lines=readable.files.get(actor.file).split('\n');
    for(const f of actor.functions)assert.ok(lines[f.line-1].startsWith('func '+f.name+'('));
  }
  for(const [name,project] of [['legacy',legacy],['readable',readable]] as [string, any][])await writeProject(path.join(root,name),project);
  assert.deepEqual(replay(path.join(root,'readable'),24),replay(path.join(root,'legacy'),24));
  assert.equal(JSON.stringify(source.ir),before);
});
test('maintainable aliases, numeric coercion at the call boundary and void commands',async t=>{
  const source=await prepare(await edit(b=>{
    b.check.next='again';
    b.again={...b.call,parent:'check',inputs:{arg:[1,[10,'hello']]}};
  }));
  const p=source.ir.targets[1].procedures[0];
  const target=source.ir.targets[1].name;
  const result=await emit(source,{names:{targets:{[target]:{procedures:{[p.variant]:{name:'advance_player',args:['distance']}}}}}});
  const script=result.files.get('actors/actor_arrow/actor_arrow.gd');
  assert.match(script,/func advance_player\(distance: float\) -> void:/);
  assert.match(script,/advance_player\(sMath\.number\("hello"\)\)/);
  assert.match(script,/set_x\(scratch_x \+ distance\)/);
  await assert.rejects(emit(source,{names:{targets:{[target]:{procedures:{[p.variant]:'position'}}}}}),/reserved naming alias/);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-alias-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await writeProject(path.join(root,'readable'),result);
  await writeProject(path.join(root,'compact'),await emit(source,{readability:false}));
  assert.deepEqual(replay(path.join(root,'readable'),25),replay(path.join(root,'compact'),25));
});
