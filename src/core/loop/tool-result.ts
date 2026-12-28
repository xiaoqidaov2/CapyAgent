import {
  type DeleteResult,
  type FileReadResult,
  type ListDirResult,
  type MakeDirResult,
  type MoveResult,
  type PatchResult,
  type ProcessResult,
  redactSensitiveText,
  type SearchFilesResult,
  type ShellResult,
} from '../../contracts/host.js';

/**
 * Tool-result rendering (Issue #46).
 *
 * The model gets a bounded excerpt, never a 200-token prefix. Failures keep the
 * tail: the last assertion and the stack trace live at the end of `npm test`
 * output. The full payload goes to an artifact; the summary names it.
 */

/** Characters shown to the model per tool result (before context budgeting). */
export const TOOL_RESULT_MAX_CHARS = 6000;
const SHELL_STREAM_CHARS = 2600;

export type Excerpt = {
  text: string;
  truncated: boolean;
};

/** Keep the end of `text`; prefix with how much was omitted. */
export function tailExcerpt(text: string, maxChars: number): Excerpt {
  if (text.length <= maxChars) return { text, truncated: false };
  const omitted = text.length - maxChars;
  return {
    text: `…[${omitted} chars omitted]…\n${text.slice(-maxChars)}`,
    truncated: true,
  };
}

/** Keep both ends: enough context to recognize the file, and the tail where errors are. */
export function headTailExcerpt(text: string, maxChars: number): Excerpt {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.floor(maxChars / 3);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n…[${omitted} chars omitted]…\n${text.slice(-tail)}`,
    truncated: true,
  };
}

function formatStreamResult(
  result: {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
    readonly durationMs: number;
    readonly timedOut: boolean;
    readonly cancelled?: boolean;
  },
  maxStreamChars: number,
): Excerpt {
  const flags = [
    result.timedOut ? 'timeout' : undefined,
    result.cancelled === true ? 'cancelled' : undefined,
    result.truncated ? 'output-limit' : undefined,
  ].filter((value): value is string => value !== undefined);
  const parts = [
    `exit=${result.exitCode ?? 'killed'} duration=${result.durationMs}ms${
      flags.length === 0 ? '' : ` (${flags.join(', ')})`
    }`,
  ];
  let truncated = result.truncated;
  if (result.stdout.length > 0) {
    const stdout = tailExcerpt(result.stdout, maxStreamChars);
    truncated = truncated || stdout.truncated;
    parts.push(`stdout${stdout.truncated ? ' (tail)' : ''}:\n${stdout.text}`);
  }
  if (result.stderr.length > 0) {
    const stderr = tailExcerpt(result.stderr, maxStreamChars);
    truncated = truncated || stderr.truncated;
    parts.push(`stderr${stderr.truncated ? ' (tail)' : ''}:\n${stderr.text}`);
  }
  return { text: parts.join('\n'), truncated };
}

export function formatShellResult(result: ShellResult): Excerpt {
  return formatStreamResult(result, SHELL_STREAM_CHARS);
}

/** Bounded tail-preserving summary for a structured process result. */
export function formatProcessResult(result: ProcessResult): Excerpt {
  return formatStreamResult(result, SHELL_STREAM_CHARS);
}

/** Redact credential-shaped text in a tool summary before it reaches the model. */
export function safeToolSummary(text: string): string {
  return redactSensitiveText(text);
}

export function formatReadResult(path: string, result: FileReadResult): Excerpt {
  const header = `read ${path} lines ${result.startLine}-${result.endLine} of ${result.totalLines} (${result.bytes}B, file ${result.size}B)`;
  const body = headTailExcerpt(result.content, TOOL_RESULT_MAX_CHARS - header.length);
  return {
    text: `${header}\n${body.text}`,
    truncated: result.truncated || body.truncated,
  };
}

export function formatPatchResult(result: PatchResult): Excerpt {
  return {
    text: `patched ${result.path}: ${result.replacements} replacement(s), now ${result.bytes}B`,
    truncated: false,
  };
}

export function formatDeleteResult(result: DeleteResult): Excerpt {
  return { text: `deleted ${result.kind}: ${result.path}`, truncated: false };
}

export function formatMoveResult(result: MoveResult): Excerpt {
  return { text: `moved ${result.from} -> ${result.to}`, truncated: false };
}

export function formatMakeDirResult(result: MakeDirResult): Excerpt {
  return {
    text: `${result.created ? 'created' : 'already exists'}: ${result.path}`,
    truncated: false,
  };
}

export function formatListDirResult(path: string, result: ListDirResult): Excerpt {
  const names = result.entries.map((entry) => `${entry.kind}:${entry.name}`).join(', ');
  const body = headTailExcerpt(names, TOOL_RESULT_MAX_CHARS);
  return {
    text: `listed ${path}: ${result.entries.length} entries${result.truncated ? ' (truncated)' : ''}\n${body.text}`,
    truncated: result.truncated || body.truncated,
  };
}

export function formatSearchResult(result: SearchFilesResult): Excerpt {
  const header = `searched: ${result.filesScanned} files, ${result.filesSkipped} skipped, ${result.matches.length} match(es)${result.truncated ? ' (truncated)' : ''}`;
  if (result.matches.length === 0) return { text: header, truncated: result.truncated };
  const lines = result.matches.map((match) =>
    match.text === '' ? `  ${match.path}` : `  ${match.path}:${match.line}: ${match.text}`,
  );
  const body = headTailExcerpt(lines.join('\n'), TOOL_RESULT_MAX_CHARS - header.length);
  return {
    text: `${header}\n${body.text}`,
    truncated: result.truncated || body.truncated,
  };
}

/** One-line brief for `TrajectoryStep.brief`; never the payload itself. */
export function briefOf(summary: string): string {
  const firstLine = summary.split('\n')[0] ?? '';
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine;
}
