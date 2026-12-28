#!/usr/bin/env node
/**
 * CapyAgent 0.2.0 candidate / promotion gate (T28).
 *
 * Pure Node built-ins only: this script is safe to run from a Cloud Shell or a
 * release runner without importing application code. It reads a flat candidate
 * directory and rejects mixed, stale or incomplete bundles:
 *   - wrong SHA / version / identity;
 *   - missing OS × mode acceptance report;
 *   - old or inconsistent SBOM;
 *   - missing/invalid signatures;
 *   - critical skips;
 *   - missing checklist entries;
 *   - checksum mismatch or files not covered by SHA256SUMS.
 *
 * Usage:
 *   node scripts/check/release-020.mjs --dir <dir> --sha <40-hex> --phase candidate|promotion [--json]
 * Exit codes: 0 valid, 1 rejected bundle, 2 usage/IO error.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PRODUCT = 'CapyAgent';
export const VERSION = '0.2.0';
export const TAG = 'v0.2.0';
export const INSTALLER_NAME = `CapyAgent-${VERSION}-setup.exe`;
export const SOURCE_NAME = `CapyAgent-${VERSION}-source.zip`;

/** Flat candidate bundle contract (T29/T30). */
export const REQUIRED_FILES = [
  INSTALLER_NAME,
  SOURCE_NAME,
  'SBOM.json',
  'BUILD-INFO.json',
  'THIRD_PARTY_NOTICES.md',
  'NOTICE',
  'compliance.zip',
  'acceptance.json',
  'release-notes.md',
  'manifest.json',
  'SHA256SUMS',
];

const MANIFEST_COVERED = REQUIRED_FILES.filter(
  (name) => name !== 'manifest.json' && name !== 'SHA256SUMS',
);

export const REQUIRED_CHECKLIST = [
  'identity',
  'sha',
  'signatures',
  'sbom',
  'compliance',
  'windows-matrix',
  'checksums',
  'cleanup',
];

export const REQUIRED_MATRIX = [
  { os: 'win10-x64', mode: 'Clean' },
  { os: 'win10-x64', mode: 'Upgrade' },
  { os: 'win11-x64', mode: 'Clean' },
  { os: 'win11-x64', mode: 'Upgrade' },
];

export const REQUIRED_SIGNATURE_TARGETS = ['app', 'uninstaller', 'installer'];

const CRITICAL_SCENARIO = /^(W\d{2}|G-REVIEW|R\d{2})$/i;

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function readJsonFile(file, problems, label) {
  if (!existsSync(file)) {
    problems.push(`${label} is missing`);
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    problems.push(`${label} is not valid JSON: ${error.message}`);
    return undefined;
  }
}

function checkSignature(manifest, problems) {
  const signatures = Array.isArray(manifest.signatures) ? manifest.signatures : [];
  const signer = typeof manifest.signerSubject === 'string' ? manifest.signerSubject : '';
  if (signer.length === 0) {
    problems.push('manifest.signerSubject is missing');
  }
  for (const target of REQUIRED_SIGNATURE_TARGETS) {
    const matches = signatures.filter((entry) => isRecord(entry) && entry.target === target);
    if (matches.length !== 1) {
      problems.push(`signature for ${target} must appear exactly once (got ${matches.length})`);
      continue;
    }
    const entry = matches[0];
    if (entry.status !== 'Valid') {
      problems.push(`signature for ${target} is not Valid: ${String(entry.status)}`);
    }
    if (typeof entry.subject !== 'string' || entry.subject.length === 0) {
      problems.push(`signature for ${target} has no subject`);
    } else if (signer.length > 0 && entry.subject !== signer) {
      problems.push(`signature for ${target} subject does not match manifest signer`);
    }
    if (
      typeof entry.certificateThumbprint !== 'string' ||
      !/^[0-9a-f]{40,64}$/i.test(entry.certificateThumbprint)
    ) {
      problems.push(`signature for ${target} has no certificate thumbprint`);
    }
    if (entry.timestamped !== true) {
      problems.push(`signature for ${target} is missing a trusted timestamp`);
    }
  }
}

function checkCriticalSkips(list, where, problems) {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (!isRecord(entry)) {
      problems.push(`${where}: skip entry must be an object`);
      continue;
    }
    const scenario = typeof entry.scenario === 'string' ? entry.scenario : '';
    const status = String(entry.status ?? '').toLowerCase();
    const skipped = status === 'skip' || status === 'skipped';
    if (!skipped) continue;
    const critical =
      entry.critical === true ||
      entry.severity === 'critical' ||
      CRITICAL_SCENARIO.test(scenario) ||
      entry.critical === undefined;
    if (critical) {
      problems.push(`${where}: critical skip is not allowed (${scenario || 'unnamed'})`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      problems.push(`${where}: skip ${scenario || 'unnamed'} has no reason`);
    }
  }
}

