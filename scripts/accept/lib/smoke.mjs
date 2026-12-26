/**
 * 打包产物冒烟（TRD §8.7）：`<product>/CapyAgent.exe --smoke`。
 *
 * Windows GUI 子系统进程没有可靠 stdout，结果以 `CAPYAGENT_SMOKE_OUT` 指向的 JSON
 * 文件和退出码为准。本模块只负责跑一次并读回结果，不做判定。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

export function smokeExe(productDir) {
  return path.join(productDir, 'CapyAgent.exe');
}

export async function runSmoke(exe, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const outFile = options.outFile ?? path.join(path.dirname(exe), 'smoke-result.json');
  rmSync(outFile, { force: true });

  const env = { ...process.env, CAPYAGENT_SMOKE_OUT: outFile };
  // 冒烟只验证原生模块与 pi-ai 加载；不把本机模型密钥带进子进程。
  delete env.CAPYAGENT_API_KEY;

  const child = spawn(exe, ['--smoke'], {
    cwd: path.dirname(exe),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const outcome = await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ exitCode: null, signal: 'timeout', timedOut: true });
    }, timeoutMs);
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: null, signal: 'spawn-error', error: error.message, timedOut: false });
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, signal, timedOut: false });
    });
  });

  let result;
  if (existsSync(outFile)) {
    try {
      result = JSON.parse(readFileSync(outFile, 'utf8'));
    } catch (error) {
      result = { parseError: error instanceof Error ? error.message : String(error) };
    }
  }

  return { ...outcome, result, stdout, stderr, outFile };
}

/** 冒烟是否真的成功：退出码 0、JSON ok、Maa 版本可读。 */
export function smokePassed(smoke) {
  return (
    smoke.exitCode === 0 &&
    smoke.result?.ok === true &&
    typeof smoke.result?.maaFrameworkVersion?.major === 'number' &&
    typeof smoke.result?.maaFrameworkVersion?.minor === 'number' &&
    typeof smoke.result?.maaFrameworkVersion?.patch === 'number'
  );
}

export function maaVersionString(smoke) {
  const version = smoke.result?.maaFrameworkVersion;
  return version === undefined ? undefined : `${version.major}.${version.minor}.${version.patch}`;
}
