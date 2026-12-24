// Report three separate denominators. A successful emission is not an executed
// block, and a matched test project's assertion stream is not branch coverage.
import fs from 'node:fs/promises';
import path from 'node:path';
import Zip from '@turbowarp/jszip';
import VM from 'scratch-vm/src/virtual-machine.js';
import { ensureFixtures } from './fetch-fixtures.ts';
const native = /^(motion|looks|sound|event|control|sensing|operator|data|procedures|argument)_/;
async function main(file) {
  const report = JSON.parse(await fs.readFile(file, 'utf8'));
  const fixtures = await ensureFixtures();
  const vm = new VM();
  const inventory = [...new Set([...Object.keys(vm.runtime._primitives), ...Object.keys(vm.runtime._hats),
    'procedures_definition','procedures_prototype','procedures_call','argument_reporter_string_number','argument_reporter_boolean'])]
    .filter(x => native.test(x)).sort();
  vm.quit();
  const opcodes = Object.fromEntries(inventory.map(op => [op,{occurrences:0,emittedOccurrences:0,matchingFixtureOccurrences:0}]));
  for (const row of report.report) {
    const zip = await Zip.loadAsync(await fs.readFile(path.join(fixtures,row.fixture)));
    const project = JSON.parse(await zip.file('project.json').async('string'));
    for (const target of project.targets) {
      for (const b of Object.values(target.blocks) as any[]) {
        if (!b || Array.isArray(b) || !Object.hasOwn(opcodes,b.opcode)) continue;
        const c = opcodes[b.opcode];
        c.occurrences++;
        if (['codegen','assertion-match','mismatch'].includes(row.status)) c.emittedOccurrences++;
        if (row.status === 'assertion-match') c.matchingFixtureOccurrences++;
      }
    }
  }
  function ratio(n,d) { return {n,d,percent:d?Math.round(10000*n/d)/100:null}; }
  const ops = Object.values(opcodes);
  const total = ops.reduce((n,v)=>n+v.occurrences,0);
  const summary = {
    nativeInventory: inventory.length,
    nativeSeen: ratio(ops.filter(x=>x.occurrences).length,inventory.length),
    nativePresentInEmittedFixtures: ratio(ops.filter(x=>x.emittedOccurrences).length,inventory.length),
    nativePresentInMatchingFixtures: ratio(ops.filter(x=>x.matchingFixtureOccurrences).length,inventory.length),
    occurrencesInEmittedFixtures: ratio(ops.reduce((n,x)=>n+x.emittedOccurrences,0),total),
    completeEmission: ratio(report.report.filter(r=>['codegen','assertion-match','mismatch'].includes(r.status)).length,report.total),
    fullAssertionStreamMatch: ratio(report.report.filter(r=>r.status==='assertion-match').length,report.total),
    nativeNotRepresentedInAnyEmittedFixture: inventory.filter(x=>!opcodes[x].emittedOccurrences),
    failures: report.report.filter(r=>!['codegen','assertion-match'].includes(r.status)),
    opcodes,
    caveat:'Presence is not execution coverage. Inventory includes TurboWarp native VM primitives beyond the editor palette; menus without primitives are excluded. Full assertion stream match does not prove equivalence for arbitrary inputs or rendering/audio.'
  };
  console.log(JSON.stringify(summary,null,2));
}
main(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1});
