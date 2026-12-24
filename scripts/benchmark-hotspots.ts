import { pathToFileURL } from 'node:url';
// Compare the actual emitted procedure calls (including C#/GDS interop) in
// Godot .NET on the same CPU. Not a game FPS benchmark.
import fs from 'node:fs/promises';
import path from 'node:path';
import hotDemo from '../examples/make-hot-demo.ts';
import { prepare, emit, writeProject } from '../src/compiler.ts';
import { buildManaged } from '../src/lab/managed.ts';
import { godot } from '../src/lab/godot.ts';
async function run(out) {
  await fs.mkdir(out);
  const source = await prepare(await hotDemo());
  const report = [];
  for (const managed of [false, true]) {
    const dir = path.join(out, managed ? 'csharp-hotspots' : 'gdscript');
    const project = await emit(source, { csharpHotspots: managed });
    await writeProject(dir, project);
    if (managed) await buildManaged(dir);
    const main = path.join(dir, 'main.gd');
    const code = await fs.readFile(main, 'utf8');
    const bench = `\tfor _i in range(100):
		actors[1].proc_advance(12.0)
	for _r in range(5):
		actors[0].v_score = 0.0
		var start := Time.get_ticks_usec()
		for _i in range(1000):
			actors[1].proc_advance(12.0)
		print("TW2GD_BENCH ", JSON.stringify([Time.get_ticks_usec() - start, actors[0].v_score]))
	get_tree().quit()
`;
    await fs.writeFile(
      main,
      code.replace('\tfor actor in actors:\n\t\tactor.green_flag()\n\t_observe()', bench),
    );
    godot(dir, '--import');
    const log = godot(dir);
    const samples = log
      .split('\n')
      .filter((l) => l.startsWith('TW2GD_BENCH '))
      .map((l) => JSON.parse(l.slice(12)));
    if (samples.length !== 5 || samples.some((s) => s[1] !== 12000000))
      throw Error('Benchmark final state mismatch');
    const times = samples.map((s) => s[0]);
    const median = [...times].sort((a, b) => a - b)[2];
    report.push({ managed, microseconds: times, median, score: samples[0][1] });
  }
  await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(report, 'speedup', report[0].median / report[1].median);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  run(process.argv[2]).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
