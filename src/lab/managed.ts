import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepare, emit, writeProject } from '../compiler.ts';
import { contract, validate, difference } from './contract.ts';
import { record } from './record.ts';
import { replay, replayClosures, godot } from './godot.ts';
import { extractCases, replayInputs, expectedCases } from './closures.ts';

async function buildManaged(dir) {
  // Optional local SDK feed e.g. GodotSharp/Tools/nupkgs. Generated projects
  // have no machine-specific source; this config is test-workspace only.
  if (process.env.TW2GD_NUGET_SOURCE) {
    const source = process.env.TW2GD_NUGET_SOURCE.replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;');
    await fs.writeFile(
      path.join(dir, 'NuGet.Config'),
      `<configuration><packageSources><clear/><add key="Godot" value="${source}"/></packageSources></configuration>`,
    );
  }
  const p = spawnSync(process.env.DOTNET || 'dotnet', ['build', '-c', 'Debug', '--nologo'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (p.error) throw p.error;
  if (p.status !== 0) throw Error(p.stdout + p.stderr);
  return p.stdout;
}

async function validateManaged(buffer, out) {
  const source = await prepare(buffer);
  const meta = contract(source.ir, buffer);
  const recording = { meta, events: record(buffer, meta.entry) };
  const steps = validate(recording, meta);
  const closures = extractCases(source.ir, recording);
  const expected = expectedCases(closures, recording);
  const inputs = replayInputs(closures, recording);
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.mkdir(out);
  const save = (f, v) => fs.writeFile(path.join(out, f), JSON.stringify(v, null, 2) + '\n');
  await save('trace.json', recording);
  await save('closures.json', closures);
  const report: Record<string, any> = {
    format: 'tw2gd/managed-report-1',
    source: meta.source,
    steps,
    observations: recording.events.length,
    closures: inputs.length,
    results: [],
  };
  for (const [name, managed] of [
    ['gdscript', false],
    ['csharp-hotspots', true],
  ] as [string, boolean][]) {
    const row: Record<string, any> = { name };
    report.results.push(row);
    try {
      const dir = path.join(out, name);
      const result = await emit(source, { probe: true, csharpHotspots: managed });
      if (result.ir.errors.length) throw Error(JSON.stringify(result.ir.errors));
      await writeProject(dir, result);
      const hasManaged = result.files.has('Tw2gd.csproj');
      row.kernels = managed ? JSON.parse(result.files.get('hotspots.json')).kernels.length : 0;
      if (hasManaged) await buildManaged(dir);
      const diff = difference(recording.events, replay(dir, steps));
      if (diff) {
        row.status = 'mismatch';
        await save(name + '-counterexample.json', diff);
        continue;
      }
      if (inputs.length) {
        await fs.writeFile(path.join(dir, 'closure-input.json'), JSON.stringify(inputs));
        const closureDiff = difference(expected, replayClosures(dir));
        if (closureDiff) {
          row.status = 'mismatch';
          await save(name + '-closure-counterexample.json', closureDiff);
          continue;
        }
      }
      if (hasManaged) {
        const log = godot(
          dir,
          '--fixed-fps',
          '30',
          '--quit-after',
          String(Math.max(1, steps - 1)),
          '--',
          '--trace-hotspots',
        );
        const counts = log
          .split('\n')
          .filter((l) => l.startsWith('TW2GD_HOT '))
          .map((l) => JSON.parse(l.slice(10)))
          .at(-1);
        if (!counts) throw Error('Missing managed counters');
        [row.hits, row.fallbacks] = counts;
      }
      row.status = 'match';
    } catch (error) {
      row.status = 'error';
      row.error = error.message;
    }
  }
  const baseline = report.results[0],
    hybrid = report.results[1];
  report.selected =
    baseline.status === 'match' && hybrid.status === 'match' && hybrid.hits > 0
      ? 'csharp-hotspots'
      : null;
  await save('report.json', report);
  if (report.selected)
    await writeProject(path.join(out, 'project'), await emit(source, { csharpHotspots: true }));
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [input, out] = process.argv.slice(2);
  if (!input || !out) throw Error('Usage: node src/lab/managed.js INPUT.sb3 NEW_DIRECTORY');
  fs.readFile(input)
    .then((b) => validateManaged(b, out))
    .then((r) => {
      console.log(JSON.stringify(r, null, 2));
      if (!r.selected) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
export { buildManaged, validateManaged };
