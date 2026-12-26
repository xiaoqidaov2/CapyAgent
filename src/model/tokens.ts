import type { Context, Message } from '@earendil-works/pi-ai';
import { estimateTextTokens } from '../contracts/tokens.js';

export {
  CONSERVATIVE_CONTEXT_WINDOW_TOKENS,
  CONSERVATIVE_LIMIT_NOTICE,
  CONSERVATIVE_MAX_OUTPUT_TOKENS,
  CONTEXT_SAFETY_MARGIN_RATIO,
  computeUsableContextBudget,
  type EffectiveModelLimits,
  type ModelLimitInput,
  type ModelLimitSource,
  p95RelativeUsageError,
  relativeUsageError,
  resolveEffectiveModelLimits,
  type UsableContextBudget,
  type UsableContextBudgetInput,
} from '../contracts/tokens.js';

/**
 * Request-level token estimate (Issue #47): the assembler estimates the decision
 * package, but the provider bills the whole rendered request — system prompt,
 * history messages and the current user message (including the image). This
 * module estimates that full request with the same deterministic text rule and
 * the shared image table.
 */

const MESSAGE_OVERHEAD_TOKENS = 4;

function textOfMessage(message: Message): string {
  const content: unknown = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const lines: string[] = [];
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue;
    if (!('type' in part) || part.type !== 'text') continue;
    if ('text' in part && typeof part.text === 'string') lines.push(part.text);
  }
  return lines.join('\n');
}

/** Raw (uncalibrated) request tokens; `imageTokens` comes from the image table. */
export function estimateContextTokens(context: Context, imageTokens = 0): number {
  let total = imageTokens;
  if (context.systemPrompt !== undefined) {
    total += estimateTextTokens(context.systemPrompt);
  }
  for (const message of context.messages) {
    total += estimateTextTokens(textOfMessage(message)) + MESSAGE_OVERHEAD_TOKENS;
  }
  return total;
}

/**
 * One calibration factor per model (the port owns one instance). The first
 * observation adopts the provider's ratio directly; later observations blend
 * halfway so a content-mix change does not swing the factor.
 */
export class TokenCalibration {
  private factor = 1;
  private samples = 0;

  get current(): number {
    return this.factor;
  }

  get sampleCount(): number {
    return this.samples;
  }

  estimate(raw: number): number {
    return Math.max(0, Math.round(raw * this.factor));
  }

  observe(raw: number, actual: number): void {
    if (raw <= 0 || actual <= 0) return;
    const observed = Math.min(4, Math.max(0.25, actual / raw));
    this.factor = this.samples === 0 ? observed : (this.factor + observed) / 2;
    this.samples += 1;
  }
}
