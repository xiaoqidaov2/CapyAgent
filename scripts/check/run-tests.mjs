#!/usr/bin/env node
/**
 * Run the compiled test suite and, on GitHub Actions, surface every failing
 * test as compact error annotations. Job logs are not always reachable from
 * outside the Actions UI, so the annotations are what make a red Windows
 * job diagnosable without guessing. A single annotation carrying the raw
 * "failing tests" tail truncates after the first failure, so emit only the
 * numbered name + first error line per failure, chunked across annotations.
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

function encode(text) {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function failingEntries(text) {
  const index = text.lastIndexOf('failing tests');
  const section = index >= 0 ? text.slice(index) : text;
  const entries = [];
  const lines = section.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^✖ (.+?)(?: \(\d[\d.]*ms\))?$/);
    if (!match) continue;
    const name = match[1].trim();
    if (name === 'failing tests:') continue;
    let detail = '';
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j += 1) {
      const candidate = lines[j].trim();
      if (candidate && !candidate.startsWith('at ')) {
        detail = candidate.slice(0, 160);
        break;
      }
    }
    entries.push(detail ? `${name} :: ${detail}` : name);
  }
  return entries;
}

child.on('close', (code) => {
  if (code !== 0 && process.env.GITHUB_ACTIONS === 'true') {
    const entries = failingEntries(output);
    if (entries.length === 0) {
      console.log(`::error::${encode(output.slice(-3000))}`);
    } else {
      const numbered = entries.map((entry, i) => `${i + 1}. ${entry}`);
      let chunk = `failing ${entries.length}:`;
      for (const line of numbered) {
        if (chunk.length + line.length + 1 > 3000) {
          console.log(`::error::${encode(chunk)}`);
          chunk = '';
        }
        chunk += `\n${line}`;
      }
      if (chunk.trim()) console.log(`::error::${encode(chunk)}`);
    }
  }
  process.exitCode = code ?? 1;
});
