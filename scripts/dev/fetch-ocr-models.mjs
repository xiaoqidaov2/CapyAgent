#!/usr/bin/env node
/**
 * 下载 MaaFramework 使用的 PP-OCR 模型（det.onnx / rec.onnx / keys.txt）。
 *
 * 默认落到 `resources/maa/ocr`，该目录被 .gitignore 排除：ONNX 不进 git。
 * `CAPYAGENT_OCR_MODELS` 可覆盖目标目录，识别运行时读同一个变量。
 *
 * 用法：
 *   node scripts/dev/fetch-ocr-models.mjs [--dest <dir>] [--force]
 */
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE_URL = 'https://github.com/MaaXYZ/MaaCommonAssets/raw/main/OCR/ppocr_v3/zh_cn';
// 固定上游 OCR/ppocr_v3/zh_cn 的完整性基线；上游一旦变动，下载必须硬失败而不是静默换模型。
const FILES = [
  {
    name: 'det.onnx',
    sha256: '92290f6e259d7fb3966ec87e8c781204e8afed2c88a4cd32fd01c12ca3aeaca9',
  },
  {
    name: 'rec.onnx',
    sha256: '1b4492733ea1c53319f42df2d26a30203425dddb445c9db786d0735189aa6e6b',
  },
  {
    name: 'keys.txt',
    sha256: '28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7',
  },
];
const REQUEST_TIMEOUT_MS = 900_000;

function usage(message) {
  if (message !== undefined) console.error(message);
  console.error('usage: node scripts/dev/fetch-ocr-models.mjs [--dest <dir>] [--force]');
  process.exit(2);
}

function parseArgs(argv) {
  const options = { force: false, dest: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      options.force = true;
    } else if (arg === '--dest') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) usage('--dest needs a directory');
      options.dest = path.resolve(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      usage();
    } else {
      usage(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function download(url, dest) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok || response.body === null) {
    throw new Error(`GET ${url} failed: HTTP ${response.status} ${response.statusText}`);
  }
  const expected = Number(response.headers.get('content-length') ?? '0');
  const encoded = response.headers.get('content-encoding') !== null;
  const part = `${dest}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
  const size = statSync(part).size;
  // fetch 会自动解压 gzip；此时 content-length 是压缩后长度，不能拿来比对解压后的文件。
  if (!encoded && expected > 0 && size !== expected) {
    rmSync(part, { force: true });
    throw new Error(`GET ${url} truncated: expected ${expected} bytes, got ${size}`);
  }
  renameSync(part, dest);
  return size;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// 校验失败时删除文件，避免下一次运行把损坏/被替换的模型当缓存跳过。
async function assertSha256(target, expected) {
  const actual = await sha256File(target);
  if (actual === expected) return;
  rmSync(target, { force: true });
  throw new Error(
    `sha256 mismatch: expected ${expected}, got ${actual}; deleted ${target} (rerun to redownload)`,
  );
}

const options = parseArgs(process.argv.slice(2));
const dest =
  options.dest ??
  path.resolve(
    process.env.CAPYAGENT_OCR_MODELS?.trim() || path.join(ROOT, 'resources', 'maa', 'ocr'),
  );
mkdirSync(dest, { recursive: true });
console.log(`models -> ${dest}`);

let failed = false;
for (const { name, sha256 } of FILES) {
  const target = path.join(dest, name);
  try {
    if (!options.force && existsSync(target) && statSync(target).size > 0) {
      await assertSha256(target, sha256);
      const cached = statSync(target).size;
      console.log(`skip ${name} (${cached} bytes, sha256 ok, use --force to redownload)`);
      continue;
    }
    const size = await download(`${BASE_URL}/${name}`, target);
    await assertSha256(target, sha256);
    console.log(`ok   ${name} (${size} bytes, sha256 ${sha256})`);
  } catch (error) {
    failed = true;
    console.error(`fail ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

process.exitCode = failed ? 1 : 0;
