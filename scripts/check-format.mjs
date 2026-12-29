import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import * as prettier from 'prettier';

// In PR checks HEAD is GitHub's test merge, whose first parent is the base.
const base = process.argv[2] ?? 'HEAD';
const paths = execFileSync('git', [
  'diff', '--name-only', '--diff-filter=ACMR', '-z', base, '--', '*.ts', '*.tsx',
], { encoding: 'utf8' }).split('\0').filter(Boolean);

for (const filepath of paths) {
  const { ignored } = await prettier.getFileInfo(filepath, {
    ignorePath: ['.gitignore', '.prettierignore'],
    withNodeModules: false,
  });
  if (ignored) continue;
  const config = await prettier.resolveConfig(filepath);
  if (!await prettier.check(await readFile(filepath, 'utf8'), { ...config, filepath })) {
    console.error(`Run pnpm exec prettier --write "${filepath}"`);
    process.exitCode = 1;
  }
}
