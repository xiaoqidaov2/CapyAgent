import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const root = resolve(import.meta.dirname, '../..');
const out = join(root, 'dist/src/shared');
mkdirSync(out, { recursive: true });
if (process.platform === 'linux') {
  execFileSync(
    'cc',
    [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-o',
      join(out, 'capyagent-sandbox'),
      join(root, 'src/device/linux/native/capyagent-sandbox.c'),
    ],
    { stdio: 'inherit' },
  );
  if (process.argv.includes('--desktop')) {
    const flags = execFileSync('pkg-config', ['--cflags', '--libs', 'x11', 'libpng'], {
      encoding: 'utf8',
    });
    execFileSync(
      'cc',
      [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-o',
        join(out, 'capyagent-x11'),
        join(root, 'src/device/linux/native/capyagent-x11.c'),
        ...flags.trim().split(/\s+/),
        '-ldl',
      ],
      { stdio: 'inherit' },
    );
  }
} else if (process.platform === 'win32') {
  execFileSync(process.execPath, [join(import.meta.dirname, 'windows-sandbox.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
} else {
  throw new Error('CapyAgent sandbox requires Linux or Windows');
}
