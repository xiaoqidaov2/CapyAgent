import { randomInt } from 'node:crypto';
import { clearLine, emitKeypressEvents, type Key } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { PassThrough, Readable, type Writable } from 'node:stream';

interface TerminalOptions {
  commands: readonly string[];
  interactive: boolean;
  onInterrupt: () => void;
  onLine: (line: string) => void;
  onClose: () => void;
}

interface TerminalIO {
  input: Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?(raw: boolean): unknown };
  output: Writable & { isTTY?: boolean };
  terminalType?: string;
}

interface Choice<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

interface Approval {
  answer: string;
  maxLength: number;
  finish(answer?: string): void;
}

const CONTROL = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
const PASTE_ON = '\u001b[?2004h';
const PASTE_OFF = '\u001b[?2004l';

// Stateful for streams: an OSC/CSI split across deltas must not leak into the next write.
class VisibleText {
  private mode: 'text' | 'escape' | 'esc-intermediate' | 'csi' | 'osc' | 'string' = 'text';
  private stringEscape = false;

  take(value: string): string {
    if (this.mode === 'text' && !CONTROL.test(value)) return value;
    let result = '';
    for (const char of value) {
      const code = char.codePointAt(0) ?? 0;
      if (this.mode === 'osc' || this.mode === 'string') {
        if (
          code === 0x9c ||
          (this.mode === 'osc' && code === 7) ||
          (this.stringEscape && char === '\\')
        ) {
          this.mode = 'text';
        }
        this.stringEscape = code === 0x1b;
        continue;
      }
      if (code === 0x1b) {
        this.mode = 'escape';
        continue;
      }
      if (this.mode === 'escape' || this.mode === 'esc-intermediate') {
        if (this.mode === 'escape' && char === '[') this.mode = 'csi';
        else if (this.mode === 'escape' && char === ']') this.mode = 'osc';
        else if (this.mode === 'escape' && 'PX^_'.includes(char)) this.mode = 'string';
        else if (code >= 0x20 && code <= 0x2f) this.mode = 'esc-intermediate';
        else this.mode = 'text';
        this.stringEscape = false;
        continue;
      }
      if (this.mode === 'csi') {
        if (code >= 0x40 && code <= 0x7e) this.mode = 'text';
        continue;
      }
      if (code === 0x9b) this.mode = 'csi';
      else if (code === 0x9d) this.mode = 'osc';
      else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f)
        this.mode = 'string';
      else if (char === '\n' || char === '\t' || !CONTROL.test(char)) result += char;
    }
    return result;
  }
}

function visible(value: string): string {
  return new VisibleText().take(value);
}

