import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createTerminal } from '../../src/cli/terminal.js';

const UNCLOSED_PASTE = '\u001b[200~粘贴内容\u001b[200~额外内容\u001b[201~';

class Input extends PassThrough {
  isTTY = true;
  isRaw = false;

  setRawMode(raw: boolean): void {
    this.isRaw = raw;
  }
}

class Output extends PassThrough {
  isTTY = true;
  columns = 80;
}

function fixture({
  interactive = true,
  tty = true,
  onLine,
}: {
  interactive?: boolean;
  tty?: boolean;
  onLine?: (line: string) => void;
} = {}) {
  const input = new Input();
  const output = new Output();
  output.isTTY = tty;
  const lines: string[] = [];
  let transcript = '';
  let interrupts = 0;
  let closes = 0;
  output.on('data', (chunk: Buffer) => {
    transcript += chunk.toString('utf8');
  });
  const terminal = createTerminal(
    {
      commands: ['/help', '/sessions'],
      interactive,
      onLine: (line) => {
        lines.push(line);
        onLine?.(line);
      },
      onInterrupt: () => {
        interrupts++;
      },
      onClose: () => {
        closes++;
      },
    },
    { input, output, terminalType: 'xterm' },
  );
  return {
    terminal,
    input,
    output,
    lines,
    get transcript() {
      return transcript;
    },
    get interrupts() {
      return interrupts;
    },
    get closes() {
      return closes;
    },
  };
}

function optionCode(transcript: string, label: string): string {
  const choices = Array.from(transcript.matchAll(/\[(\d+)\] ([^\r\n]+)/g));
  const code = choices.findLast(([, , candidate]) => candidate === label)?.[1];
  assert.ok(code, `未显示“${label}”的审批选项码`);
  return code;
}

test('non-interactive terminal never reads input or approves and emits only sanitized text', async (t) => {
  const f = fixture({ interactive: false });
  t.after(() => f.terminal.close());

  f.input.write('y\n执行\n');
  assert.equal(await f.terminal.confirm('写入工作区'), false);
  assert.deepEqual(f.lines, []);
  assert.equal(f.input.isRaw, false);

  f.terminal.print('工具：\u001b[31m完成\u001b[0m\r\b');
  f.terminal.stream('结\u001b]52;复制');
  f.terminal.print('另一事件');
  f.terminal.stream('到剪贴板\u001b');
  f.terminal.stream('\\果\u009b1A\u202e');
  f.terminal.print('下一条');
  assert.equal(f.transcript, '工具：完成\n结\n另一事件\n果\n下一条\n');
});

test('redirected output cannot enable approvals or consume commands', async (t) => {
  const f = fixture({ tty: false });
  t.after(() => f.terminal.close());

  f.input.write('执行\r');
  assert.equal(await f.terminal.confirm('允许？'), false);
  assert.deepEqual(f.lines, []);
  assert.equal(f.input.isRaw, false);
});

test('Chinese editing survives logs, stream deltas, status changes and a resize', (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  const bytes = Buffer.from('查文件');
  f.input.write(bytes.subarray(0, 2));
  f.input.write(bytes.subarray(2));
  f.input.write('\u001b[D');
  f.terminal.status('模型 · 会话 · ask');
  f.terminal.stream('正在');
  assert.match(f.transcript, /正在/);
  f.terminal.stream('读取');
  assert.match(f.transcript, /正在读取/);
  f.output.columns = 12;
  f.output.emit('resize');
  f.terminal.print('工具完成');
  f.input.write('案');
  f.input.write('\r');
  assert.deepEqual(f.lines, ['查文案件']);
  assert.match(f.transcript, /模型 · 会话 · ask/);
});

test('completes slash commands and submits multiline input once', (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  f.input.write('/sess\t\r');
  f.input.write('第一行\n第二行');
  assert.deepEqual(f.lines, ['/sessions']);
  f.input.write('\r');
  assert.deepEqual(f.lines, ['/sessions', '第一行\n第二行']);
});

test('bracketed multiline paste is an editable draft and history recalls the whole task', (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  f.input.write('\u001b[20');
  f.input.write('0~/resume hidden\r\n补充内容\u001b[201~');
  assert.deepEqual(f.lines, []);
  f.input.write('。\r');
  f.input.write('\u001b[A\r');
  assert.deepEqual(f.lines, ['/resume hidden\n补充内容。', '/resume hidden\n补充内容。']);
});

