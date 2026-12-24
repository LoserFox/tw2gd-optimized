import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureFixtures } from './fetch-fixtures.ts';
// Use the exact upstream fixture set from the locked TW dependency.
// Static audit never executes test projects; selected assertion fixtures use
// original SAY/plan/end results, matching TurboWarp's integration-test protocol.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepare, emit, writeProject } from '../src/compiler.ts';
import { load } from '../src/frontend.ts';
import { godot } from '../src/lab/godot.ts';
import Thread from 'scratch-vm/src/engine/thread.js';
const __filename = fileURLToPath(import.meta.url);
const fixtures = await ensureFixtures();
const execute = path.join(fixtures, 'execute');
const scheduledFiles = new Set([
  'forkphorus-broadcast-self-restart-delay.sb3',
  'forkphorus-cannot-forceQueue-after-broadcast.sb3',
  'forkphorus-preserve-order-after-stop-other-scripts.sb3',
  'forkphorus-run-blocks-after-self-broadcast.sb3',
  'forkphorus-scripts-run-after-stop-all.sb3',
  'forkphorus-stop-other-scripts-in-sprite.sb3',
  'tw-delete-clone.sb3',
  'tw-restart-broadcast-threads.sb3',
  'tw-gh-249-quicksort.sb3',
  'tw-zombie-cube-escape-284516654.sb3',
  'tw-stop-all.sb3',
  'tw-forkphorus-515-wait-zero-seconds-in-warp-mode.sb3',
  'tw-wait-until-condition-gh-277.sb3',
  'tw-state-analysis-understands-stop-this-script.sb3',
  'tw-gh-201-stop-script-does-not-reevaluate-arguments.sb3',
  'tw-when-backdrop-switches-to-next-backdrop.sb3',
  'tw-when-backdrop-switches-to-switch-backdrop-to.sb3',
  'tw-broadcast-id-and-name-desync.sb3',
  'tw-analyze-yields-due-to-direct-recursion.sb3',
  'tw-automatic-variable-creation-literal-null-id.sb3',
  'tw-custom-report-repeat.sb3',
  'tw-loop-input-changes-variable-type.sb3',
  'tw-procedure-return-exit-state-analysis.sb3',
  'tw-procedure-return-non-existant.sb3',
  'tw-procedure-return-non-existent.sb3',
  'tw-procedure-return-recursion.sb3',
  'tw-procedure-return-side-effect-analysis.sb3',
  'tw-procedure-return-simple.sb3',
  'tw-procedure-return-stops-scripts.sb3',
  'tw-procedure-return-warp.sb3',
  'tw-warp-repeat-until-timer-greater-than.sb3',
  'tw-exit-state-accounts-for-yields-in-procedures.sb3',
  'tw-obsolete-blocks.sb3',
  'tw-promise-loop-double-yield-kouzeru.sb3',
  'tw-procedure-prototype-exists-but-not-definition-549160843.sb3',
]);
const runFiles = new Set([
  ...scheduledFiles,
  'tw-comparison-matrix-inline.sb3',
  'tw-comparison-matrix-runtime.sb3',
  'tw-list-search-and-get.sb3',
  'tw-repeat-analysis-doesnt-reanalyze.sb3',
  'tw-safe-procedure-argument-casting.sb3',
  'tw-repeat-until-false-item-from-list.sb3',
  'tw-mod-constant-divisor.sb3',
  'tw-unsafe-equals.sb3',
  'tw-true-equals-1.sb3',
  'forkphorus-and-or-not-cast-to-boolean.sb3',
]);

async function original(file, allNative = false) {
  if ((!allNative && !runFiles.has(path.basename(file))) || path.dirname(file) !== execute || !file.endsWith('.sb3'))
    throw Error('Not a reviewed upstream test');
  const { vm, data } = await load(await fs.readFile(file));
  const rt = vm.runtime;
  const messages = [];
  try {
    if ((data.extensions || []).length) throw Error('Unexpected extension in upstream assertion fixture');
    rt.on('SAY', (_t, _kind, message) => messages.push(String(message)));
    const scheduled = allNative || scheduledFiles.has(path.basename(file));
    let virtualFrame = 0;
    if (scheduled) {
      rt.updateCurrentMSecs = () => { rt.currentMSecs = Math.round(virtualFrame * 1000 / 30); };
      rt.updateCurrentMSecs();
    }
    vm.greenFlag();
    const active = rt.threads.slice();
    if (!active.every((t) => t.isCompiled)) throw Error('TW compiled oracle unavailable');
    for (let frame = 0; frame < 120; frame++) {
      virtualFrame = frame;
      if (scheduled) {
        rt._step(); // includes newly scheduled broadcasts, clones and edge hats
        if (path.basename(file)==='tw-compatibility-layer-type-barrier.sb3') await new Promise(resolve=>setTimeout(resolve,2));
        else await new Promise(resolve => setImmediate(resolve)); // compatibility-layer promises resolve between frames
      } else {
        rt.currentMSecs = Math.round((frame * 1000) / 30);
        for (const thread of active)
          if (thread.status !== Thread.STATUS_DONE) rt.sequencer.stepThread(thread);
      }
      if (!scheduled && messages.includes('end')) break;
    }
    process.stdout.write('\nTW2GD_REFERENCE ' + JSON.stringify(messages) + '\n');
  } finally {
    vm.quit();
  }
}

