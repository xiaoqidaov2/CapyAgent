#!/usr/bin/env node
/**
 * Release documentation gate for CapyAgent 0.2.x (T27).
 *
 * Validates the current user-facing docs against the repository and the
 * released command surface:
 *   1. package name/version and version references in README / release notes;
 *   2. every command entry in a code span points at an existing npm script or file;
 *   3. every relative Markdown link / image resolves (including heading anchors);
 *   4. README carries the support matrix (Windows 10/11 x64 supported + unsupported rows);
 *   5. docs/HARNESS.md has one row per capability with the 9 required columns
 *      (能力 → 调用入口 → 授权 → 实际执行者 → 消费者 → 失败终态 → 测试 → 安装场景 → 证据);
 *      rows without a production consumer must say 未交付 instead of claiming a path;
 *   6. docs/RELEASE-0.2.md carries an evidence index with 编号/场景/证据位置/状态;
 *   7. current docs contain no banned marketing claims or retired entry points.
 *
 * Usage: node scripts/check/release-docs.mjs --version 0.2.0 [--root <repo>] [--json]
 * Exit codes: 0 clean, 1 documentation violation, 2 usage/IO error.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const CURRENT_DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'docs/CONVENTIONS.md',
  'docs/HARNESS.md',
  'docs/GUI-RUNTIME.md',
  'docs/SETTINGS.md',
  'docs/LOGS.md',
  'docs/CHECKPOINT-RESUME.md',
  'docs/RECORDING.md',
  'docs/SKILL.md',
  'docs/RELEASE-0.2.md',
  'CHANGELOG.md',
];

const HARNESS_COLUMNS = [
  '能力',
  '调用入口',
  '授权',
  '实际执行者',
  '消费者',
  '失败终态',
  '测试',
  '安装场景',
  '证据',
];

const EVIDENCE_COLUMNS = ['编号', '场景', '证据位置', '状态'];

const BANNED_CLAIMS = [
  '全面赋能',
  '行业领先',
  '业界领先',
  '全球领先',
  '领先一步',
  '无缝',
  '开箱即用',
  '最强',
  '一键',
  '毫秒级',
  '降维打击',
];

const RETIRED_ENTRY_PATTERNS = [
  { pattern: /npm\s+run\s+accept:repair\b/, reason: 'accept:repair 不是 0.2.0 命令' },
  { pattern: /\bLINGYI_[A-Z0-9_]+/, reason: '当前环境变量统一为 CAPYAGENT_*' },
  { pattern: /\blingyi-frame:\/\//, reason: '当前帧协议为 capyagent-frame://' },
  { pattern: /\blingyi:[a-z]/, reason: '当前 IPC 前缀为 capyagent:' },
  { pattern: /灵弈/, reason: '当前文档统一使用 CapyAgent' },
  { pattern: /\bLingYi\b/, reason: '当前文档统一使用 CapyAgent' },
];

function parseArgs(argv) {
  const options = { version: undefined, root: undefined, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--version' || arg === '--root') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined || value.startsWith('--')) {
        return { error: `${arg} needs a value` };
      }
      options[arg.slice(2)] = value;
      continue;
    }
    return { error: `unknown argument: ${arg}` };
  }
  if (options.version === undefined) return { error: '--version <x.y.z> is required' };
  options.root = path.resolve(options.root ?? path.join(import.meta.dirname, '..', '..'));
  return options;
}

function readText(file) {
  return readFileSync(file, 'utf8');
}

/** Strip fenced code blocks so link/regex checks do not read pseudo-syntax as Markdown. */
function stripFences(markdown) {
  return markdown.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
}

