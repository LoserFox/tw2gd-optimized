import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { prepare, emit, writeProject } from '../compiler.ts';
import { candidates } from '../profiles.ts';
import { contract, difference, validate } from './contract.ts';
import { record } from './record.ts';
import { replay, replayClosures } from './godot.ts';
import { effects, extractCases, replayInputs, expectedCases } from './closures.ts';

// Compare only candidates that match ALL observations. Break ties by enumeration
// order, so a no-op optimization never beats the baseline.
function choose(results) {
  if (results.find((r) => r.name === 'baseline')?.status !== 'match') return null;
  const matches = results.filter((r) => r.status === 'match');
  return matches.sort((a, b) => a.scriptBytes - b.scriptBytes)[0];
}

async function run(buffer, out, saved) {
  const source = await prepare(buffer);
  const baseline = await emit(source, { simplify: false,readability:false });
  const meta = contract(baseline.ir, buffer);
  const summaries = effects(baseline.ir);
  const recording = saved ?? { meta, events: record(buffer, meta.entry) };
  const steps = validate(recording, meta);
  const closures = extractCases(baseline.ir, recording, summaries);
  const inputs = replayInputs(closures, recording);
  const expected = expectedCases(closures, recording);
  const results = [];
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.mkdir(out);
  const save = (file, data) =>
    fs.writeFile(path.join(out, file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  await save('trace.json', recording);
  await save('closures.json', closures);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-lab-'));
  try {
    for (const { name, profile } of candidates()) {
      const row: Record<string, any> = { name, profile };
      results.push(row);
      try {
        const project = await emit(source, { profile, probe: true,readability:false });
        if (project.ir.errors.length) throw Error(JSON.stringify(project.ir.errors));
        const dir = path.join(temp, name);
        await writeProject(dir, project);
        const diff = difference(recording.events, replay(dir, steps));
        let closureDiff = null;
        if (!diff && inputs.length) {
          await fs.writeFile(path.join(dir, 'closure-input.json'), JSON.stringify(inputs));
          closureDiff = difference(expected, replayClosures(dir));
          if (closureDiff) await save('closure-counterexample-' + name + '.json', closureDiff);
        }
        if (diff) {
          row.status = 'mismatch';
          row.firstDifference = diff.index;
          await save('counterexample-' + name + '.json', diff);
        } else if (closureDiff) {
          row.status = 'mismatch';
          row.firstClosureDifference = closureDiff.index;
        } else {
          row.closuresMatched = inputs.length;
          const clean = await emit(source, { profile,readability:false });
          if (clean.ir.errors.length) throw Error(JSON.stringify(clean.ir.errors));
          row.status = 'match';
          row.scriptBytes = [...clean.files]
            .filter(([file]) => /(^|\/)actor_.*\.gd$/.test(file))
            .reduce((n, [, text]) => n + Buffer.byteLength(text), 0);
        }
      } catch (err) {
        row.status = 'error';
        row.message = err.message;
      }
      console.log(name, row.status, row.firstDifference ?? row.scriptBytes ?? row.message);
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  const winner = choose(results);
  const report = {
    format: 'tw2gd/report-1',
    source: meta.source,
    steps,
    observations: recording.events.length,
    closureCases: inputs.length,
    objective: 'minimize actor script bytes among matches',
    results,
    selected: winner?.name ?? null,
  };
  await save('report.json', report);
  if (!winner) throw Error('Baseline did not match. No project selected.');
  await writeProject(path.join(out, 'project'), await emit(source, { profile: winner.profile,readability:false }));
  return report;
}

async function main() {
  const [input, out, saved, ...extra] = process.argv.slice(2);
  if (!input || !out || extra.length)
    throw Error('Usage: npm run lab -- INPUT.sb3 NEW_DIR [trace.json]');
  const report = await run(
    await fs.readFile(input),
    out,
    saved ? JSON.parse(await fs.readFile(saved, 'utf8')) : undefined,
  );
  console.log('Selected:', report.selected);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
export { run, choose };
