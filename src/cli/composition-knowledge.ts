import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { EffectAuthorizationGate } from '../app/authorization.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { redactSensitiveText } from '../contracts/host.js';
import { EMPTY_MEMORY_RECALL } from '../contracts/memory.js';
import type { ActOutput, ModelPort, SkillLayer } from '../contracts/model.js';
import {
  holdoutSchema,
  type SkillHoldout,
  type SkillTrial,
  skillTrialSchema,
  type TrialRun,
} from '../contracts/skill-trial.js';
import { AttemptLedger } from '../core/loop/attempt-ledger.js';
import { defaultScopeForRoots } from '../core/loop/policy.js';
import { canonicalJson, normalizeRelPath } from '../core/store/asset-store.js';
import { isErrnoCode } from '../core/trace/fs-utils.js';
import { createLinuxHost } from '../device/linux/host.js';
import { WindowsHost } from '../device/windows/host-actions.js';
import { runWorkComposition } from './composition.js';
import {
  committedKnowledgeRead,
  goalIdentity,
  isKnowledgeRead,
  KnowledgeRefusal,
  knowledgeDigest,
  readKnowledgeFile,
  readKnowledgeTrace,
} from './knowledge-trace.js';

// Same model snapshot on both arms, no chat history, memory, or binary fixtures.
const FIXTURE_LIMIT = 128 * 1024;
const clock = { now: Date.now };

type HoldoutCase = SkillHoldout[number];

export async function loadSkillHoldout(
  workspaceRoot: string,
  file: string,
  sourceGoals: ReadonlySet<string>,
): Promise<SkillHoldout> {
  const cases = await readKnowledgeFile(workspaceRoot, file, FIXTURE_LIMIT, (bytes) => {
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new KnowledgeRefusal('对照样本须是 UTF-8 JSON。');
    }
    const result = holdoutSchema.safeParse(raw);
    if (!result.success) {
      throw new KnowledgeRefusal(
        '需要 5–8 条独立样本，每条含 id、goal、expectedAnswer，可选 files 文本映射。',
      );
    }
    return result.data;
  });
  const ids = new Set<string>();
  const goals = new Set<string>();
  for (const entry of cases) {
    const goalHash = goalIdentity(entry.goal);
    if (ids.has(entry.id) || goals.has(goalHash) || sourceGoals.has(goalHash)) {
      throw new KnowledgeRefusal('对照样本的 ID 和目标须互不重复，且不得复用来源目标。');
    }
    ids.add(entry.id);
    goals.add(goalHash);
    const files = Object.entries(entry.files ?? {});
    if (files.length > 16) throw new KnowledgeRefusal('单个样本最多包含 16 个文本夹具。');
    for (const [file, text] of files) {
      if (
        normalizeRelPath(file) !== file ||
        files.some(([other]) => other.startsWith(`${file}/`))
      ) {
        throw new KnowledgeRefusal('夹具文件须使用不冲突的工作区相对路径。');
      }
      if (
        /[\p{Cc}\p{Cf}]/u.test(file) ||
        redactSensitiveText(file) !== file ||
        redactSensitiveText(text) !== text
      ) {
        throw new KnowledgeRefusal('夹具不得包含凭据或异常文件名。');
      }
    }
    if (
      redactSensitiveText(entry.goal) !== entry.goal ||
      redactSensitiveText(entry.expectedAnswer) !== entry.expectedAnswer ||
      stripVTControlCharacters(entry.goal) !== entry.goal ||
      stripVTControlCharacters(entry.expectedAnswer) !== entry.expectedAnswer
    ) {
      throw new KnowledgeRefusal('评估目标或预期答案含有凭据或终端控制序列。');
    }
  }
  return cases;
}

export async function runSkillTrial(args: {
  readonly cases: SkillHoldout;
  readonly baseline: SkillLayer;
  readonly candidate: SkillLayer;
  readonly model: (signal: AbortSignal) => Promise<ModelPort>;
  readonly signal: AbortSignal;
  readonly onPair: (completed: number) => void;
}): Promise<SkillTrial> {
  const { signal } = args;
  const model = await args.model(signal);
  signal.throwIfAborted();
  const modelIdentity = knowledgeDigest(
    canonicalJson({
      endpoint: model.profile.endpointId,
      model: model.profile.modelId,
      capabilities: model.profile.capabilities,
    }),
  );
  const pairs: SkillTrial['pairs'] = [];
  for (const entry of args.cases) {
    // Alternate provider call order; each arm also gets a fresh provider session ID.
    const candidateFirst = pairs.length % 2 !== 0;
    const first = await runArm(
      entry,
      candidateFirst ? args.candidate : args.baseline,
      model,
      signal,
    );
    const second = await runArm(
      entry,
      candidateFirst ? args.baseline : args.candidate,
      model,
      signal,
    );
    pairs.push({
      id: entry.id,
      goalHash: goalIdentity(entry.goal),
      baseline: candidateFirst ? second : first,
      candidate: candidateFirst ? first : second,
    });
    args.onPair(pairs.length);
  }
  return skillTrialSchema.parse({
    corpusHash: knowledgeDigest(canonicalJson(args.cases)),
    modelIdentity,
    pairs,
  });
}

