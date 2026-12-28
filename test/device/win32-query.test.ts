import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HOST_SCRIPT,
  parseProcessFacts,
  Win32Query,
  WindowQueryHostError,
} from '../../src/device/windows/win32-query.js';

/**
 * 宿主输出编码（中文标题乱码）回归。
 *
 * 真宿主（`HOST_SCRIPT`）声明 UTF-8 输出并把非 ASCII 转成 `\uXXXX`；这里用
 * 假 PowerShell 脚本走同一条 spawn/stdout/解码路径，覆盖：
 * 1. 声明 UTF-8 后中文标题按 UTF-8 解码；
 * 2. 输出纯 ASCII 的 `\uXXXX` 时，控制台是 GBK 也能还原真实字符；
 * 3. 非法字节只记诊断，不抛异常、不影响后续行；
 * 4. 红检：宿主不声明编码（GBK 字节）时中文标题必然解成替换字符。
 */

const WINDOWS = process.platform === 'win32';

test('structured process facts parse strictly and reject malformed rows', () => {
  assert.deepEqual(
    parseProcessFacts({
      pid: 4242,
      parentPid: 100,
      processName: 'SlayTheSpire2.exe',
      executablePath: 'C:\\Games\\Slay\\SlayTheSpire2.exe',
      startedAt: '2026-12-23T00:00:00.000Z',
    }),
    {
      pid: 4242,
      parentPid: 100,
      processName: 'SlayTheSpire2.exe',
      executablePath: 'C:\\Games\\Slay\\SlayTheSpire2.exe',
      startedAt: '2026-12-23T00:00:00.000Z',
    },
  );
  assert.equal(parseProcessFacts({ pid: 0, processName: 'x' }), null);
  assert.equal(parseProcessFacts({ pid: 12, processName: '' }), null);
  assert.equal(parseProcessFacts(null), null);
  assert.equal(parseProcessFacts('not-a-process'), null);
});

test('host script exposes read-only desktop identity and structured process query', () => {
  assert.match(HOST_SCRIPT, /desktopId/);
  assert.match(HOST_SCRIPT, /GetThreadDesktop/);
  assert.match(HOST_SCRIPT, /\$req\.op -eq 'processes'/);
  assert.match(HOST_SCRIPT, /Win32_Process/);
  // Read-only: the query host must not inject input or move focus.
  assert.doesNotMatch(HOST_SCRIPT, /SetForegroundWindow|SendInput|PostMessage/);
});

const RESULT_JSON =
  '{"exists":true,"pid":4242,"title":"中文标题 - Notepad","className":"Notepad"' +
  ',"clientWidth":800,"clientHeight":600,"dpi":96,"minimized":false,"visible":true' +
  ',"toolWindow":false,"topmost":false,"layered":false,"hasCaption":true' +
  ',"opacity":null,"foregroundHwndHex":"0x00000000","prevHwndHex":null' +
  ',"nextHwndHex":null,"cursorX":10,"cursorY":20,"processName":"notepad.exe"' +
  ',"processStartedAt":null,"exePath":null,"exeVersion":null,"integrity":"medium"' +
  ',"monitor":null}';

const UTF8_PREAMBLE = `
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
$OutputEncoding = $utf8
`;

/**
 * 假宿主：输出一行 `{ready:true}`，之后每读一个请求就执行 `respond`。
 * `readyDelayMs` 用来模拟冷启动：PowerShell 首次启动/编译后才写出就绪行。
 */
function fakeHost(respond: string, preamble = '', readyDelayMs = 0): string {
  const delay = readyDelayMs > 0 ? `Start-Sleep -Milliseconds ${readyDelayMs}` : '';
  return `
$ErrorActionPreference = 'Stop'
${preamble}
$out = [Console]::Out
${delay}
$out.WriteLine('{"ready":true}')
$out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $req = $line | ConvertFrom-Json
${respond}
  $out.Flush()
}
`;
}

/** 用 `$out` 输出一条结果行（编码随宿主当前的 OutputEncoding）。 */
function respondWith(result: string): string {
  return `  $result = '${result}'
  $out.WriteLine('{"id":"' + $req.id + '","result":' + $result + '}')`;
}

/** 用原始 stdout 写 UTF-8 字节，绕开控制台代码页。 */
function respondRawUtf8(result: string): string {
  return `  $json = '{"id":"' + $req.id + '","result":' + '${result}' + '}' + [char]10
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()`;
}

/** 写一行非法 UTF-8 字节（`{"<0xFF>":"<0xFE>"}`），JSON 形状合法但与请求无关。 */
function writeGarbageLine(): string {
  return `  $bad = [byte[]](0x7b,0x22,0xFF,0x22,0x3A,0x22,0xFE,0x22,0x7D,0x0A)
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bad, 0, $bad.Length)
  $stdout.Flush()`;
}

