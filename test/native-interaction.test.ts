import Thread from 'scratch-vm/src/engine/thread.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { edit } from './helpers.ts';
import { compile,writeProject } from '../src/compiler.ts';
import { load } from '../src/frontend.ts';
import { godot } from '../src/lab/godot.ts';

test('ask/answer uses real queued input; monitor visibility and value follow script',async t=>{
  const buffer=await edit((blocks,p)=>{
    const hat=blocks.start;
    for(const k of Object.keys(blocks))delete blocks[k];
    function node(opcode,parent,next,inputs={},fields={}){
      return {opcode,parent,next,inputs,fields,shadow:false,topLevel:false};
    }
    blocks.start={...hat,next:'show'};
    blocks.show=node('data_showvariable','start','set',{}, {VARIABLE:['score','score-id']});
    blocks.set=node('data_setvariableto','show','ask',{VALUE:[1,[4,'42']]},{VARIABLE:['score','score-id']});
    blocks.ask=node('sensing_askandwait','set','say',{QUESTION:[1,[10,'What?']]});
    blocks.say=node('looks_say','ask','hide',{MESSAGE:[2,'answer']});
    blocks.answer=node('sensing_answer','say',null);
    blocks.hide=node('data_hidevariable','say',null,{}, {VARIABLE:['score','score-id']});
    p.monitors=[{id:'score-id',mode:'default',opcode:'data_variable',params:{VARIABLE:'score'},spriteName:null,value:0,width:0,height:0,x:5,y:5,visible:false,sliderMin:0,sliderMax:100,isDiscrete:true}];
  });
  const {vm}=await load(buffer);
  const rt=vm.runtime, expected=[];
  try{
    rt.on('SAY',(_t,_k,text)=>expected.push(String(text)));
    rt.updateCurrentMSecs=()=>{rt.currentMSecs=0;};
    vm.greenFlag(); rt._step();
    rt.emit('ANSWER','chosen answer');
    for(let i=0;i<8;i++){await new Promise(resolve=>setImmediate(resolve));rt._step();}
    assert.deepEqual(expected,['What?','','chosen answer']);
  }finally{vm.quit();}
  const result=await compile(buffer);assert.deepEqual(result.ir.errors,[]);
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-interaction-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const out=path.join(dir,'project');await writeProject(out,result);
  godot(out,'--import');
  const log=godot(out,'--fixed-fps','30','--quit-after','10','--','--answer=chosen answer','--trace-say','--trace-monitors','--trace-questions');
  assert.deepEqual(log.split('\n').filter(l=>l.startsWith('TW2GD_SAY ')).map(l=>JSON.parse(l.slice(10))),expected);
  const traces=log.split('\n').filter(l=>l.startsWith('TW2GD_MONITORS ')).map(l=>JSON.parse(l.slice('TW2GD_MONITORS '.length)));
  assert.deepEqual(traces[0][1]['score-id'],[true,42]);
  assert.deepEqual(traces.at(-1)[1]['score-id'],[false,42]);
});

test('JS bitwise index cast matches sign, fractions, wrap and non-finite values',async t=>{
  const result=await compile(await edit(()=>{}));assert.deepEqual(result.ir.errors,[]);
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-int32-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const out=path.join(dir,'project');await writeProject(out,result);
  const values=[0,-1.7,2147483648,-2147483649,4294967297,-4294967297,Number.MAX_VALUE,Infinity,-Infinity,NaN,'3.8',''];
  const literal=v=>typeof v==='string'?JSON.stringify(v):Number.isNaN(v)?'NAN':v===Infinity?'INF':v===-Infinity?'-INF':String(v)+(Number.isInteger(v)&&Math.abs(v)<1e15?'.0':'');
  const script='extends SceneTree\nconst Actor=preload("res://compat/actor.gd")\nfunc _initialize():\n\tvar values: Array = ['+values.map(literal).join(',')+']\n\tvar result: Array=[]\n\tfor value in values:\n\t\tresult.append(Actor.scratch_int32(value))\n\tprint("CAST ",JSON.stringify(result))\n\tquit()\n';
  await fs.writeFile(path.join(out,'verify.gd'),script);
  godot(out,'--import');
  const log=godot(out,'--script','res://verify.gd');
  assert.deepEqual(JSON.parse(log.split('\n').find(l=>l.startsWith('CAST ')).slice(5)),values.map(x=>(x as any)|0));
});

test('glide interpolates each virtual frame and volume is clamped',async t=>{
  const buffer=await edit((blocks)=>{
    const hat=blocks.start;
    for(const k of Object.keys(blocks))delete blocks[k];
    function node(opcode,parent,next,inputs={},fields={}){
      return {opcode,parent,next,inputs,fields,shadow:false,topLevel:false};
    }
    blocks.start={...hat,next:'glide'};
    blocks.glide=node('motion_glidesecstoxy','start','volume',{SECS:[1,[4,'0.1']],X:[1,[4,'60']],Y:[1,[4,'30']]});
    blocks.volume=node('sound_setvolumeto','glide','say',{VOLUME:[1,[4,'130']]});
    blocks.say=node('looks_say','volume',null,{MESSAGE:[2,'getvolume']});
    blocks.getvolume=node('sound_volume','say',null);
  });
  const {vm}=await load(buffer);
  const rt=vm.runtime, expected=[], originalNow=Date.now;
  const originalTalk=[];
  try{
    let millis=0; Date.now=()=>millis;
    rt.on('SAY',(_t,_k,value)=>originalTalk.push(String(value)));
    vm.greenFlag();
    const [thread]=rt.threads;
    for(let i=0;i<7;i++){
      millis=Math.round(i*1000/30);
      rt.currentMSecs=millis;
      await new Promise(resolve=>setImmediate(resolve));
      if(thread.stack.length && thread.status!==Thread.STATUS_PROMISE_WAIT)rt.sequencer.stepThread(thread);
      const actor=rt.targets.find(x=>!x.isStage);
      expected.push([actor.x,actor.y]);
    }
    assert.deepEqual(originalTalk,['100']);
  }finally{Date.now=originalNow;vm.quit();}
  const result=await compile(buffer);assert.deepEqual(result.ir.errors,[]);
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-glide-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const out=path.join(dir,'project');await writeProject(out,result);godot(out,'--import');
  const log=godot(out,'--fixed-fps','30','--quit-after','10','--','--trace','--trace-say');
  assert.deepEqual(log.split('\n').filter(l=>l.startsWith('TW2GD_SAY ')).map(l=>JSON.parse(l.slice(10))),originalTalk);
  const actual=log.split('\n').filter(l=>l.startsWith('TW2GD ')).map(l=>JSON.parse(l.slice(6))[1][1]).map(x=>[x.x,x.y]);
  assert.equal(actual.length>=7,true);
  expected.forEach((a,i)=>a.forEach((v,j)=>assert.ok(Math.abs(v-actual[i][j])<2e-5,`frame ${i}: ${v} vs ${actual[i][j]}`)));
});
