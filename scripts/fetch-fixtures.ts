import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.join(root, 'build', 'scratch-vm-fixtures');

// pnpm filters tarball entries by the dependency's package.json "files" field
// (scratch-vm declares ["src/"]), omitting test/fixtures/ that npm preserves.
// Extract only test/fixtures/ from the exact pinned scratch-vm tarball.
export async function ensureFixtures(): Promise<string> {
  const sentinel = path.join(targetDir, 'default.sb3');
  try {
    await fs.access(sentinel);
    return targetDir;
  } catch {
    // Download and extract below.
  }
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const url: string = pkg.dependencies['scratch-vm'];
  if (!url || !url.startsWith('https://')) throw Error('Expected pinned scratch-vm tarball URL');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw2gd-fixtures-'));
  try {
    const archive = path.join(tmp, 'scratch-vm.tar.gz');
    const res = await fetch(url);
    if (!res.ok) throw Error(`Failed to fetch scratch-vm tarball: HTTP ${res.status}`);
    await fs.writeFile(archive, Buffer.from(await res.arrayBuffer()));
    await fs.mkdir(targetDir, { recursive: true });
    const extracted = spawnSync(
      'tar',
      ['-xzf', archive, '--strip-components=3', '-C', targetDir, '--wildcards', '*/test/fixtures/*'],
      { encoding: 'utf8' },
    );
    if (extracted.status !== 0) {
      // Fallback for bsdtar (Windows/macOS), which matches globs without --wildcards.
      const fallback = spawnSync(
        'tar',
        ['-xzf', archive, '--strip-components=3', '-C', targetDir, '*/test/fixtures/*'],
        { encoding: 'utf8' },
      );
      if (fallback.status !== 0) {
        throw Error(fallback.stderr || extracted.stderr || 'tar extraction failed');
      }
    }
    await fs.access(sentinel);
    return targetDir;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  ensureFixtures()
    .then((dir) => console.log(`Upstream fixtures ready at ${dir}`))
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
