#!/usr/bin/env node
/**
 * Run the compiled test suite and, on GitHub Actions, surface the failing
 * section as an error annotation. Job logs are not always reachable from
 * outside the Actions UI, so the annotation is what makes a red Windows
 * job diagnosable without guessing.
 */
import { spawn } from 'node:child_process';
import process from 'node:process';

const child = spawn(
  process.execPath,
  ['--test', '--test-concurrency=2', 'dist/test/**/*.test.js'],
  { stdio: ['inherit', 'pipe', 'pipe'] },
);

let output = '';
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
}

child.on('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});

child.on('close', (code) => {
  if (code !== 0 && process.env.GITHUB_ACTIONS === 'true') {
    const index = output.lastIndexOf('failing tests');
    const tail = (index >= 0 ? output.slice(index) : output.slice(-4000)).slice(0, 6000);
    const encoded = tail.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.log(`::error::${encoded}`);
  }
  process.exitCode = code ?? 1;
});
