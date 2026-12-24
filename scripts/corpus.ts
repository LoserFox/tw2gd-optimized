import { pathToFileURL } from 'node:url';
// Run the official Scratch Team projects from locally downloaded SB3s.
// No project or asset is redistributed with tw2gd.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { compile, writeProject } from '../src/compiler.ts';
import { load } from '../src/frontend.ts';
import Pen from 'scratch-vm/src/extensions/scratch3_pen/index.js';

const projects = [
  [10015857, 'Paint with Gobo'],
  [11641125, 'Spiral Maker'],
  [11829803, 'Wizard Spells'],
  [10015059, 'Animate the Crab'],
  [10128515, 'Pong Starter'],
];

function godot(dir, ...args) {
  const result = spawnSync(process.env.GODOT || 'godot', ['--headless', '--path', dir, ...args], {
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status || /SCRIPT ERROR:|ERROR:/.test(result.stdout + result.stderr))
    throw Error(
      (result.stdout + result.stderr)
        .split('\n')
        .filter((x) => /ERROR:/.test(x))
        .join('\n')
        .slice(0, 2000) || 'Godot failed',
    );
  return result.stdout;
}
const events = (log) =>
  log
    .split('\n')
    .filter((s) => s.startsWith('TW2GD_VIS '))
    .flatMap((s) => JSON.parse(s.slice(10))[2]);

async function referenceSpiral(buffer) {
  // Only this pinned, trusted official fixture. Do not run arbitrary downloads.
  const { vm, data, zip } = await load(buffer);
  const rt = vm.runtime;
  const random = Math.random;
  const records = [];
  try {
    if (
      createHash('sha256')
        .update(await zip.file('project.json').async('nodebuffer'))
        .digest('hex') !== '5456325d246ef73acfbe014c3918fc5bb352d7ff3b2315df1d65a14d18bfebfc' ||
      data.extensions.some((e) => e !== 'pen')
    )
      throw Error('Spiral reference fixture changed; review before running');
    rt.ioDevices.mouse.postData({
      x: 240,
      y: 180,
      canvasWidth: 480,
      canvasHeight: 360,
      isDown: true,
    });
    rt.renderer = {
      createPenSkin: () => 1,
      createDrawable: () => 2,
      updateDrawableSkinId() {},
      penClear() {
        records.push(['clear']);
      },
      penPoint(_id, a, x, y) {
        records.push(['stroke', x, y, x, y, a.diameter, ...a.color4f]);
      },
      penLine(_id, a, x, y, x1, y1) {
        records.push(['stroke', x, y, x1, y1, a.diameter, ...a.color4f]);
      },
    };
    rt.ext_pen = new Pen(rt);
    Math.random = () => 0.25;
    vm.greenFlag();
    if (rt.threads.length !== 1 || !rt.threads[0].isCompiled)
      throw Error('Expected one compiled TW thread');
    for (let i = 0; i < 100; i++) rt.sequencer.stepThread(rt.threads[0]);
    return records;
  } finally {
    Math.random = random;
    rt.renderer = null;
    vm.quit();
  }
}

async function spiralComparison(buffer, dir) {
  const expected = await referenceSpiral(buffer);
  // Inject identical stimuli in a temporary generated test project. This
  // changes only the mouse/RNG input boundary, not the original SB3 or logic.
  const actor = path.join(dir, 'actor.gd');
  const script = path.join(dir, 'actor_drawing_pencil.gd');
  const originalActor = await fs.readFile(actor, 'utf8');
  const originalScript = await fs.readFile(script, 'utf8');
  try {
    const fixedActor = originalActor
      .replaceAll('randf()', '0.25')
      .replace('get_viewport().get_mouse_position()', 'Vector2(240,180)');
    const fixedScript = originalScript.replace(
      'Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT)',
      'clock.frame == 0',
    );
    if (fixedScript === originalScript) throw Error('Spiral input boundary changed');
    await fs.writeFile(actor, fixedActor);
    await fs.writeFile(script, fixedScript);
    const actual = events(
      godot(dir, '--fixed-fps', '30', '--quit-after', '102', '--', '--trace-visual'),
    );
    const firstMismatch = expected.findIndex(
      (e, i) =>
        !actual[i] ||
        e.length !== actual[i].length ||
        e.some((v, j) =>
          typeof v === 'number' ? Math.abs(v - actual[i][j]) > 0.00002 : v !== actual[i][j],
        ),
    );
    return {
      referenceCommands: expected.length,
      godotCommands: actual.length,
      match: firstMismatch < 0 && actual.length === expected.length,
      firstMismatch:
        firstMismatch < 0
          ? null
          : {
              index: firstMismatch,
              expected: expected[firstMismatch],
              actual: actual[firstMismatch],
            },
    };
  } finally {
    await fs.writeFile(actor, originalActor);
    await fs.writeFile(script, originalScript);
  }
}

async function wizardComparison(buffer, dir) {
  const { vm, zip } = await load(buffer);
  const keys = ['1', '2', '3', 'space'];
  const expected = [];
  try {
    if (
      createHash('sha256')
        .update(await zip.file('project.json').async('nodebuffer'))
        .digest('hex') !== 'c30f26ee64d994ff1ca1620a5fb793d3d1c5b2731c3227697975b6b4557dd94c'
    )
      throw Error('Wizard fixture changed; review before running');
    const rt = vm.runtime;
    const dragon = rt.targets.find((t) => t.getName() === 'Dragon');
    // Target the Dragon only: Fairy's unrelated audio coroutine is not part
    // of this shader-parameter comparison.
    for (const key of keys) {
      const threads = rt.startHats('event_whenkeypressed', { KEY_OPTION: key }, dragon);
      if (threads.length !== 1 || !threads[0].isCompiled) throw Error('Expected Dragon key hat');
      rt.sequencer.stepThread(threads[0]);
      expected.push({ ...dragon.effects });
    }
  } finally {
    vm.quit();
  }
  const main = path.join(dir, 'main.gd');
  const original = await fs.readFile(main, 'utf8');
  try {
    // Inject at the real event-dispatch boundary of the generated actor.
    const harness = original.replace(
      '\t_observe()',
      '\tvar dragon = actors[2]\n\tfor key in ["1","2","3","space"]:\n\t\tdragon.key_hat(key)\n\t\tprint("TW2GD_WIZ ", JSON.stringify(dragon.effects))\n\t_observe()',
    );
    if (harness === original) throw Error('Wizard harness insertion failed');
    await fs.writeFile(main, harness);
    const log = godot(dir, '--quit-after', '2');
    const actual = log
      .split('\n')
      .filter((s) => s.startsWith('TW2GD_WIZ '))
      .map((s) => JSON.parse(s.slice(10)));
    const match =
      expected.length === actual.length &&
      expected.every((v, i) => Object.keys(v).every((key) => v[key] === actual[i][key]));
    return { expected, actual, match };
  } finally {
    await fs.writeFile(main, original);
  }
}

async function run(input, out) {
  await fs.mkdir(out);
  const report = [];
  for (const [id, name] of projects) {
    const buffer = await fs.readFile(path.join(input, id + '.sb3'));
    const row: Record<string, any> = { id, name, sha256: createHash('sha256').update(buffer).digest('hex') };
    report.push(row);
    try {
      const result = await compile(buffer);
      if (result.ir.errors.length) {
        row.status = 'unsupported';
        row.diagnostics = result.ir.errors;
        continue;
      }
      const dir = path.join(out, String(id));
      await writeProject(dir, result);
      godot(dir, '--import');
      const log = godot(
        dir,
        '--fixed-fps',
        '30',
        '--quit-after',
        '40',
        '--',
        '--trace',
        '--trace-visual',
      );
      row.status = 'booted';
      row.frames = log.split('\n').filter((s) => s.startsWith('TW2GD ')).length;
      row.penCommands = events(log).length;
      if (id === 11641125) row.spiral = await spiralComparison(buffer, dir);
      if (id === 11829803) row.wizard = await wizardComparison(buffer, dir);
    } catch (err) {
      row.status = 'error';
      row.error = err.message;
    } finally {
      console.log(name, row.status, row.spiral || row.wizard || row.error || '');
    }
  }
  await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  run(process.argv[2], process.argv[3]).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
export { run, referenceSpiral, spiralComparison, wizardComparison };
