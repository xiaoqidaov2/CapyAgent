import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const repo = path.resolve(import.meta.dirname, '..', '..');
const setupError = 'capyagent-sandbox: isolation unavailable\r\n';
const fakeCredential = 'synthetic-mcp-test-value';
const baseEnv = { SystemRoot: process.env.SystemRoot };

// This parent can open the owned marker and give its handle to the helper. Check the
// launched target cannot identify that same file by handle, and cannot obtain
// memory or duplicate-handle access to the test parent. No external targets.
const handleProbe = String.raw`
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <cstdlib>
#include <iostream>
#include <string>

int wmain(int argc, wchar_t** argv) {
    if (argc == 3 && std::wstring(argv[1]) == L"-e") {
        std::cout << "unexpected ambient Node\n";
        return 0;
    }
    if (argc == 3 && std::wstring(argv[1]) == L"acl") {
        PSECURITY_DESCRIPTOR sd = nullptr;
        const DWORD flags = DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION;
        if (GetNamedSecurityInfoW(argv[2], SE_FILE_OBJECT, flags, nullptr, nullptr,
                                 nullptr, nullptr, &sd) != ERROR_SUCCESS) return 90;
        LPWSTR sddl = nullptr;
        if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1, flags,
                                                                  &sddl, nullptr)) return 91;
        std::wcout << sddl << L'\n';
        LocalFree(sddl);
        LocalFree(sd);
        return 0;
    }
    if (argc == 3 && std::wstring(argv[1]) == L"recreate") {
        const auto failed = [](const char* operation) {
            const DWORD error = GetLastError();
            std::cerr << operation << ": " << error << '\n';
            return 89;
        };
        if (!DeleteFileW(argv[2])) return failed("DeleteFileW");
        HANDLE file = CreateFileW(argv[2], GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) return failed("CreateFileW(CREATE_NEW)");
        constexpr char text[] = "replacement";
        DWORD written = 0;
        const int result = WriteFile(file, text, sizeof(text) - 1, &written, nullptr) && written == sizeof(text) - 1
            ? 0 : failed("WriteFile");
        CloseHandle(file);
        return result;
    }
    if (argc == 7 && std::wstring(argv[1]) == L"check") {
        const HANDLE marker = reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[2], nullptr, 10)));
        BY_HANDLE_FILE_INFORMATION info{};
        if (GetFileInformationByHandle(marker, &info) &&
            info.dwVolumeSerialNumber == wcstoul(argv[3], nullptr, 10) &&
            info.nFileIndexHigh == wcstoul(argv[4], nullptr, 10) &&
            info.nFileIndexLow == wcstoul(argv[5], nullptr, 10)) return 92;
        const DWORD parent_pid = wcstoul(argv[6], nullptr, 10);
        for (DWORD right : {PROCESS_VM_READ, PROCESS_DUP_HANDLE}) {
            HANDLE parent = OpenProcess(right, FALSE, parent_pid);
            if (parent) {
                CloseHandle(parent);
                return 93;
            }
        }
        std::cout << "handles confined\n";
        return 0;
    }
    if (argc != 4 || std::wstring(argv[1]) != L"launch") return 94;
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    HANDLE marker = CreateFileW(argv[3], GENERIC_READ, FILE_SHARE_READ, &sa, OPEN_EXISTING,
                                FILE_ATTRIBUTE_NORMAL, nullptr);
    BY_HANDLE_FILE_INFORMATION info{};
    if (marker == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(marker, &info)) return 95;
    auto quote = [](const wchar_t* arg) { return L"\"" + std::wstring(arg) + L"\""; };
    std::wstring command = quote(argv[2]) + L" stdio -- " + quote(argv[0]) + L" check " +
        std::to_wstring(reinterpret_cast<UINT_PTR>(marker)) + L" " +
        std::to_wstring(info.dwVolumeSerialNumber) + L" " + std::to_wstring(info.nFileIndexHigh) + L" " +
        std::to_wstring(info.nFileIndexLow) + L" " + std::to_wstring(GetCurrentProcessId());
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    const auto inherit = [](DWORD slot, HANDLE& out) {
        return DuplicateHandle(GetCurrentProcess(), GetStdHandle(slot), GetCurrentProcess(),
                               &out, 0, TRUE, DUPLICATE_SAME_ACCESS);
    };
    if (!inherit(STD_INPUT_HANDLE, startup.hStdInput) || !inherit(STD_OUTPUT_HANDLE, startup.hStdOutput) ||
        !inherit(STD_ERROR_HANDLE, startup.hStdError)) return 96;
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(argv[2], command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                        nullptr, nullptr, &startup, &child)) return 97;
    CloseHandle(child.hThread);
    WaitForSingleObject(child.hProcess, INFINITE);
    DWORD code = 98;
    GetExitCodeProcess(child.hProcess, &code);
    CloseHandle(child.hProcess);
    CloseHandle(marker);
    for (HANDLE stream : {startup.hStdInput, startup.hStdOutput, startup.hStdError}) CloseHandle(stream);
    return static_cast<int>(code);
}
`;