async function run(out, staticOnly = false, allNative = false, shard = 0, shards = 1, operatorMode = "off") {
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.mkdir(out);
  const report = [];
  const files = (await fs.readdir(execute))
    .filter((f) => f.endsWith('.sb3'))
    .map((f) => path.join(execute, f));
  files.push(path.join(fixtures, 'load-extensions/confirm-load/pen-dolphin-3d.sb3'));
  for (const file of files.filter((_,index)=>index%shards===shard)) {
    const row: Record<string, any> = { fixture: path.relative(fixtures, file) };
    report.push(row);
    try {
      const buffer = await fs.readFile(file);
      const prepared = await prepare(buffer);
      row.targets = prepared.ir.targets.length;
      row.procedures = prepared.ir.targets.reduce((n, t) => n + t.procedures.length, 0);
      const result = await emit(prepared, { csharpHotspots: !allNative, operatorMode });
      if (result.ir.errors.length) {
        row.status = 'unsupported';
        row.opcodes = [...new Set(result.ir.errors.map((e) => e.opcode))];
        continue;
      }
      row.status = 'codegen';
      if (staticOnly || (!allNative && !runFiles.has(path.basename(file)))) continue;
      if (allNative) {
        const data=JSON.parse(await prepared.zip.file('project.json').async('string'));
        if ((data.extensions||[]).length || path.dirname(file)!==execute) continue;
      }
      const dir = path.join(out, path.basename(file, '.sb3'));
      await writeProject(dir, result);
      const p = spawnSync(process.execPath, [__filename, '--reference', file, ...(allNative?['--all-native']:[])], {
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (p.error) throw p.error;
      if (p.status) throw Error(p.stderr);
      const ref = p.stdout.split('\n').find((l) => l.startsWith('TW2GD_REFERENCE '));
      if (!ref) throw Error('Missing oracle assertion sequence');
      const expected = JSON.parse(ref.slice(16));
      godot(dir, '--import');
      const actual = godot(dir, '--fixed-fps', '30', '--quit-after', '120', '--', '--trace-say')
        .split('\n')
        .filter((l) => l.startsWith('TW2GD_SAY '))
        .map((l) => JSON.parse(l.slice(10)));
      const end = expected.includes('end') && actual.includes('end');
      const fail = expected.some((x) => /^fail\b/.test(x)) || actual.some((x) => /^fail\b/.test(x));
      const mismatch = expected.findIndex((x, i) => x !== actual[i]);
      row.assertions = expected.filter((x) => /^pass\b/.test(x)).length;
      row.messages = expected.length;
      row.status =
        end && !fail && mismatch < 0 && expected.length === actual.length
          ? 'assertion-match'
          : 'mismatch';
      if (row.status === 'mismatch')
        row.firstDifference = {
          index: mismatch,
          expected: expected[mismatch],
          actual: actual[mismatch],
          expectedCount: expected.length,
          actualCount: actual.length,
          end,
          fail,
        };
    } catch (err) {
      row.status = 'error';
      row.error =
        err.message
          .split('\n')
          .filter((line) => /ERROR:|Error:|timeout/i.test(line))
          .join('\n')
          .slice(0, 1000) || err.message.slice(0, 1000);
    } finally {
      if (allNative || runFiles.has(path.basename(file)))
        console.log(
          row.fixture,
          row.status,
          row.assertions || '',
          row.firstDifference || row.error || '',
        );
    }
  }
  const summary = {
    total: report.length,
    counts: Object.fromEntries(
      [...new Set(report.map((x) => x.status))].map((s) => [
        s,
        report.filter((x) => x.status === s).length,
      ]),
    ),
    report,
  };
  await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(summary.counts);
  return summary;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const operation =
    process.argv[2] === '--reference' ? original(process.argv[3],process.argv.includes('--all-native')) : run(process.argv[2],process.argv.includes('--static-only'),process.argv.includes('--all-native'),Number(process.argv.find(x=>x.startsWith('--shard='))?.split('=')[1]||0),Number(process.argv.find(x=>x.startsWith('--shards='))?.split('=')[1]||1),process.argv.find(x=>x.startsWith('--operators='))?.split('=')[1]||'off');
  operation.catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