export function createTerminal(
  options: TerminalOptions,
  io: TerminalIO = { input: process.stdin, output: process.stdout },
) {
  const { input, output } = io;
  const tty = options.interactive && input.isTTY === true && output.isTTY === true;
  const rich = tty && !!input.setRawMode && (io.terminalType ?? process.env.TERM) !== 'dumb';
  // The legacy readline interface overrides cursor handling from the process-wide TERM,
  // even for an explicit terminal. Select the editor here for this particular stream.
  // Separate key decoding from editing so a pending card owns input before readline sees it.
  const keys = rich ? new PassThrough() : undefined;
  const editorInput = rich ? new Readable({ read() {} }) : undefined;
  const editor = editorInput
    ? createInterface({ input: editorInput, output, terminal: true, historySize: 0 })
    : undefined;
  const simpleEditor =
    tty && !editor ? createInterface({ input, output, terminal: false }) : undefined;
  // Node documents changing line and cursor together. This inserts an actual LF without
  // feeding it as a keypress (which would submit the current line).
  const editable = editor as { line: string; cursor: number } | undefined;
  const originalRaw = input.isRaw === true;
  const originalFlowing = input.readableFlowing;
  let paste: { text: string | undefined; depth: number } | undefined;
  let approvalAtChunkStart: Approval | undefined;
  let pasteInChunk = false;
  let interruptedChunk = false;
  let returnedInChunk = false;
  let pending: Approval | undefined;
  let issuance = 0;
  let closed = false;
  let statusLine = '';
  const streamText = new VisibleText();
  let streamTail = '';
  let plainStreamOpen = false;
  // readline's history can encode multiline entries differently across Node releases.
  const history: string[] = [];
  let historyIndex = 0;
  let historyDraft = '';
  let historyCursor = 0;

  function redraw(): void {
    if (!editor || closed) return;
    const live = streamTail ? `${streamTail}\n` : '';
    const status = statusLine ? `状态 · ${statusLine}\n` : '';
    const prompt = pending ? `审批 · 选项码 ${pending.answer || '…'}\n草稿 › ` : '› ';
    editor.setPrompt(`${live}${status}${prompt}`);
    editor.prompt(true);
  }

  function eraseEditor(): void {
    if (!editor || !editable) return;
    // Let readline clear all occupied rows using its last rendered cursor position.
    editor.setPrompt('');
    editable.line = '';
    editable.cursor = 0;
    editor.prompt(true);
    clearLine(output, 0);
  }

  function writeAbove(text: string): void {
    if (!editor || !editable) {
      output.write(`${text}\n`);
      return;
    }
    const { line, cursor } = editable;
    eraseEditor();
    output.write(`${text.replaceAll('\n', '\r\n')}\r\n`);
    editable.line = line;
    editable.cursor = cursor;
    redraw();
  }

  function print(line: string): void {
    if (closed) return;
    if (plainStreamOpen) {
      output.write('\n');
      plainStreamOpen = false;
    }
    const text = visible(line);
    const log = streamTail ? `${streamTail}\n${text}` : text;
    streamTail = '';
    writeAbove(log);
  }

  function stream(delta: string): void {
    if (closed) return;
    const text = streamText.take(delta);
    if (!text) return;
    if (!editor) {
      output.write(text);
      plainStreamOpen = !text.endsWith('\n');
      return;
    }
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline === -1) {
      streamTail += text;
      redraw();
    } else {
      const complete = streamTail + text.slice(0, lastNewline);
      streamTail = text.slice(lastNewline + 1);
      writeAbove(complete);
    }
  }

  function status(text: string): void {
    if (closed) return;
    const line = visible(text).replaceAll('\n', ' ').trim();
    if (line === statusLine) return;
    statusLine = line;
    if (editor) redraw();
    else if (line) print(`状态 · ${line}`);
  }

  function choose<Value extends string>(
    message: string,
    choices: readonly Choice<Value>[],
    signal?: AbortSignal,
  ): Promise<Value | undefined> {
    if (!editor || closed || pending || signal?.aborted || choices.length === 0) {
      return Promise.resolve(undefined);
    }
    // Fresh codes make old keystrokes useless on later cards, even with an unbracketed queue.
    const nonce = String(randomInt(1000, 10000));
    const values = new Map<string, Value>();
    const labels = choices.map(({ value, label }) => {
      const code = `${nonce}${++issuance}`;
      values.set(code, value);
      return `[${code}] ${visible(label).replaceAll('\n', ' ')}`;
    });
    const { promise, resolve } = Promise.withResolvers<Value | undefined>();
    const abort = () => approval.finish();
    const approval: Approval = {
      answer: '',
      maxLength: nonce.length + String(issuance).length,
      finish(answer) {
        if (pending !== approval) return;
        pending = undefined;
        signal?.removeEventListener('abort', abort);
        resolve(answer === undefined ? undefined : values.get(answer));
        redraw();
      },
    };
    pending = approval;
    signal?.addEventListener('abort', abort, { once: true });
    print(
      `审批请求\n│ ${visible(message).replaceAll('\n', '\n│ ')}\n` +
        `审批选项（逐键输入选项码后按 Enter；空回车拒绝；Esc / Ctrl+C 中断）\n${labels.join('\n')}`,
    );
    return promise;
  }

  async function confirm(message: string, signal?: AbortSignal): Promise<boolean> {
    return (await choose(message, [{ value: 'allow', label: '允许一次' }], signal)) === 'allow';
  }

  function close(): void {
    if (closed) return;
    closed = true;
    paste = undefined;
    pending?.finish();
    if (editor) {
      input.off('data', onData);
      input.off('end', close);
      input.off('close', close);
      if (!originalFlowing) input.pause();
      input.setRawMode?.(originalRaw);
      eraseEditor();
      output.write(PASTE_OFF);
      if (streamTail) output.write(`${streamTail}\r\n`);
      editor.close();
      editorInput?.destroy();
      keys?.destroy();
    }
    simpleEditor?.close();
    if (plainStreamOpen) output.write('\n');
    options.onClose();
  }

  function insertDraft(text: string): void {
    if (!editable || !text) return;
    const { line, cursor } = editable;
    editable.line = line.slice(0, cursor) + text + line.slice(cursor);
    editable.cursor = cursor + text.length;
    redraw();
  }

  function moveHistory(step: -1 | 1): void {
    if (!editable) return;
    const next = historyIndex + step;
    if (next < 0 || next > history.length) return;
    if (historyIndex === history.length) {
      historyDraft = editable.line;
      historyCursor = editable.cursor;
    }
    const recalled = history[next];
    editable.line = recalled ?? historyDraft;
    editable.cursor = recalled?.length ?? historyCursor;
    historyIndex = next;
    redraw();
  }

  function complete(): void {
    if (!editable) return;
    const { line, cursor } = editable;
    if (cursor !== line.length || !line.startsWith('/') || /\s/u.test(line)) return;
    const matches = options.commands.filter((command) => command.startsWith(line));
    if (matches.length === 1 && matches[0]) insertDraft(matches[0].slice(cursor));
    else if (matches.length > 1) print(matches.join('  '));
  }

  function onData(chunk: Buffer | string): void {
    if (closed) return;
    approvalAtChunkStart = pending;
    pasteInChunk = paste !== undefined;
    interruptedChunk = false;
    returnedInChunk = false;
    keys?.write(chunk);
    approvalAtChunkStart = undefined;
  }

  function onKey(text: string | undefined, key: Key): void {
    if (closed || interruptedChunk) return;
    // A missing paste terminator must never trap interrupt and exit keys.
    if ((key.ctrl && key.name === 'c') || key.name === 'escape') {
      paste = undefined;
      interruptedChunk = true;
      pending?.finish();
      options.onInterrupt();
      return;
    }
    if (key.ctrl && key.name === 'd' && (paste || pending || !editable?.line)) {
      close();
      return;
    }
    if (key.name === 'paste-start') {
      pasteInChunk = true;
      if (paste) paste.depth++;
      else paste = { depth: 1, text: pending || approvalAtChunkStart ? undefined : '' };
      return;
    }
    if (paste) {
      if (key.name === 'paste-end') {
        if (--paste.depth === 0) {
          const pasted = paste.text;
          paste = undefined;
          if (pasted && !pending) insertDraft(visible(pasted.replace(/\r\n?/g, '\n')));
        }
      } else if (paste.text !== undefined) {
        paste.text += key.sequence ?? text ?? '';
      }
      return;
    }
    if (pending || approvalAtChunkStart) {
      const approval = pending;
      if (!approval || approval !== approvalAtChunkStart || pasteInChunk || key.ctrl || key.meta)
        return;
      if (key.name === 'return' || key.name === 'enter') {
        approval.finish(approval.answer);
      } else if (key.name === 'backspace') {
        approval.answer = approval.answer.slice(0, -1);
        redraw();
      } else if (text && !CONTROL.test(text) && approval.answer.length <= approval.maxLength) {
        approval.answer += /^[0-9]$/u.test(text) ? text : '?';
        redraw();
      }
      return;
    }
    if (!editor) return;
    if (key.name !== 'enter') returnedInChunk = false;
    if (key.name === 'tab') complete();
    else if (key.name === 'up' || (key.ctrl && key.name === 'p')) moveHistory(-1);
    else if (key.name === 'down' || (key.ctrl && key.name === 'n')) moveHistory(1);
    else if (key.name === 'enter' && !key.meta) {
      if (!returnedInChunk) insertDraft('\n');
      returnedInChunk = false;
    } else if (key.name === 'return' && !key.meta) {
      returnedInChunk = true;
      editor.setPrompt('› ');
      editor.prompt(true);
      editor.write(text, key);
    } else if (
      !text ||
      !CONTROL.test(text) ||
      (key.ctrl && key.name !== 'z') ||
      key.name === 'backspace' ||
      key.name === 'left' ||
      key.name === 'right' ||
      key.name === 'home' ||
      key.name === 'end' ||
      key.name === 'delete'
    ) {
      editor.write(text, key);
    }
  }

  if (editor && keys) {
    editor.on('line', (line: string) => {
      if (line.trim() && history.at(-1) !== line) {
        history.push(line);
        if (history.length > 100) history.shift();
      }
      historyIndex = history.length;
      historyDraft = '';
      historyCursor = 0;
      redraw();
      if (line.trim()) options.onLine(line);
    });
    emitKeypressEvents(keys);
    keys.on('keypress', onKey);
    input.setRawMode?.(true);
    output.write(PASTE_ON);
    print('Enter 发送 · Ctrl+J 换行 · ↑/↓ 历史 · Tab 补全 · Esc / Ctrl+C 中断 · Ctrl+D 退出');
    input.on('data', onData);
    input.once('end', close);
    input.once('close', close);
  } else if (simpleEditor) {
    simpleEditor.on('line', (line: string) => {
      if (line.trim()) options.onLine(line);
    });
    simpleEditor.once('close', close);
    print('当前终端不支持安全审批；Enter 发送，Ctrl+D 退出。');
  }

  return { print, stream, status, confirm, choose, close };
}