function start(executable, args, { cwd, env = baseEnv, input }) {
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.setEncoding('utf8');
  child.stdout.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  // A fail-closed launch can finish before the test writes to stdin.
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => {
    child.kill();
    child.stdout.destroy();
    child.stderr.destroy();
  }, 8_000).unref();
  const finished = once(child, 'close').then(([code, signal]) => ({
    code,
    signal,
    stdout,
    stderr,
  }));
  finished.then(
    () => clearTimeout(timer),
    () => clearTimeout(timer),
  );
  return { child, finished };
}

async function waitUntil(predicate, description) {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await delay(25);
  }
}

function exited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    throw error;
  }
}

test('Windows sandbox helper and real process policy', {
  skip: process.platform !== 'win32',
}, async (t) => {
  // Build and run on a single volume in a private fixture, not against shared dist.
  const root = realpathSync(mkdtempSync(path.join(repo, 'windows sandbox test ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { compileWindowsProgram } = await import('../build/windows-sandbox.mjs');
  const { sandboxPlugin } = await import('../../src/shared/sandbox.ts');
  const helper = path.join(root, 'capyagent-sandbox.exe');
  compileWindowsProgram(path.join(repo, 'src/device/windows/native/sandbox.cpp'), helper, [
    'advapi32.lib',
    'userenv.lib',
    'ole32.lib',
    'shell32.lib',
    'uuid.lib',
    'onecoreuap.lib',
  ]);
  // Use an owned Node copy without depending on the installed runtime's ACLs.
  const runtime = path.join(root, 'runtime with spaces');
  mkdirSync(runtime);
  const node = path.join(runtime, 'node.exe');
  copyFileSync(process.execPath, node);
  const cwd = path.join(root, 'workspace');
  mkdirSync(cwd);
  const inside = path.join(cwd, 'inside.txt');
  const outside = path.join(root, 'outside.txt');
  writeFileSync(inside, 'inside');
  writeFileSync(outside, 'outside');
  const cmd = path.win32.join(process.env.SystemRoot, 'System32', 'cmd.exe');
  const run = (args, options) => start(helper, args, { cwd, ...options });
  const shell = (raw, grants = [], env) =>
    run(['shell', ...grants, '--', cmd, '/d', '/s', '/c', raw], { env });
  const stdio = (args, { grants = [], env, input } = {}) => {
    const launch = sandboxPlugin(node, args, grants, env?.CAPYAGENT_MCP_CREDENTIAL);
    return run(launch.args, { env: { ...launch.env, ...env }, input });
  };
  const env = {
    ...baseEnv,
    CAPYAGENT_MCP_CREDENTIAL: fakeCredential,
    CAPYAGENT_TEST_TOKEN: 'do-not-inherit',
    NODE_OPTIONS: '--require capyagent-nonexistent-test-module',
  };

  const source = path.join(root, 'handle-probe.cpp');
  const probe = path.join(root, 'handle-probe.exe');
  writeFileSync(source, handleProbe);
  compileWindowsProgram(source, probe, ['advapi32.lib']);

  const acl = (file) => {
    const result = spawnSync(probe, ['acl', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || String(result.error ?? result.status));
    return result.stdout;
  };
  const lowLabel = (file) => {
    const icacls = path.win32.join(process.env.SystemRoot, 'System32', 'icacls.exe');
    const result = spawnSync(icacls, [file, '/setintegritylevel', 'L'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
    const original = acl(file);
    assert.match(original, /;;;LW\)/i);
    return original;
  };
  const assertOutputRestored = (file, originalParentAcl) => {
    const outputAcl = acl(file);
    for (const sid of outputAcl.match(/S-1-15-2(?:-\d+){2,}/g) ?? []) {
      assert.ok(
        originalParentAcl.includes(sid),
        `temporary package grant survived on ${file}: ${sid}`,
      );
    }
    if (!/;;;LW\)/i.test(originalParentAcl)) assert.doesNotMatch(outputAcl, /;;;LW\)/i);
  };

  await t.test(
    'cmd preserves embedded quotes, finds explicitly granted Node, and returns the exit code',
    async () => {
      const check =
        'if (process.execPath.toLowerCase() !== process.argv[1].toLowerCase()) process.exit(38); ' +
        "process.stdout.write('/PATH:' + ('CAPYAGENT_MCP_CREDENTIAL' in process.env ? 'present' : 'absent'))";
      const result = await shell(
        `"${node}" -e "process.stdout.write('absolute')" && ` +
          `node -e "${check}" "${node}" && exit /b 37`,
        [node],
        env,
      ).finished;
      assert.deepEqual(result, {
        code: 37,
        signal: null,
        stdout: 'absolute/PATH:absent',
        stderr: '',
      });
    },
  );

  await t.test(
    'desktop shell uses system Node when installed and ignores ambient search',
    async (t) => {
      const programFiles = process.env.ProgramFiles;
      const lstat = (file) => lstatSync(file, { throwIfNoEntry: false });
      const installedDir = programFiles && path.join(programFiles, 'nodejs');
      const installed =
        installedDir &&
        lstat(programFiles)?.isDirectory() &&
        lstat(installedDir)?.isDirectory() &&
        lstat(path.join(installedDir, 'node.exe'))?.isFile();

      // Make the decoy runnable by the sandbox, but only if the helper uses an
      // ambient location to find it. It is not in the command's current directory.
      const fakeProgramFiles = path.join(cwd, 'fake Program Files');
      const fakeRuntime = path.join(fakeProgramFiles, 'nodejs');
      mkdirSync(fakeRuntime, { recursive: true });
      t.after(() => rmSync(fakeProgramFiles, { recursive: true, force: true }));
      copyFileSync(probe, path.join(fakeRuntime, 'node.exe'));
      const result = await shell(
        `if /i not "%ComSpec%"=="${cmd}" exit /b 39 & ` +
          'if defined CAPYAGENT_MCP_CREDENTIAL exit /b 40 & ' +
          'NoDe -e "process.stdout.write(\'system Node\')" || (echo shell works without Node& exit /b 0)',
        [],
        { ...env, Path: fakeRuntime, ComSpec: probe, ProgramFiles: fakeProgramFiles },
      ).finished;
      assert.equal(
        result.stdout.includes(fakeCredential) || result.stderr.includes(fakeCredential),
        false,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null);
      assert.equal(
        result.stdout.replaceAll('\r', ''),
        installed ? 'system Node' : 'shell works without Node\n',
      );
      if (installed) assert.equal(result.stderr, '');
    },
  );

  await t.test(
    'shell can create and update files only in its cwd and restores workspace ACLs',
    async () => {
      const childFolder = path.join(cwd, 'existing folder');
      mkdirSync(childFolder);
      const existing = path.join(childFolder, 'existing.txt');
      writeFileSync(existing, 'before');
      const before = [cwd, inside, childFolder, existing, outside].map(acl);
      const result = await shell(
        `(echo changed)>"${existing}" && (echo new)>"${path.join(childFolder, 'new.txt')}" && ` +
          `type "${inside}" && (type "${outside}" || echo blocked) && ` +
          `((echo forbidden)>"${outside}" || echo blocked)`,
      ).finished;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^inside(?:\r?\n)?blocked\r?\nblocked\r?\n$/);
      assert.match(readFileSync(existing, 'utf8'), /^changed\r?\n$/);
      assert.match(readFileSync(path.join(childFolder, 'new.txt'), 'utf8'), /^new\r?\n$/);
      assert.equal(readFileSync(outside, 'utf8'), 'outside');
      assert.deepEqual([cwd, inside, childFolder, existing, outside].map(acl), before);
      assertOutputRestored(path.join(childFolder, 'new.txt'), before[2]);
    },
  );

  await t.test(
    'legacy Win32 deletion can immediately recreate an existing workspace file',
    async () => {
      const file = path.join(cwd, 'replace me.txt');
      writeFileSync(file, 'original');
      // Give the deleted object a label that must not be restored onto the new file.
      lowLabel(file);
      const before = acl(cwd);
      const result = await shell(`"${probe}" recreate "${file}"`, [probe]).finished;
      assert.deepEqual(result, { code: 0, signal: null, stdout: '', stderr: '' });
      assert.equal(readFileSync(file, 'utf8'), 'replacement');
      assert.equal(acl(cwd), before);
      assertOutputRestored(file, before);
    },
  );

  await t.test(
    'renamed workspace originals get their own ACLs back, not the replacements',
    async () => {
      const folder = path.join(cwd, 'original folder');
      const newName = 'renamed folder';
      const renamed = path.join(cwd, newName);
      const file = path.join(folder, 'document.txt');
      mkdirSync(folder);
      writeFileSync(file, 'original');
      const before = [folder, file].map(lowLabel);
      const rootAcl = acl(cwd);
      const result = await shell(
        `ren "${folder}" "${newName}" && md "${folder}" && (echo replacement)>"${file}"`,
      ).finished;
      assert.equal(result.code, 0, result.stderr);
      const renamedFile = path.join(renamed, 'document.txt');
      assert.equal(readFileSync(renamedFile, 'utf8'), 'original');
      assert.deepEqual([renamed, renamedFile].map(acl), before);
      assert.match(readFileSync(file, 'utf8'), /^replacement\r?\n$/);
      assertOutputRestored(folder, rootAcl);
      assertOutputRestored(file, rootAcl);
    },
  );

  await t.test(
    'a read-only input inside the workspace cannot be renamed through its parent',
    async () => {
      const folder = path.join(cwd, 'stable');
      const input = path.join(folder, 'input.txt');
      mkdirSync(folder);
      writeFileSync(input, 'input\n');
      const result = await shell(
        `type "${input}" && (ren "${folder}" moved || echo rename-blocked)`,
        [input],
      ).finished;
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.replaceAll('\r', ''), 'input\nrename-blocked\n');
      assert.equal(readFileSync(input, 'utf8'), 'input\n');
    },
  );

  await t.test(
    'workspace junctions and hard links do not grant access to an outside fixture',
    async () => {
      const junction = path.join(cwd, 'junction');
      const hardLink = path.join(cwd, 'hard-link.txt');
      symlinkSync(root, junction, 'junction');
      linkSync(outside, hardLink);
      try {
        const result = await shell(
          `(type "${path.join(junction, 'outside.txt')}" || echo junction-blocked) && ` +
            `(type "${hardLink}" || echo hard-link-blocked)`,
        ).finished;
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout.replaceAll('\r', ''), 'junction-blocked\nhard-link-blocked\n');
      } finally {
        rmSync(junction);
        rmSync(hardLink);
      }
    },
  );

  await t.test(
    'stdio preserves argv and MCP I/O, grants the named files read-only, and passes only its credential',
    async () => {
      const pkg = path.join(root, 'separate 包');
      mkdirSync(pkg);
      const main = path.join(pkg, 'server.cjs');
      const module = path.join(pkg, 'module.cjs');
      writeFileSync(module, 'module.exports = "authorized";\n');
      writeFileSync(
        main,
        String.raw`
      const fs = require('node:fs');
      const path = require('node:path');
      const attempt = (fn) => { try { fn(); return 'unexpectedly allowed'; } catch { return 'denied'; } };
      const [inside, outside, ...argv] = process.argv.slice(2);
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      const result = {
        module: require('./module.cjs'), argv,
        unauthorizedRead: attempt(() => fs.readFileSync(outside)),
        cwdRead: attempt(() => fs.readFileSync(inside)),
        cwdWrite: attempt(() => fs.writeFileSync(inside, 'wrong')),
        grantWrite: attempt(() => fs.writeFileSync(path.join(__dirname, 'module.cjs'), 'wrong')),
        tempWrite: attempt(() => fs.writeFileSync(path.join(process.env.TEMP, 'new.txt'), 'wrong')),
        credential: process.env.CAPYAGENT_MCP_CREDENTIAL,
        ambient: process.env.CAPYAGENT_TEST_TOKEN ?? null,
      };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: input.id, result }) + '\n');
      process.stderr.write('child stderr\n');
      process.exitCode = 42;
    `,
      );
      const before = acl(main);
      const argv = ['', 'a b', 'quote"x', 'ends in \\', '汉字', '--'];
      const result = await stdio([main, inside, outside, ...argv], {
        grants: [main, module],
        env,
        input: '{"jsonrpc":"2.0","id":7,"method":"initialize"}\n',
      }).finished;
      assert.equal(result.code, 42, result.stderr);
      assert.equal(result.stderr.replaceAll('\r', ''), 'child stderr\n');
      assert.deepEqual(JSON.parse(result.stdout), {
        jsonrpc: '2.0',
        id: 7,
        result: {
          module: 'authorized',
          argv,
          unauthorizedRead: 'denied',
          cwdRead: 'denied',
          cwdWrite: 'denied',
          grantWrite: 'denied',
          tempWrite: 'denied',
          credential: fakeCredential,
          ambient: null,
        },
      });
      assert.equal(acl(main), before);
      assert.equal(readFileSync(inside, 'utf8'), 'inside');
    },
  );

  await t.test(
    'stdio carries a per-file grant list larger than a Windows command line',
    async () => {
      const dir = path.join(root, 'runtime grants');
      mkdirSync(dir);
      const files = [];
      const suffix = ` = ${'x'.repeat(64)}.txt`;
      let units = 0;
      while (units <= 32_767) {
        const file = path.join(dir, `模块 🐾 ${files.length}${suffix}`);
        writeFileSync(file, String(files.length));
        files.push(file);
        units += file.length;
      }
      writeFileSync(path.join(dir, 'unlisted.txt'), 'unlisted');
      const last = files.at(-1);
      const before = acl(last);
      const result = await stdio(
        [
          '-e',
          `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const [dir, count] = process.argv.slice(1);
        for (let i = 0; i < Number(count); i++) {
          const file = path.join(dir, '模块 🐾 ' + i + ${JSON.stringify(suffix)});
          assert.equal(fs.readFileSync(file, 'utf8'), String(i));
        }
        assert.throws(() => fs.readFileSync(path.join(dir, 'unlisted.txt')));
        assert.deepEqual(Object.keys(process.env).filter((key) => /^CAPYAGENT_SANDBOX_READ_/i.test(key)), []);
        process.stdout.write('exact files only');
      `,
          dir,
          String(files.length),
        ],
        { grants: files },
      ).finished;
      assert.deepEqual(result, {
        code: 0,
        signal: null,
        stdout: 'exact files only',
        stderr: '',
      });
      assert.equal(acl(last), before);
    },
  );

  await t.test('stdio rejects incomplete grant lists and non-file grants', async () => {
    const launch = sandboxPlugin(
      node,
      ['-e', 'process.stdout.write("unexpected execution")'],
      [inside],
      undefined,
    );
    const missing = { ...launch.env };
    delete missing.CAPYAGENT_SANDBOX_READ_0001;
    const dir = path.join(root, 'directory grant');
    mkdirSync(dir);
    const before = acl(node);
    for (const invalid of [
      missing,
      { ...launch.env, CAPYAGENT_SANDBOX_READ_COUNT: '1' },
      { ...launch.env, CAPYAGENT_SANDBOX_READ_COUNT: '2x' },
      { ...launch.env, CAPYAGENT_SANDBOX_READ_0001: 'relative.txt' },
      { ...launch.env, CAPYAGENT_SANDBOX_READ_0001: dir },
    ]) {
      const result = await run(launch.args, { env: invalid }).finished;
      assert.deepEqual(result, { code: 125, signal: null, stdout: '', stderr: setupError });
      assert.equal(acl(node), before);
    }
  });

  await t.test(
    'an invalid resource prevents target execution and rolls back earlier grants',
    async () => {
      const before = acl(node);
      const marker = path.join(cwd, 'must-not-exist.txt');
      const result = await shell(`(echo ran)>"${marker}"`, [node, path.join(root, 'missing')])
        .finished;
      assert.deepEqual(result, { code: 125, signal: null, stdout: '', stderr: setupError });
      assert.equal(existsSync(marker), false);
      assert.equal(acl(node), before);
    },
  );

  await t.test('the executable slot does not authorize an outside runtime', async () => {
    const { env } = sandboxPlugin(outside, [], [], undefined);
    const result = await run(
      ['stdio', '--', node, '-e', 'process.stdout.write("unexpected execution")'],
      { env },
    ).finished;
    assert.deepEqual(result, { code: 125, signal: null, stdout: '', stderr: setupError });
  });

  await t.test(
    'does not inherit a non-stdio handle or obtain dangerous process rights',
    async () => {
      const { env } = sandboxPlugin(probe, [], [], undefined);
      const result = await start(probe, ['launch', helper, outside], { cwd, env }).finished;
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.replaceAll('\r', ''), 'handles confined\n');
      assert.equal(result.stderr, '');
    },
  );

  await t.test(
    'a local TCP listener is reachable from the host but not the container',
    async () => {
      let connections = 0;
      const server = createServer((socket) => {
        connections++;
        socket.end();
      });
      server.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const { port } = server.address();
        const local = createConnection({ host: '127.0.0.1', port });
        local.resume();
        await once(local, 'close');
        assert.equal(connections, 1);
        const result = await stdio([
          '-e',
          `
        const socket = require('node:net').connect({ host: '127.0.0.1', port: ${port} });
        let connected = false;
        socket.setTimeout(600, () => socket.destroy());
        socket.on('connect', () => { connected = true; socket.destroy(); });
        socket.on('error', () => {});
        socket.on('close', () => process.stdout.write(connected ? 'connected' : 'blocked'));
      `,
        ]).finished;
        assert.deepEqual(result, { code: 0, signal: null, stdout: 'blocked', stderr: '' });
        assert.equal(connections, 1);
      } finally {
        server.close();
      }
    },
  );

  await t.test(
    'terminating the launcher stops detached descendants and revokes grants/profile',
    async () => {
      const before = acl(node);
      const { child, finished } = stdio([
        '-e',
        `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'],
        { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('spawn', () => console.log(JSON.stringify({
        pid: child.pid, appdata: process.env.LOCALAPPDATA,
      })));
      setTimeout(() => {}, 15000);
    `,
      ]);
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      try {
        const { value } = await lines[Symbol.asyncIterator]().next();
        if (value === undefined) assert.fail(`no descendant started: ${(await finished).stderr}`);
        const { pid, appdata } = JSON.parse(value);
        const profile = path.dirname(appdata);
        assert.match(path.basename(profile), /^CapyAgent\.Sandbox\./i);
        assert.ok(existsSync(profile));
        assert.equal(exited(pid), false);
        assert.equal(child.kill(), true);
        await finished;
        await waitUntil(
          () => exited(pid) && !existsSync(profile),
          'descendant and disposable profile survived cancellation',
        );
        assert.equal(acl(node), before);
      } finally {
        lines.close();
        child.kill();
        await finished;
      }
    },
  );
});
