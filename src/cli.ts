#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import { parseReadability,keys } from './readability.ts';
import { compile, writeProject } from './compiler.ts';

async function main() {
  const [input, out, ...options] = process.argv.slice(2);
  if (
    !input ||
    !out ||
    options.some((x) => !['--ir', '--baseline', '--no-vsync', '--sparse-textures', '--csharp-hotspots','--compact','--readable','--allow-reviewed-deviations'].includes(x) && !/^--trim-textures(?:=\d+)?$/.test(x) && !/^--(?:no-)?readable-|^--readability=|^--names=|^--operators=|^--functions=|^--operator-profile=|^--review-decisions=|^--lift=|^--collision=/.test(x))
  )
    throw Error('Usage: tw2gd INPUT.sb3 NEW_DIRECTORY [--ir] [--baseline] [--no-vsync] [--sparse-textures] [--trim-textures[=ALPHA]] [--lift=off|bones] [--collision=off|analytic] [--csharp-hotspots] [--compact|--readable|--readability='+keys.join(',')+'] [--[no-]readable-KEY] [--names=ALIAS.json] [--operators=off|probe|guarded|trial] [--functions=off|probe|guarded|trial] [--operator-profile=REPORT.json] [--review-decisions=DECISIONS.json] [--allow-reviewed-deviations]');
  const aliases=options.find(x=>x.startsWith('--names='));
  const operators=options.find(x=>x.startsWith('--operators='));
  const functions=options.find(x=>x.startsWith('--functions='));
  const operatorProfile=options.find(x=>x.startsWith('--operator-profile='));
  const reviewDecisions=options.find(x=>x.startsWith('--review-decisions='));
  const liftOption=options.find(x=>x.startsWith('--lift='));
  const collisionOption=options.find(x=>x.startsWith('--collision='));
  const trimOption=options.find(x=>x.startsWith('--trim-textures'));
  const trimTextures=trimOption?Number(trimOption.split('=')[1]||2):0;
  const result = await compile(await fs.readFile(input), {
    simplify: !options.includes('--baseline'),
    sparseTextures: options.includes('--sparse-textures'),
    trimTextures: Number.isInteger(trimTextures) && trimTextures>1 ? trimTextures : 0,
    lift: liftOption ? liftOption.slice(7) : 'off',
    collision: collisionOption ? collisionOption.slice(12) : 'off',
    vsync: !options.includes('--no-vsync'),
    readability:parseReadability(options),
    operatorMode:operators?.slice(12),
    functionMode:functions?.slice(12),
    operatorDecisions:reviewDecisions?JSON.parse(await fs.readFile(reviewDecisions.slice(19),'utf8')):undefined,
    allowReviewedDeviations:options.includes('--allow-reviewed-deviations'),
    operatorProfile:operatorProfile?JSON.parse(await fs.readFile(operatorProfile.slice(19),'utf8')):undefined,
    names:aliases?JSON.parse(await fs.readFile(aliases.slice(8),'utf8')):undefined,
    csharpHotspots: options.includes('--csharp-hotspots'),
  });
  const { ir } = result;
  if (options.includes('--ir')) result.files.set('tw-ir.json', JSON.stringify(ir, null, 2) + '\n');
  if (ir.errors.length) {
    for (const err of ir.errors) console.error(JSON.stringify(err));
    process.exitCode = 1;
  }
  if (result.files.size) await writeProject(out, result);
  if (!ir.errors.length) console.log(`Compiled ${ir.targets.length} targets to ${out}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
export { compile, writeProject };
