import { fileURLToPath } from 'node:url';
// Drop private SB3 fixtures into the gitignored build/cases directory.
// Run node --test test/local-cases.test.js to audit without executing projects.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../scripts/audit-project.ts';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dir = path.join(__dirname, '../build/cases');
const files = fs.existsSync(dir)
  ? fs.readdirSync(dir).filter((name) => /\.sb3$/i.test(name)).sort()
  : [];

if (!files.length) test.skip('No local SB3 fixtures');
for (const file of files) {
  test('Local SB3 integrity and IR audit: ' + file, async (t) => {
    const report = await audit(await fs.promises.readFile(path.join(dir, file)));
    assert.deepEqual(report.missingAssets, []);
    assert.deepEqual(report.badAssets, []);
    assert.notEqual(report.codegen, 'error', report.error);
    assert.ok(report.targets > 0);
    assert.ok(Number.isInteger(report.irScripts));
    const counts = new Map();
    for (const { opcode } of report.diagnostics) {
      counts.set(opcode, (counts.get(opcode) || 0) + 1);
    }
    t.diagnostic(JSON.stringify({
      scripts: report.irScripts,
      codegen: report.codegen,
      remaining: Object.fromEntries(counts),
    }));
    if (process.env.TW2GD_REQUIRE_CODEGEN === '1') assert.equal(report.codegen, 'complete');
  });
}
