#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..', '..');

function toolset(arch) {
  const vc = process.env.VCToolsInstallDir;
  const host = process.env.VSCMD_ARG_HOST_ARCH;
  if (vc && host && process.env.VSCMD_ARG_TGT_ARCH === arch && process.env.WindowsSdkDir) {
    const cl = path.join(vc, 'bin', `Host${host}`, arch, 'cl.exe');
    if (existsSync(cl)) return { cl };
  }

  const installer = process.env['ProgramFiles(x86)'] ?? process.env.ProgramFiles;
  if (installer) {
    const vswhere = path.join(installer, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    if (existsSync(vswhere)) {
      const component = arch === 'arm64' ? 'ARM64' : 'x86.x64';
      const result = spawnSync(
        vswhere,
        [
          '-latest',
          '-products',
          '*',
          '-requires',
          `Microsoft.VisualStudio.Component.VC.Tools.${component}`,
          '-property',
          'installationPath',
          '-utf8',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      if (result.error) throw result.error;
      if (result.status === 0 && result.stdout.trim()) {
        const devCmd = path.join(result.stdout.trim(), 'Common7', 'Tools', 'VsDevCmd.bat');
        if (existsSync(devCmd)) return { devCmd };
      }
    }
  }
  throw new Error(
    'MSVC and a Windows SDK are required. Install the Desktop development with C++ workload or run from its Developer Command Prompt.',
  );
}

export function compileWindowsProgram(source, output, libraries) {
  if (process.platform !== 'win32') throw new Error('The MSVC build must run on Windows.');
  const arch = { x64: 'x64', ia32: 'x86', arm64: 'arm64' }[process.arch];
  if (!arch) throw new Error(`Unsupported Windows Node architecture: ${process.arch}`);
  const tools = toolset(arch);
  const src = path.resolve(source);
  const dest = path.resolve(output);
  mkdirSync(path.dirname(dest), { recursive: true });
  const work = mkdtempSync(path.join(path.dirname(dest), '.msvc-sandbox-'));
  try {
    const options = [
      '/nologo',
      '/std:c++20',
      '/EHsc',
      '/MT',
      '/O2',
      '/W4',
      '/utf-8',
      '/guard:cf',
      '/DUNICODE',
      '/D_UNICODE',
      '/DNOMINMAX',
      '/D_WIN32_WINNT=0x0A00',
      '/Foprogram.obj',
      '/Feprogram.exe',
      `"${src}"`,
      ...libraries,
      '/link /GUARD:CF',
    ];
    // Keep paths (including spaces and Unicode) out of cmd's argument parser.
    writeFileSync(path.join(work, 'compile.rsp'), `\uFEFF${options.join('\r\n')}\r\n`, 'utf16le');
    const settings = { cwd: work, stdio: 'inherit', windowsHide: true };
    let result;
    if (tools.cl) {
      result = spawnSync(tools.cl, ['@compile.rsp'], settings);
    } else {
      const windows = process.env.SystemRoot;
      if (!windows || !path.isAbsolute(windows) || /[%"\r\n]/.test(tools.devCmd)) {
        throw new Error(
          'Use an MSVC Developer Command Prompt for this Visual Studio installation path.',
        );
      }
      const cmd = path.join(windows, 'System32', 'cmd.exe');
      const command = `""${tools.devCmd}" -no_logo -arch=${arch} -host_arch=${arch} && cl.exe @compile.rsp"`;
      result = spawnSync(cmd, ['/d', '/s', '/v:off', '/c', command], {
        ...settings,
        windowsVerbatimArguments: true,
      });
    }
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`MSVC failed (${result.signal ?? result.status}).`);
    renameSync(path.join(work, 'program.exe'), dest);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    compileWindowsProgram(
      path.join(repo, 'src', 'device', 'windows', 'native', 'sandbox.cpp'),
      path.join(repo, 'dist', 'src', 'shared', 'capyagent-sandbox.exe'),
      ['advapi32.lib', 'userenv.lib', 'ole32.lib', 'shell32.lib', 'uuid.lib', 'onecoreuap.lib'],
    );
  } catch (error) {
    console.error(`windows-sandbox: ${error.message}`);
    process.exitCode = 1;
  }
}
