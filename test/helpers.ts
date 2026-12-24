import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import Zip from '@turbowarp/jszip';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const demo = () => fs.readFile(__dirname + '/../examples/demo.sb3');
async function edit(change) {
  const zip = await Zip.loadAsync(await demo());
  const project = JSON.parse(await zip.file('project.json').async('string'));
  change(project.targets[1].blocks, project);
  zip.file('project.json', JSON.stringify(project));
  return zip.generateAsync({ type: 'nodebuffer' });
}

export { demo, edit };