function checkAcceptance(acceptance, expectedSha, problems) {
  if (!isRecord(acceptance)) {
    problems.push('acceptance.json must be an object');
    return;
  }
  if (acceptance.schemaVersion !== 1) problems.push('acceptance.schemaVersion must be 1');
  if (acceptance.version !== VERSION) {
    problems.push(`acceptance.version must be ${VERSION} (got ${String(acceptance.version)})`);
  }
  if (typeof acceptance.sha !== 'string' || acceptance.sha.toLowerCase() !== expectedSha) {
    problems.push('acceptance.sha does not match the candidate SHA');
  }
  if (acceptance.status !== 'passed') {
    problems.push(`acceptance.status must be passed (got ${String(acceptance.status)})`);
  }

  const checklist = isRecord(acceptance.checklist) ? acceptance.checklist : undefined;
  if (checklist === undefined) {
    problems.push('acceptance.checklist is missing');
  } else {
    for (const key of REQUIRED_CHECKLIST) {
      const value = checklist[key];
      if (value !== true && value !== 'pass' && value !== 'passed') {
        problems.push(`acceptance.checklist is missing or failed: ${key}`);
      }
    }
  }

  const matrix = Array.isArray(acceptance.matrix) ? acceptance.matrix : [];
  for (const required of REQUIRED_MATRIX) {
    const cell = matrix.find(
      (entry) =>
        isRecord(entry) &&
        String(entry.os ?? '').toLowerCase() === required.os.toLowerCase() &&
        String(entry.mode ?? '').toLowerCase() === required.mode.toLowerCase(),
    );
    const label = `${required.os}/${required.mode}`;
    if (cell === undefined) {
      problems.push(`acceptance.matrix is missing ${label}`);
      continue;
    }
    if (cell.status !== 'passed') {
      problems.push(`acceptance.matrix ${label} is not passed (${String(cell.status)})`);
    }
    if (typeof cell.reportSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(cell.reportSha256)) {
      problems.push(`acceptance.matrix ${label} has no reportSha256`);
    }
    if (!Array.isArray(cell.evidenceIds) || cell.evidenceIds.length === 0) {
      problems.push(`acceptance.matrix ${label} has no evidenceIds`);
    }
    checkCriticalSkips(cell.skips, `acceptance.matrix ${label}.skips`, problems);
  }

  if (!Array.isArray(acceptance.skipMatrix)) {
    problems.push('acceptance.skipMatrix is missing');
  } else {
    checkCriticalSkips(acceptance.skipMatrix, 'acceptance.skipMatrix', problems);
  }
}

function checkSbom(sbom, expectedSha, problems) {
  if (!isRecord(sbom)) {
    problems.push('SBOM.json must be an object');
    return;
  }
  if (sbom.bomFormat !== 'CycloneDX') problems.push('SBOM.bomFormat must be CycloneDX');
  if (sbom.specVersion !== '1.5') {
    problems.push(`SBOM.specVersion must be 1.5 (got ${String(sbom.specVersion)})`);
  }
  const component = isRecord(sbom.metadata) ? sbom.metadata.component : undefined;
  if (!isRecord(component)) {
    problems.push('SBOM.metadata.component is missing');
  } else {
    if (component.version !== VERSION) {
      problems.push(`SBOM version is ${String(component.version)}, expected ${VERSION}`);
    }
    if (component.name !== 'capyagent') {
      problems.push(`SBOM component name is ${String(component.name)}, expected capyagent`);
    }
    const properties = Array.isArray(component.properties) ? component.properties : [];
    const commit = properties.find((entry) => isRecord(entry) && entry.name === 'capyagent:commit');
    if (commit === undefined || String(commit.value ?? '').toLowerCase() !== expectedSha) {
      problems.push('SBOM capyagent:commit does not match the candidate SHA');
    }
  }
  const components = Array.isArray(sbom.components) ? sbom.components : [];
  if (components.length === 0) problems.push('SBOM.components is empty');
  if (
    components.some(
      (entry) => isRecord(entry) && typeof entry.name === 'string' && /directml/i.test(entry.name),
    )
  ) {
    problems.push('SBOM contains forbidden DirectML component');
  }
  if (
    !components.some(
      (entry) =>
        isRecord(entry) && typeof entry.name === 'string' && /maa|electron|pi-ai/i.test(entry.name),
    )
  ) {
    problems.push('SBOM does not list the expected Maa/Electron/pi-ai runtime components');
  }
}