/** Split a Markdown table row into trimmed cells (escaped pipes are preserved). */
function splitRow(line) {
  const trimmed = line.trim();
  const body = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutTail = body.endsWith('|') ? body.slice(0, -1) : body;
  return withoutTail.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function isSeparatorRow(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

/** Return every Markdown table as { header, rows, startLine }. */
function parseTables(markdown) {
  const lines = markdown.split(/\r?\n/);
  const tables = [];
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const next = lines[index + 1] ?? '';
    if (!line.includes('|') || !isSeparatorRow(next)) continue;
    const header = splitRow(line);
    const rows = [];
    let cursor = index + 2;
    for (; cursor < lines.length; cursor += 1) {
      const rowLine = lines[cursor] ?? '';
      if (!rowLine.includes('|') || rowLine.trim().length === 0) break;
      if (isSeparatorRow(rowLine)) continue;
      rows.push({ cells: splitRow(rowLine), line: cursor + 1 });
    }
    tables.push({ header, rows, startLine: index + 1 });
    index = cursor - 1;
  }
  return tables;
}

function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function headingAnchors(markdown) {
  const anchors = new Set();
  const seen = new Map();
  for (const line of stripFences(markdown).split(/\r?\n/)) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match === null) continue;
    const base = slugify(match[2]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function isExternal(target) {
  return (
    /^[a-z][a-z0-9+.-]*:/i.test(target) ||
    target.startsWith('mailto:') ||
    target.startsWith('//') ||
    target.startsWith('#')
  );
}

function checkVersion(root, version, problems) {
  const pkgPath = path.join(root, 'package.json');
  if (!existsSync(pkgPath)) {
    problems.push('package.json is missing');
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(readText(pkgPath));
  } catch (error) {
    problems.push(`package.json is not valid JSON: ${error.message}`);
    return;
  }
  if (pkg.name !== 'capyagent') {
    problems.push(`package.json name must be capyagent, got ${JSON.stringify(pkg.name)}`);
  }
  if (pkg.version !== version) {
    problems.push(`package.json version is ${pkg.version}, expected ${version}`);
  }
  for (const doc of ['README.md', 'docs/RELEASE-0.2.md']) {
    const file = path.join(root, doc);
    if (!existsSync(file)) {
      problems.push(`${doc} is missing`);
      continue;
    }
    if (!readText(file).includes(version)) {
      problems.push(`${doc} does not mention version ${version}`);
    }
  }
}

function checkCommands(root, doc, markdown, pkg, problems) {
  const scripts = new Set(Object.keys(pkg.scripts ?? {}));
  const text = stripFences(markdown);
  const spans = [];
  for (const match of text.matchAll(/`([^`\n]+)`/g)) spans.push(match[1]);
  for (const match of markdown.matchAll(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g)) {
    spans.push(...(match[1] ?? '').split(/\r?\n/));
  }
  for (const span of spans) {
    for (const match of span.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
      const script = match[1];
      if (!scripts.has(script)) {
        problems.push(`${doc}: npm run ${script} is not a package.json script`);
      }
    }
    for (const match of span.matchAll(/\bnpm\s+test\b/g)) {
      if (!scripts.has('test')) problems.push(`${doc}: npm test is not a package.json script`);
    }
    // `node scripts/...` and explicit scripts/*.mjs|ps1 paths must exist in the repo.
    for (const match of span.matchAll(
      /(?:^|[\s"'(])(scripts\/[A-Za-z0-9_./-]+\.(?:mjs|ps1|cjs))/g,
    )) {
      const target = match[1];
      if (!existsSync(path.join(root, ...target.split('/')))) {
        problems.push(`${doc}: referenced script does not exist: ${target}`);
      }
    }
    for (const match of span.matchAll(/\bnode\s+(?:--test\s+)?(scripts\/[A-Za-z0-9_./-]+)/g)) {
      const target = match[1].replace(/[),.;:]+$/, '');
      if (!existsSync(path.join(root, ...target.split('/')))) {
        problems.push(`${doc}: node target does not exist: ${target}`);
      }
    }
  }
}

function checkLinks(root, doc, markdown, anchorCache, problems) {
  const file = path.join(root, ...doc.split('/'));
  const dir = path.dirname(file);
  const text = stripFences(markdown);
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = match[1];
    if (raw === undefined || isExternal(raw)) continue;
    const hashIndex = raw.indexOf('#');
    const target = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const fragment = hashIndex >= 0 ? decodeURIComponent(raw.slice(hashIndex + 1)) : undefined;
    if (target.length === 0) continue;
    let decoded = target;
    try {
      decoded = decodeURI(target);
    } catch {
      problems.push(`${doc}: malformed link target ${raw}`);
      continue;
    }
    const resolved = path.resolve(dir, decoded);
    if (!existsSync(resolved)) {
      problems.push(
        `${doc}: broken relative link ${raw} (missing ${path.relative(root, resolved)})`,
      );
      continue;
    }
    if (fragment !== undefined && fragment.length > 0 && resolved.endsWith('.md')) {
      let anchors = anchorCache.get(resolved);
      if (anchors === undefined) {
        anchors = headingAnchors(readText(resolved));
        anchorCache.set(resolved, anchors);
      }
      if (!anchors.has(fragment)) {
        problems.push(`${doc}: link ${raw} points at an unknown heading #${fragment}`);
      }
    }
  }
}

