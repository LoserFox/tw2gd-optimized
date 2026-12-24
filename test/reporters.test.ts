import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {compile,writeProject} from '../src/compiler.ts';
import {godot} from '../src/lab/godot.ts';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { ensureFixtures } from '../scripts/fetch-fixtures.ts';
const fixtures = path.join(await ensureFixtures(), 'execute');
for(const name of [
  'tw-procedure-return-simple',
  'tw-procedure-return-recursion',
  'tw-loop-input-changes-variable-type',
  'tw-gh-201-stop-script-does-not-reevaluate-arguments',
  'tw-procedure-return-side-effect-analysis',
  'tw-procedure-return-warp',
  'tw-exit-state-accounts-for-yields-in-procedures',
  'tw-automatic-variable-creation-literal-null-id',
  'tw-procedure-prototype-exists-but-not-definition-549160843',
  'tw-warp-repeat-until-timer-greater-than',
  'tw-obsolete-blocks',
  'tw-promise-loop-double-yield-kouzeru'
]){
  test('value-returning procedures: '+name,async t=>{
    const file=path.join(fixtures,name+'.sb3');
    const ref=spawnSync(process.execPath,[path.join(__dirname,'../scripts/upstream-case.ts'),'--reference',file],{encoding:'utf8',timeout:15000});
    assert.equal(ref.status,0,ref.stderr);
    const expected=JSON.parse(ref.stdout.split('\n').find(l=>l.startsWith('TW2GD_REFERENCE ')).slice(16));
    assert.ok(expected.includes('end'));assert.ok(!expected.some(x=>/^fail\b/.test(x)));
    const result=await compile(await fs.readFile(file));assert.deepEqual(result.ir.errors,[]);
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-reporters-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const out=path.join(dir,'project');await writeProject(out,result);godot(out,'--import');
    const actual=godot(out,'--fixed-fps','30','--quit-after','120','--','--trace-say')
      .split('\n').filter(l=>l.startsWith('TW2GD_SAY ')).map(l=>JSON.parse(l.slice(10)));
    assert.deepEqual(actual,expected);
  });
}