function checkBuildInfo(buildInfo, expectedSha, problems) {
  if (!isRecord(buildInfo)) {
    problems.push('BUILD-INFO.json must be an object');
    return;
  }
  if (!String(buildInfo.product ?? '').includes('CapyAgent')) {
    problems.push(`BUILD-INFO.json product is not CapyAgent: ${String(buildInfo.product)}`);
  }
  if (buildInfo.version !== VERSION) {
    problems.push(`BUILD-INFO.json version is ${String(buildInfo.version)}, expected ${VERSION}`);
  }
  if (typeof buildInfo.commit !== 'string' || buildInfo.commit.toLowerCase() !== expectedSha) {
    problems.push('BUILD-INFO.json commit does not match the candidate SHA');
  }
}

function parseChecksums(text, problems) {
  const entries = new Map();
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s+[* ]?(.+)$/i.exec(line.trim());
    if (match === null) {
      problems.push(`SHA256SUMS has a malformed line: ${line.slice(0, 80)}`);
      continue;
    }
    const hash = (match[1] ?? '').toLowerCase();
    const name = match[2] ?? '';
    if (name.includes('/') || name.includes('\\') || name.includes('..')) {
      problems.push(`SHA256SUMS entry must be a flat file name: ${name}`);
      continue;
    }
    if (!REQUIRED_FILES.includes(name)) {
      problems.push(`SHA256SUMS lists an unexpected file: ${name}`);
      continue;
    }
    if (entries.has(name)) {
      problems.push(`SHA256SUMS lists ${name} twice`);
      continue;
    }
    entries.set(name, hash);
  }
  return entries;
}

function validateFiles(dir, manifest, expectedSha, problems) {
  const actualFiles = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  for (const name of actualFiles) {
    if (!REQUIRED_FILES.includes(name)) {
      problems.push(`unexpected file in candidate bundle (mixed bundle): ${name}`);
    }
  }
  for (const name of REQUIRED_FILES) {
    const file = path.join(dir, name);
    if (!existsSync(file) || !statSync(file).isFile()) {
      problems.push(`required candidate file is missing: ${name}`);
    }
  }
  for (const name of MANIFEST_COVERED) {
    const file = path.join(dir, name);
    if (!existsSync(file) || !statSync(file).isFile()) continue;
    if (manifest.bytes !== undefined || Array.isArray(manifest.files)) {
      const entry = (Array.isArray(manifest.files) ? manifest.files : []).find(
        (item) => isRecord(item) && item.name === name,
      );
      if (entry === undefined) {
        problems.push(`manifest.files is missing ${name}`);
      } else {
        if (entry.bytes !== statSync(file).size) {
          problems.push(`manifest size mismatch for ${name}`);
        }
        if (String(entry.sha256 ?? '').toLowerCase() !== sha256File(file)) {
          problems.push(`manifest hash mismatch for ${name}`);
        }
      }
    }
  }

  const manifestNames = new Set(
    (Array.isArray(manifest.files) ? manifest.files : [])
      .filter((item) => isRecord(item) && typeof item.name === 'string')
      .map((item) => item.name),
  );
  for (const name of manifestNames) {
    if (!REQUIRED_FILES.includes(name) || name === 'manifest.json' || name === 'SHA256SUMS') {
      problems.push(`manifest.files lists an unexpected file: ${name}`);
    }
  }

  const sumsPath = path.join(dir, 'SHA256SUMS');
  if (!existsSync(sumsPath)) return;
  const sums = parseChecksums(readFileSync(sumsPath, 'utf8'), problems);
  for (const name of REQUIRED_FILES) {
    if (name === 'SHA256SUMS') continue;
    if (!sums.has(name)) {
      problems.push(`SHA256SUMS does not cover ${name}`);
    } else {
      const file = path.join(dir, name);
      if (existsSync(file) && statSync(file).isFile()) {
        const actual = sha256File(file);
        if (sums.get(name) !== actual) {
          problems.push(`SHA256SUMS mismatch for ${name}`);
        }
      }
    }
  }
  for (const [name] of sums) {
    if (name === 'manifest.json') continue;
    const manifestEntry = (Array.isArray(manifest.files) ? manifest.files : []).find(
      (item) => isRecord(item) && item.name === name,
    );
    if (
      manifestEntry !== undefined &&
      String(manifestEntry.sha256 ?? '').toLowerCase() !== sums.get(name)
    ) {
      problems.push(`manifest and SHA256SUMS disagree on ${name}`);
    }
  }
}

