import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { compile, writeProject } from '../src/compiler.ts';
import { godot } from '../src/lab/godot.ts';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { ensureFixtures } from '../scripts/fetch-fixtures.ts';
const fixtures = path.join(await ensureFixtures(), 'execute');
for (const name of [
  'forkphorus-preserve-order-after-stop-other-scripts',
  'forkphorus-scripts-run-after-stop-all',
  'tw-restart-broadcast-threads',
  'tw-delete-clone',
  'tw-gh-249-quicksort',
]) {
  test('native scheduling matches the upstream assertion stream: '+name, async t => {
    const file = path.join(fixtures,name+'.sb3');
    const ref = spawnSync(process.execPath,[path.join(__dirname,'../scripts/upstream-case.ts'),'--reference',file],{encoding:'utf8',timeout:15000});
    assert.equal(ref.status,0,ref.stderr);
    const expected = JSON.parse(ref.stdout.split('\n').find(l=>l.startsWith('TW2GD_REFERENCE ')).slice(16));
    assert.ok(expected.includes('end'));
    assert.ok(expected.some(x=>/^pass\b/.test(x)));
    assert.ok(!expected.some(x=>/^fail\b/.test(x)));
    const result=await compile(await fs.readFile(file));
    assert.deepEqual(result.ir.errors,[]);
    assert.ok(result.files.has('compat/scheduler.gd'));
    const temp=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-scheduler-'));
    t.after(()=>fs.rm(temp,{recursive:true,force:true}));
    const out=path.join(temp,'project');
    await writeProject(out,result);
    godot(out,'--import');
    const actual=godot(out,'--fixed-fps','30','--quit-after','120','--','--trace-say')
      .split('\n').filter(l=>l.startsWith('TW2GD_SAY ')).map(l=>JSON.parse(l.slice(10)));
    assert.deepEqual(actual,expected);
  });
}