function makeQuery(script: string): { query: Win32Query; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const query = new Win32Query({
    hostScript: script,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { query, diagnostics };
}

/** 永不写出就绪行的宿主：只能靠就绪预算杀掉，验证失败会显式报错。 */
const NEVER_READY = `
$ErrorActionPreference = 'Stop'
$out = [Console]::Out
Start-Sleep -Seconds 60
`;

/**
 * 首个请求故意挂起（超过 `timeoutMs`），第二次启动的宿主看到标记文件后立刻应答。
 * 用来验证请求超时后重启宿主再试一次，而不是把超时静默成 `null`。
 */
function flakyFirstRequestHost(markerPath: string, result: string): string {
  const marker = markerPath.replaceAll("'", "''");
  return `
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$out = [Console]::Out
$out.WriteLine('{"ready":true}')
$out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $req = $line | ConvertFrom-Json
  if (Test-Path '${marker}') {
    $out.WriteLine('{"id":"' + $req.id + '","result":' + '${result}' + '}')
  } else {
    New-Item -ItemType File -Path '${marker}' -Force | Out-Null
    Start-Sleep -Seconds 30
  }
  $out.Flush()
}
`;
}

/**
 * 首个请求故意延迟 `delayMs` 后才应答，之后恢复正常。
 * 冷机 PowerShell 首次 `ConvertFrom-Json`/JIT 可能远超旧的 1500 ms 默认预算，
 * 这里要证明默认预算覆盖真实冷机应答，而不是把慢应答误判成宿主故障。
 */
function delayedFirstRespond(result: string, delayMs: number): string {
  return `  if (-not $Global:__capyagentFirstQueryDone) {
    $Global:__capyagentFirstQueryDone = $true
    Start-Sleep -Milliseconds ${delayMs}
  }
  $out.WriteLine('{"id":"' + $req.id + '","result":' + '${result}' + '}')`;
}

test('冷启动 3 秒才就绪：默认就绪预算内仍能完成查询', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  // 这是本文件第一个拉起 PowerShell 的用例：CI 冷机首次 spawn 远慢于本机，
  // 默认就绪预算必须覆盖 3 秒脚本延迟，而不是让调用方拿到 null。
  const { query, diagnostics } = makeQuery(
    fakeHost(respondWith(RESULT_JSON), UTF8_PREAMBLE, 3_000),
  );
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.deepEqual(diagnostics, []);
  } finally {
    await query.close();
  }
});

test('宿主永不就绪：重启一次后抛明确错误，而不是静默返回 null', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const query = new Win32Query({ hostScript: NEVER_READY, readyTimeoutMs: 400 });
  try {
    await assert.rejects(query.query('0x0000000000001234'), (error: unknown) => {
      assert.ok(error instanceof WindowQueryHostError);
      assert.equal(error.attempts, 2, '首次失败后必须重启且只重启一次');
      assert.equal(error.readyTimeoutMs, 400);
      assert.match(error.message, /did not become ready/);
      return true;
    });
  } finally {
    await query.close();
  }
});

test('冷启动首个请求应答慢 2 秒：默认查询预算内不误杀宿主', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const { query, diagnostics } = makeQuery(
    fakeHost(delayedFirstRespond(RESULT_JSON, 2_000), UTF8_PREAMBLE),
  );
  try {
    const started = Date.now();
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    // 诊断非空即说明超时被当成宿主故障、重启过一次；默认预算必须让这条为空。
    assert.deepEqual(diagnostics, []);
    assert.ok(Date.now() - started >= 2_000, '假宿主确实延迟了 2 秒才应答');
  } finally {
    await query.close();
  }
});

test('首个请求超时：重启宿主后重试一次，结果照常返回', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const marker = join(tmpdir(), `capyagent-query-${process.pid}-${Date.now()}.marker`);
  const diagnostics: string[] = [];
  const query = new Win32Query({
    hostScript: flakyFirstRequestHost(marker, RESULT_JSON),
    timeoutMs: 5_000,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    // 显式注入的预算仍然生效：重试路径没被默认值改动吞掉。
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? '', /首个请求超时（5000 ms）/);
  } finally {
    await query.close();
    rmSync(marker, { force: true });
  }
});

test('宿主声明 UTF-8 后中文标题按 UTF-8 解码', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const { query, diagnostics } = makeQuery(fakeHost(respondWith(RESULT_JSON), UTF8_PREAMBLE));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.equal(facts?.className, 'Notepad');
    assert.deepEqual(diagnostics, []);
  } finally {
    await query.close();
  }
});

test('非 ASCII 转 \\uXXXX 后，GBK 控制台也能还原真实字符', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const escaped = RESULT_JSON.replace(
    '中文标题 - Notepad',
    '\\u4e2d\\u6587\\u6807\\u9898 - Notepad',
  );
  // 故意把控制台设成 GBK：输出只剩 ASCII，代码页不再影响结果。
  const gbk = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)';
  const { query, diagnostics } = makeQuery(fakeHost(respondWith(escaped), gbk));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.deepEqual(diagnostics, []);
  } finally {
    await query.close();
  }
});

test('非法 UTF-8 字节只记诊断，不抛异常且后续行照常解析', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const gbk = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)';
  const respond = [writeGarbageLine(), respondRawUtf8(RESULT_JSON)].join('\n');
  const { query, diagnostics } = makeQuery(fakeHost(respond, gbk));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? '', /UTF-8/);

    // 第二次请求仍走同一宿主，说明第一行的非法字节没有破坏控制流。
    const again = await query.query('0x0000000000001234');
    assert.equal(again?.title, '中文标题 - Notepad');
    assert.equal(diagnostics.length, 2);
  } finally {
    await query.close();
  }
});

test('红检：宿主不声明编码时中文标题必然解成替换字符', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const gbk = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)';
  const { query, diagnostics } = makeQuery(fakeHost(respondWith(RESULT_JSON), gbk));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.notEqual(facts?.title, '中文标题 - Notepad');
    assert.match(facts?.title ?? '', /\uFFFD/);
    assert.equal(diagnostics.length, 1);
  } finally {
    await query.close();
  }
});

test('真宿主脚本能在 Windows 命令行上限内启动并响应', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  // 回归：脚本 base64 直传曾达 33.5 KB，超过 32767 上限，spawn 直接失败。
  const query = new Win32Query({ timeoutMs: 15_000 });
  try {
    const facts = await query.query('0x0000000000000001');
    assert.notEqual(facts, null, '宿主未就绪或未响应');
    assert.equal(facts?.exists, false);
  } finally {
    await query.close();
  }
});
