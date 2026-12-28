import { redactSensitiveText } from '../contracts/host.js';

/** Terminal sequences can span JSON escapes and provider chunks. Drop their entire payload. */
class TerminalText {
  private state: 'plain' | 'escape' | 'intermediate' | 'csi' | 'string' | 'stringEscape' = 'plain';

  push(char: string): string {
    const code = char.charCodeAt(0);
    if (this.state === 'string' || this.state === 'stringEscape') {
      this.state =
        code === 0x07 || code === 0x9c || (this.state === 'stringEscape' && char === '\\')
          ? 'plain'
          : code === 0x1b
            ? 'stringEscape'
            : 'string';
      return '';
    }
    if (code === 0x1b) {
      this.state = 'escape';
      return '';
    }
    if (this.state === 'escape') {
      this.state =
        char === '['
          ? 'csi'
          : ']PX^_'.includes(char)
            ? 'string'
            : code >= 0x20 && code <= 0x2f
              ? 'intermediate'
              : 'plain';
      return '';
    }
    if (this.state === 'intermediate' || this.state === 'csi') {
      if (code <= 0x7e && code >= (this.state === 'csi' ? 0x40 : 0x30)) this.state = 'plain';
      return '';
    }
    if (code === 0x9b) this.state = 'csi';
    else if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
      this.state = 'string';
    }
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    )
      return '';
    return char;
  }
}

const IMAGE_PAYLOAD =
  /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+|(?:iVBORw0KGgo|\/9j\/)[a-z0-9+/]{16,}={0,2}/giu;

function redact(text: string, reflected?: ReadonlySet<string>): string {
  // PNG/JPEG prefixes also catch image bytes reflected from an earlier send.
  text = text.replace(IMAGE_PAYLOAD, '[图片数据已隐藏]');
  if (reflected !== undefined) {
    for (const value of reflected) text = text.replaceAll(value, '[已隐藏]');
  }
  return redactSensitiveText(text);
}

export function publicModelText(text: string, reflected?: ReadonlySet<string>): string {
  const cleaner = new TerminalText();
  let output = '';
  for (const char of text) output += cleaner.push(char);
  return redact(output, reflected);
}

const MAX_PREVIEW_CHARS = 8192;

/**
 * Preview only a public top-level JSON reason for a disclosed kind. If the
 * reason comes first, hold it until the kind is known. Neither field is a
 * validated decision until the complete provider reply has been checked.
 */
export function createReasonPreview(
  emit: (delta: string) => void,
  reflected: ReadonlySet<string>,
  tools: readonly string[],
): (delta: string) => void {
  let depth = 0;
  let state: 'start' | 'key' | 'colon' | 'value' | 'after' = 'start';
  let string: 'key' | 'kind' | 'reason' | 'ignore' | undefined;
  let escaped = '';
  let key = '';
  let kind = '';
  let allowed = false;
  let reasonComplete = false;
  let stopped = false;
  let size = 0;
  let pending = '';
  let ready = '';
  const cleaner = new TerminalText();

  // Flush on a complete Chinese clause or the end of the JSON string, not at
  // arbitrary delta boundaries where credential-like tokens can be split.
  const flush = (): void => {
    ready += redact(pending, reflected);
    pending = '';
  };
  const append = (char: string): void => {
    if (string === 'key') {
      if (key.length <= 'reason'.length) key += char;
    } else if (string === 'kind') {
      if (kind.length < MAX_PREVIEW_CHARS) kind += char;
      else stopped = true;
    } else if (string === 'reason') {
      if (++size > MAX_PREVIEW_CHARS) {
        stopped = true;
        return;
      }
      const safe = cleaner.push(char);
      pending += safe;
      if (safe === '。' || safe === '！' || safe === '？') flush();
    }
  };

  return (delta): void => {
    for (const char of delta) {
      if (stopped) break;
      if (string !== undefined) {
        if (escaped !== '') {
          if (string === 'ignore') {
            escaped = '';
            continue;
          }
          escaped += char;
          if (escaped[1] === 'u' && escaped.length < 6) continue;
          try {
            append(JSON.parse(`"${escaped}"`) as string);
          } catch {
            stopped = true;
          }
          escaped = '';
        } else if (char === '\\') {
          escaped = char;
        } else if (char === '"') {
          if (string === 'key') state = 'colon';
          else if (string === 'kind') {
            allowed = tools.includes(kind);
            stopped = !allowed || reasonComplete;
          } else if (string === 'reason') {
            flush();
            reasonComplete = true;
            stopped = allowed;
          }
          string = undefined;
        } else {
          append(char);
        }
        continue;
      }
      if (char === ' ' || char === '\n' || char === '\t' || char === '\r') continue;
      if (state === 'start') {
        if (char !== '{') {
          stopped = true;
          break;
        }
        depth = 1;
        state = 'key';
      } else if (depth === 1 && state === 'key') {
        if (char !== '"') {
          stopped = true;
          break;
        }
        key = '';
        string = 'key';
      } else if (depth === 1 && state === 'colon') {
        if (char !== ':') {
          stopped = true;
          break;
        }
        state = 'value';
      } else {
        if (depth === 1 && state === 'value') {
          state = 'after';
          if (key === 'kind') {
            if (char !== '"') {
              stopped = true;
              break;
            }
            kind = '';
            string = 'kind';
            continue;
          }
          if (char === '"' && key === 'reason' && !reasonComplete) {
            string = 'reason';
            continue;
          }
        }
        if (char === '"') string = 'ignore';
        if (char === '{' || char === '[') depth++;
        if (char === '}' || char === ']') depth--;
        if (depth === 0) stopped = true;
        if (depth === 1 && char === ',') state = 'key';
      }
    }
    if (allowed && ready !== '') {
      // Keep the unverified text on the labelled preview line.
      emit(ready.replace(/[\n\u2028\u2029]/gu, ' '));
      ready = '';
    }
  };
}