function checkSupportMatrix(root, problems) {
  const readme = path.join(root, 'README.md');
  if (!existsSync(readme)) return;
  const tables = parseTables(readText(readme));
  const matrix = tables.find((table) => {
    const header = table.header.map((cell) => cell.trim());
    return (
      header.some((cell) => cell.includes('平台')) && header.some((cell) => cell.includes('状态'))
    );
  });
  if (matrix === undefined) {
    problems.push('README.md: missing support matrix table (平台 / 状态)');
    return;
  }
  let windowsSupported = false;
  let unsupported = 0;
  for (const row of matrix.rows) {
    const joined = row.cells.join(' ');
    if (/Windows\s*10\/11/i.test(joined) && /\bx64\b/i.test(joined)) {
      const status = row.cells.find((cell) => /支持|不支持/.test(cell)) ?? '';
      if (/支持/.test(status) && !/不支持/.test(status)) windowsSupported = true;
    }
    if (row.cells.some((cell) => /不支持/.test(cell))) unsupported += 1;
  }
  if (!windowsSupported) {
    problems.push('README.md: support matrix must mark Windows 10/11 x64 as supported');
  }
  if (unsupported === 0) {
    problems.push('README.md: support matrix must list unsupported platforms explicitly');
  }
}

function mentionPaths(cell) {
  return [...cell.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1])
    .filter((value) => /^[A-Za-z0-9_./-]+$/.test(value));
}

function checkHarness(root, problems) {
  const file = path.join(root, 'docs', 'HARNESS.md');
  if (!existsSync(file)) {
    problems.push('docs/HARNESS.md is missing');
    return;
  }
  const tables = parseTables(readText(file));
  const table = tables.find((candidate) => {
    const header = candidate.header.map((cell) => cell.trim());
    return HARNESS_COLUMNS.every((column, index) => header[index] === column);
  });
  if (table === undefined) {
    problems.push(
      `docs/HARNESS.md: missing 9-column capability table (${HARNESS_COLUMNS.join(' → ')})`,
    );
    return;
  }
  if (table.header.length !== HARNESS_COLUMNS.length) {
    problems.push(
      `docs/HARNESS.md: capability table has ${table.header.length} columns, expected ${HARNESS_COLUMNS.length}`,
    );
  }
  if (table.rows.length === 0) {
    problems.push('docs/HARNESS.md: capability table has no rows');
    return;
  }
  for (const row of table.rows) {
    if (row.cells.length !== HARNESS_COLUMNS.length) {
      problems.push(
        `docs/HARNESS.md:${row.line}: expected ${HARNESS_COLUMNS.length} cells, got ${row.cells.length}`,
      );
      continue;
    }
    const cells = Object.fromEntries(
      HARNESS_COLUMNS.map((name, index) => [name, row.cells[index]]),
    );
    const capability = cells['能力'] || '(unnamed)';
    const delivered = cells['调用入口'] !== '未交付';
    const consumerDelivered = cells['消费者'] !== '未交付';
    if (delivered !== consumerDelivered) {
      problems.push(
        `docs/HARNESS.md:${row.line}: ${capability}: 调用入口 and 消费者 must agree on 未交付`,
      );
      continue;
    }
    if (!delivered) {
      if (cells['实际执行者'] !== '未交付' && cells['实际执行者'].length === 0) {
        problems.push(`docs/HARNESS.md:${row.line}: ${capability}: empty 实际执行者`);
      }
      continue;
    }
    for (const column of [
      '调用入口',
      '授权',
      '实际执行者',
      '消费者',
      '失败终态',
      '测试',
      '安装场景',
      '证据',
    ]) {
      if (cells[column].length === 0 || cells[column] === '—') {
        problems.push(`docs/HARNESS.md:${row.line}: ${capability}: empty ${column}`);
      }
    }
    const testPaths = mentionPaths(cells['测试']);
    if (!testPaths.some((target) => existsSync(path.join(root, ...target.split('/'))))) {
      problems.push(
        `docs/HARNESS.md:${row.line}: ${capability}: 测试 must cite an existing repo path`,
      );
    }
    const evidencePaths = mentionPaths(cells['证据']);
    const evidenceOk = evidencePaths.some(
      (target) => target.startsWith('E/T') || existsSync(path.join(root, ...target.split('/'))),
    );
    if (!evidenceOk) {
      problems.push(
        `docs/HARNESS.md:${row.line}: ${capability}: 证据 must cite an existing path or E/Tnn root`,
      );
    }
  }
}