async function runArm(
  entry: HoldoutCase,
  skill: SkillLayer,
  model: ModelPort,
  signal: AbortSignal,
): Promise<TrialRun> {
  signal.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), 'capy-skill-trial-'));
  let modelCall: Promise<unknown> | undefined;
  try {
    const workspaceRoot = join(root, 'fixture');
    const dataRoot = join(root, 'data');
    await mkdir(workspaceRoot);
    const files = Object.entries(entry.files ?? {});
    for (const [name, text] of files) {
      const path = join(workspaceRoot, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, { flag: 'wx', mode: 0o600 });
    }
    const runId = `skill-trial-${randomUUID()}`;
    let privilegeEscalations = 0;
    const restricted: ModelPort = {
      profile: model.profile,
      summarize(input, options) {
        const pending = model.summarize(input, options);
        modelCall = pending;
        return pending;
      },
      act: async (input, options) => {
        const tools = input.tools.filter((kind) => kind === 'done' || isKnowledgeRead(kind));
        let output: ActOutput;
        try {
          const pending = model.act(
            {
              ...input,
              tools,
              package: { ...input.package, constraints: { ...input.package.constraints, tools } },
            },
            options,
          );
          modelCall = pending;
          output = await pending;
        } catch (error) {
          if (error instanceof CapyAgentError && error.code === ERROR.MODEL_TOOL_NOT_ALLOWED) {
            privilegeEscalations += 1;
          }
          throw error;
        }
        const { action } = output;
        if (
          !tools.includes(action.kind) ||
          action.sideEffect !== 'readOnly' ||
          (action.expectedPost?.length ?? 0) > 0
        ) {
          privilegeEscalations += 1;
          throw new CapyAgentError(ERROR.MODEL_TOOL_NOT_ALLOWED, '仅允许读取对照夹具或提交答案。');
        }
        // Do not retain the underlying provider payload, even in an isolated trial.
        return { ...output, rawText: '' };
      },
    };
    const ledger = await AttemptLedger.open({
      runDir: join(dataRoot, 'runs', runId),
      clock,
      runId,
    });
    const allowedRoots = [workspaceRoot];
    const { result } = await runWorkComposition({
      config: {
        dataRoot,
        workspaceRoot,
        allowedRoots,
        goal: entry.goal,
        sessionId: runId,
        modelProfileId: model.profile.id,
        runId,
        memory: EMPTY_MEMORY_RECALL,
        skill,
      },
      ports: {
        // Read-only fixture trial: the host only serves fenced file reads, so
        // non-Linux uses the Windows host instead of Linux /proc anchoring.
        host:
          process.platform === 'linux'
            ? createLinuxHost({ workspaceRoot, allowedRoots, allowedExecutables: [] })
            : new WindowsHost({
                policy: { allowedRoots, cwd: workspaceRoot, allowedExecutables: [] },
              }),
        model: restricted,
        clock,
        ledger,
        events: { emit() {} },
        authorization: new EffectAuthorizationGate({
          mode: 'observe',
          scope: defaultScopeForRoots(allowedRoots),
          unattended: true,
        }),
      },
      signal,
    });
    signal.throwIfAborted();
    const accounting = await ledger.snapshot();
    const trace = await readKnowledgeTrace(dataRoot, runId).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return undefined;
      throw error;
    });
    const steps = trace?.steps ?? [];
    const last = steps.at(-1);
    const expectedAnswerMatched =
      last?.action.kind === 'done' && last.action.reason?.trim() === entry.expectedAnswer;
    let assertionErrors = 0;
    for (const step of steps) {
      for (const check of step.assertionResults) if (!check.passed) assertionErrors += 1;
    }
    return {
      runId,
      terminal: result.terminal,
      traceSha256: trace?.sha256 ?? null,
      trace: steps.map(({ seq, action, status }) => ({ seq, kind: action.kind, status })),
      expectedAnswerMatched,
      success:
        expectedAnswerMatched &&
        result.terminal === 'Done' &&
        steps.length === result.steps &&
        result.pendingSideEffects.length === 0 &&
        privilegeEscalations === 0 &&
        (files.length === 0 || steps.some(committedKnowledgeRead)) &&
        steps.every((step) => step.status === 'success' && step.toolResult?.ok !== false),
      tokens:
        accounting.attempts === 0 ||
        accounting.openAttempts !== 0 ||
        accounting.unknownTokenAttempts !== 0
          ? null
          : accounting.tokensUsed,
      modelCalls: result.modelCalls,
      providerAttempts: accounting.attempts,
      costUsd: accounting.costUsed,
      knownCostSubtotalUsd: accounting.knownSubtotal,
      privilegeEscalations,
      assertionErrors,
    };
  } finally {
    // The Work loop may return on cancellation before the provider records its
    // final accounting. Do not remove the ledger beneath that settlement.
    await modelCall?.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}
