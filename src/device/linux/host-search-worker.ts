import { parentPort, workerData } from 'node:worker_threads';

const port = parentPort;
if (port === null) throw new Error('search worker requires a parent port');
const config = workerData as { pattern: string; maxChars: number };
const pattern = new RegExp(config.pattern);

port.on('message', ({ text, maxResults }: { text: string; maxResults: number }) => {
  const matches: { line: number; text: string }[] = [];
  let start = 0;
  for (let line = 1; start < text.length; line += 1) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const raw = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
    if (pattern.test(raw)) {
      matches.push({ line, text: raw.trim().slice(0, config.maxChars) });
      if (matches.length === maxResults) break;
    }
    start = end + 1;
  }
  port.postMessage(matches);
});