function checkEvidenceIndex(root, problems) {
  const file = path.join(root, 'docs', 'RELEASE-0.2.md');
  if (!existsSync(file)) {
    problems.push('docs/RELEASE-0.2.md is missing');
    return;
  }
  const tables = parseTables(readText(file));
  const table = tables.find((candidate) => {
    const header = candidate.header.map((cell) => cell.trim());
    return EVIDENCE_COLUMNS.every((column) => header.includes(column));
  });
  if (table === undefined) {
    problems.push(
      `docs/RELEASE-0.2.md: missing evidence index table with columns ${EVIDENCE_COLUMNS.join('/')}`,
    );
    return;
  }
  const index = Object.fromEntries(table.header.map((name, position) => [name, position]));
  if (table.rows.length === 0) {
    problems.push('docs/RELEASE-0.2.md: evidence index has no rows');
    return;
  }
  for (const row of table.rows) {
    if (row.cells.length !== table.header.length) {
      problems.push(
        `docs/RELEASE-0.2.md:${row.line}: expected ${table.header.length} cells, got ${row.cells.length}`,
      );
      continue;
    }
    const id = row.cells[index['编号']] ?? '(no id)';
    const evidence = row.cells[index['证据位置']] ?? '';
    const status = row.cells[index['状态']] ?? '';
    if (evidence.length === 0)
      problems.push(`docs/RELEASE-0.2.md:${row.line}: ${id}: empty 证据位置`);
    if (status.length === 0) problems.push(`docs/RELEASE-0.2.md:${row.line}: ${id}: empty 状态`);
    const cited = mentionPaths(evidence);
    const ok = cited.some(
      (target) => target.startsWith('E/T') || existsSync(path.join(root, ...target.split('/'))),
    );
    if (cited.length > 0 && !ok) {
      problems.push(
        `docs/RELEASE-0.2.md:${row.line}: ${id}: evidence path does not exist (${cited.join(', ')})`,
      );
    }
  }
}

function checkCopy(root, problems) {
  for (const doc of CURRENT_DOCS) {
    const file = path.join(root, ...doc.split('/'));
    if (!existsSync(file)) {
      problems.push(`${doc} is missing`);
      continue;
    }
    const text = readText(file);
    for (const phrase of BANNED_CLAIMS) {
      if (text.includes(phrase)) {
        problems.push(`${doc}: banned unverified claim "${phrase}"`);
      }
    }
    for (const { pattern, reason } of RETIRED_ENTRY_PATTERNS) {
      if (pattern.test(text)) {
        problems.push(`${doc}: ${reason}`);
      }
    }
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help === true) {
    console.log(
      'usage: node scripts/check/release-docs.mjs --version <x.y.z> [--root <repo>] [--json]',
    );
    return 0;
  }
  if (parsed.error !== undefined) {
    console.error(`[release-docs] ${parsed.error}`);
    return 2;
  }
  const root = parsed.root;
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`[release-docs] root is not a directory: ${root}`);
    return 2;
  }
  let pkg;
  try {
    pkg = JSON.parse(readText(path.join(root, 'package.json')));
  } catch (error) {
    console.error(`[release-docs] cannot read package.json: ${error.message}`);
    return 2;
  }

  const checks = [];
  const run = (name, fn) => {
    const before = problems.length;
    fn();
    checks.push({ name, ok: problems.length === before, problems: problems.slice(before) });
  };
  const problems = [];

  run('version', () => checkVersion(root, parsed.version, problems));
  run('copy', () => checkCopy(root, problems));
  run('commands', () => {
    for (const doc of CURRENT_DOCS) {
      const file = path.join(root, ...doc.split('/'));
      if (existsSync(file)) checkCommands(root, doc, readText(file), pkg, problems);
    }
  });
  run('links', () => {
    const anchors = new Map();
    for (const doc of CURRENT_DOCS) {
      const file = path.join(root, ...doc.split('/'));
      if (existsSync(file)) checkLinks(root, doc, readText(file), anchors, problems);
    }
  });
  run('support-matrix', () => checkSupportMatrix(root, problems));
  run('harness-table', () => checkHarness(root, problems));
  run('evidence-index', () => checkEvidenceIndex(root, problems));

  const ok = problems.length === 0;
  if (parsed.json) {
    console.log(JSON.stringify({ ok, version: parsed.version, root, checks, problems }, null, 2));
  } else if (ok) {
    for (const check of checks) console.log(`OK   ${check.name}`);
    console.log(
      `[release-docs] OK — ${CURRENT_DOCS.length} docs match CapyAgent ${parsed.version}`,
    );
  } else {
    for (const check of checks) {
      console.log(`${check.ok ? 'OK  ' : 'FAIL'} ${check.name}`);
    }
    for (const problem of problems) console.error(`[release-docs] ${problem}`);
    console.error(`[release-docs] FAIL — ${problems.length} problem(s)`);
  }
  return ok ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[release-docs] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