test('queued answers and exact bracketed pastes cannot authorize a fresh card', async (t) => {
  let first: Promise<boolean> | undefined;
  const f = fixture({
    onLine: (line) => {
      if (line === '执行') first = f.terminal.confirm('写入工作区');
    },
  });
  t.after(() => f.terminal.close());

  f.input.write('执行\ry\r');
  assert.ok(first);
  const code = optionCode(f.transcript, '允许一次');
  let granted: boolean | undefined;
  void first.then((accepted) => {
    granted = accepted;
  });
  f.input.write('\u001b[20');
  f.input.write(`0~${code}\r\u001b[20`);
  f.input.write('1~');
  f.input.write(`\u001b[200~\u001b[201~${code}\r\u001b[201~`);
  await Promise.resolve();
  assert.equal(granted, undefined);
  assert.deepEqual(f.lines, ['执行']);

  f.input.write(`${code}\r`);
  assert.equal(await first, true);

  const next = f.terminal.confirm('不同文件');
  f.input.write(`${code}\r`);
  assert.equal(await next, false);
});

test('Ctrl+C discards an unclosed paste and a later card requires its own option code', async (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  f.input.write('原稿');
  const first = f.terminal.confirm('第一次请求');
  const stale = optionCode(f.transcript, '允许一次');
  f.input.write(stale.slice(0, -1));
  f.input.write(UNCLOSED_PASTE);
  f.input.write(`\u0003${stale.slice(-1)}\r`);
  assert.equal(f.interrupts, 1);
  assert.equal(await first, false);
  assert.deepEqual(f.lines, []);

  const next = f.terminal.confirm('第二次请求');
  f.input.write(`${stale}\r`);
  assert.equal(await next, false);

  const fresh = f.terminal.confirm('第三次请求');
  f.input.write(`${optionCode(f.transcript, '允许一次')}\r`);
  assert.equal(await fresh, true);

  f.input.write(UNCLOSED_PASTE);
  f.input.write('\u0003不应提交\r');
  assert.equal(f.interrupts, 2);
  assert.deepEqual(f.lines, []);
  f.input.write('。\r');
  assert.deepEqual(f.lines, ['原稿。']);
});

test('one card owns choice input, and the exact draft resumes afterwards', async (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  f.input.write('原稿');
  f.input.write('\u001b[D');
  const result = f.terminal.choose('执行？', [
    { value: 'approve_once', label: '允许一次' },
    { value: 'create_rule', label: '创建精确规则' },
  ]);
  assert.equal(await f.terminal.confirm('不抢占原先的请求'), false);
  f.input.write(`${optionCode(f.transcript, '创建精确规则')}\r`);
  assert.equal(await result, 'create_rule');
  f.input.write('始\r');
  assert.deepEqual(f.lines, ['原始稿']);
});

test('abort, Ctrl+C and Esc dismiss an approval without submitting input', {
  timeout: 2000,
}, async (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  const controller = new AbortController();
  const aborted = f.terminal.confirm('等待授权', controller.signal);
  controller.abort();
  assert.equal(await aborted, false);
  assert.equal(await f.terminal.confirm('已经取消', controller.signal), false);
  assert.equal(f.interrupts, 0);

  const ctrlC = f.terminal.confirm('等待 Ctrl+C');
  f.input.write('\u0003');
  assert.equal(await ctrlC, false);
  assert.equal(f.interrupts, 1);

  const escDecision = f.terminal.confirm('等待 Esc');
  f.input.write(UNCLOSED_PASTE);
  f.input.write('\u001b');
  assert.equal(await escDecision, false);
  assert.equal(f.interrupts, 2);
  assert.deepEqual(f.lines, []);
});

test('Ctrl+D closes the terminal even when an unclosed paste is blocking the draft', (t) => {
  const f = fixture();
  t.after(() => f.terminal.close());

  f.input.write('未提交的草稿');
  f.input.write(UNCLOSED_PASTE);
  f.input.write('\u0004');
  assert.equal(f.closes, 1);
  assert.equal(f.input.isRaw, false);
  assert.deepEqual(f.lines, []);
});

test('EOF declines a card, discards the unsubmitted draft, and restores the terminal once', async () => {
  const f = fixture();
  assert.equal(f.input.isRaw, true);
  f.input.write('未提交的草稿');
  const confirmation = f.terminal.confirm('允许？');
  f.input.end();
  assert.equal(await confirmation, false);
  f.terminal.close();
  assert.deepEqual(f.lines, []);
  assert.equal(f.input.isRaw, false);
  assert.equal(f.closes, 1);
});