export function validateReleaseBundle(options) {
  const problems = [];
  const dir = path.resolve(options.dir);
  const sha = String(options.sha ?? '').toLowerCase();
  const phase = options.phase ?? 'candidate';

  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return {
      ok: false,
      problems: [`--sha must be a 40-character commit SHA (got ${options.sha})`],
    };
  }
  if (phase !== 'candidate' && phase !== 'promotion') {
    return { ok: false, problems: [`--phase must be candidate or promotion (got ${phase})`] };
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, problems: [`candidate directory not found: ${dir}`] };
  }

  const manifest = readJsonFile(path.join(dir, 'manifest.json'), problems, 'manifest.json');
  if (!isRecord(manifest)) {
    return { ok: false, problems };
  }
  if (manifest.schemaVersion !== 1) problems.push('manifest.schemaVersion must be 1');
  if (manifest.product !== PRODUCT) {
    problems.push(`manifest.product must be ${PRODUCT} (got ${String(manifest.product)})`);
  }
  if (manifest.version !== VERSION) {
    problems.push(`manifest.version must be ${VERSION} (got ${String(manifest.version)})`);
  }
  if (typeof manifest.sha !== 'string' || manifest.sha.toLowerCase() !== sha) {
    problems.push('manifest.sha does not match --sha');
  }
  if (
    (typeof manifest.repositoryId !== 'string' && typeof manifest.repositoryId !== 'number') ||
    String(manifest.repositoryId ?? '').length === 0
  ) {
    problems.push('manifest.repositoryId is missing');
  }
  if (!Number.isInteger(manifest.workflowRunId) || manifest.workflowRunId <= 0) {
    problems.push('manifest.workflowRunId is missing');
  }
  if (!Number.isInteger(manifest.workflowAttempt) || manifest.workflowAttempt <= 0) {
    problems.push('manifest.workflowAttempt is missing');
  }

  checkSignature(manifest, problems);

  if (phase === 'promotion') {
    if (manifest.tag !== TAG) problems.push(`promotion requires tag ${TAG}`);
    const approval = isRecord(manifest.approval) ? manifest.approval : undefined;
    if (approval === undefined) {
      problems.push('promotion requires manifest.approval');
    } else {
      if (typeof approval.ticket !== 'string' || approval.ticket.trim().length === 0) {
        problems.push('promotion approval.ticket is missing');
      }
      if (typeof approval.approvedSha !== 'string' || approval.approvedSha.toLowerCase() !== sha) {
        problems.push('promotion approval.approvedSha does not match --sha');
      }
    }
  }

  checkAcceptance(
    readJsonFile(path.join(dir, 'acceptance.json'), problems, 'acceptance.json'),
    sha,
    problems,
  );
  checkSbom(readJsonFile(path.join(dir, 'SBOM.json'), problems, 'SBOM.json'), sha, problems);
  checkBuildInfo(
    readJsonFile(path.join(dir, 'BUILD-INFO.json'), problems, 'BUILD-INFO.json'),
    sha,
    problems,
  );
  validateFiles(dir, manifest, sha, problems);

  return { ok: problems.length === 0, problems, manifest };
}

function parseArgs(argv) {
  const options = { dir: undefined, sha: undefined, phase: 'candidate', json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--dir' || arg === '--sha' || arg === '--phase') {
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
  if (options.dir === undefined) return { error: '--dir <dir> is required' };
  if (options.sha === undefined) return { error: '--sha <40-hex commit sha> is required' };
  return options;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help === true) {
    console.log(
      'usage: node scripts/check/release-020.mjs --dir <dir> --sha <40-hex> --phase candidate|promotion [--json]',
    );
    return 0;
  }
  if (parsed.error !== undefined) {
    console.error(`[release-020] ${parsed.error}`);
    return 2;
  }
  const result = validateReleaseBundle(parsed);
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(
      `[release-020] OK — ${PRODUCT} ${VERSION} ${parsed.phase} bundle sha256-sum verified (${String(parsed.sha).toLowerCase()})`,
    );
  } else {
    console.error(`[release-020] FAIL — ${result.problems.length} problem(s):`);
    for (const problem of result.problems) console.error(`  - ${problem}`);
  }
  return result.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href ===
    pathToFileURL(fileURLToPath(import.meta.url)).href;

if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`[release-020] error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
