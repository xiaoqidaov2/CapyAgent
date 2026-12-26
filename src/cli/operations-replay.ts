import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { type Trace, traceSchema } from '../contracts/trace.js';
import {
  type ParamValues,
  paramValuesSchema,
  type Workflow,
  type WorkflowRef,
  workflowSchema,
} from '../contracts/workflow.js';
import type { LoopResult, ReplaySource } from '../core/loop/loop.js';
import { findUnattendedViolation } from '../core/scheduler/scheduler.js';
import { AssetStore } from '../core/store/asset-store.js';
import { resolveParams } from '../core/workflow/runner.js';
import {
  assertLinuxRecording,
  assertLinuxWorkflowInputs,
  type LinuxRecording,
  linuxTraceReplay,
} from '../core/workflow/trace-replay.js';
import type { ChatContext } from './chat-context.js';
import {
  artifactId,
  localArtifact,
  localDirectories,
  parseJson,
  safeOperationText,
} from './operations-common.js';

export type OperationsExecution =
  | { kind: 'trace'; trace: LinuxRecording; replay: ReplaySource; target: string; runId: string }
  | {
      kind: 'workflow';
      workflow: Workflow;
      workflowRef: WorkflowRef;
      target: string;
      params: ParamValues;
      runId: string;
      unattended: boolean;
      beforeDispatch?: () => void;
    };

export type OperationsExecute = (
  ctx: ChatContext,
  request: OperationsExecution,
) => Promise<LoopResult>;

export function assertUnattendedWorkflow(workflow: Workflow): void {
  const violation = findUnattendedViolation(workflow.steps, true);
  if (violation !== undefined)
    throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, safeOperationText(violation));
}

export function operationTarget(value: string): string {
  // The target names the recorded Linux executable (compatibility records
  // store a canonical POSIX path), so accept that form on any host; a
  // canonical host absolute path (e.g. C:\\Apps\\game.exe on Windows) is
  // equally valid. Relative paths, roots, device/UNC paths and
  // non-normalized forms (`.`, `..`, trailing separators) are refused.
  const posixTarget =
    value.length > 1 &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    path.posix.resolve(value) === value;
  const hostTarget =
    path.isAbsolute(value) &&
    path.parse(value).root !== value &&
    path.resolve(value) === value &&
    !/^[\\/]{2}/.test(value);
  if ((!posixTarget && !hostTarget) || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '--target 需要绝对、规范的目标程序路径');
  }
  return value;
}

export function operationParams(text: string | undefined): ParamValues {
  if (text === undefined) return {};
  const result = paramValuesSchema.safeParse(parseJson(text, '--params 需要 JSON 对象'));
  if (!result.success)
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '--params 只接受字符串、数字和布尔值');
  return result.data;
}

export async function readRecording(dataRoot: string, id: string): Promise<Trace | undefined> {
  const file = await localArtifact(dataRoot, ['traces', id, 'trace.json'], 'file');
  if (file === undefined) return undefined;
  if (file.bytes > 4 * 1024 * 1024) {
    throw new CapyAgentError(ERROR.LOG_FILE_TOO_LARGE, '完整 Trace 超过 4 MiB 读取上限');
  }
  const message = '完整 Trace 文档无效或标识不匹配';
  const text = await readFile(file.path, 'utf8');
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new CapyAgentError(ERROR.TRACE_INSUFFICIENT, message);
  }
  const result = traceSchema.safeParse(decoded);
  if (!result.success || result.data.traceId !== id)
    throw new CapyAgentError(ERROR.TRACE_INSUFFICIENT, message);
  return result.data;
}

export async function prepareTraceExecution(
  dataRoot: string,
  id: string,
  target: string,
  runId: string,
): Promise<OperationsExecution> {
  const trace = await readRecording(dataRoot, id);
  if (trace === undefined) {
    throw new CapyAgentError(ERROR.TRACE_INSUFFICIENT, '只有完整录制可复演；JSONL 日志仅供查看');
  }
  assertLinuxRecording(trace);
  if (trace.targetExecutable !== target) {
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '目标程序和录制身份不同，不发送输入');
  }
  return { kind: 'trace', trace, target, runId, replay: linuxTraceReplay(trace) };
}

/** AssetStore.describe also reads candidate records to recheck publish blockers. */
export async function fenceCandidateRecords(dataRoot: string): Promise<void> {
  for (const id of await localDirectories(dataRoot, ['candidates'])) {
    await localArtifact(dataRoot, ['candidates', id, 'candidate.json'], 'file');
  }
}

export async function currentWorkflow(
  dataRoot: string,
  id: string,
  target: string,
  params: ParamValues,
  expected?: WorkflowRef,
): Promise<{ workflow: Workflow; workflowRef: WorkflowRef; params: ParamValues }> {
  artifactId(id);
  const store = new AssetStore(dataRoot);
  const pointerPath = await localArtifact(dataRoot, ['assets', id, 'CURRENT'], 'file');
  const pointer = pointerPath === undefined ? null : await store.readPointer(id);
  if (pointer === null)
    throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, '资产没有已发布的当前版本');
  const version = artifactId(pointer.currentVersion);
  if (expected !== undefined && expected.version !== version) {
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      `已发布版本已变更：${expected.version} → ${version}；须重新添加调度`,
    );
  }
  await localArtifact(dataRoot, ['assets', id, version, 'meta.json'], 'file');
  await localArtifact(dataRoot, ['index', 'versions.json'], 'file');
  await fenceCandidateRecords(dataRoot);
  const descriptor = await store.describe(id, version);
  if (
    descriptor.kind !== 'workflow' ||
    descriptor.status !== 'published' ||
    descriptor.publishBlockers.length !== 0
  ) {
    throw new CapyAgentError(ERROR.CANDIDATE_INVALID, '仅可复演无发布阻塞的已发布 Workflow');
  }
  const { contentHash } = descriptor;
  const entry = descriptor.files.find(({ path }) => path === 'workflow.json');
  if (entry !== undefined)
    await localArtifact(
      dataRoot,
      ['assets', id, version, entry.sha256.slice(0, 2), 'workflow.json'],
      'file',
    );
  if (expected !== undefined && (expected.id !== id || expected.contentHash !== contentHash)) {
    throw new CapyAgentError(ERROR.STORE_CHECKSUM_MISMATCH, '当前 Workflow 内容哈希与调度记录不符');
  }
  const message = '已发布 Workflow 正文无效或身份不匹配';
  const bytes = await store.readVersionFile(id, version, 'workflow.json');
  const parsed = workflowSchema.safeParse(
    parseJson(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'),
      message,
    ),
  );
  if (!parsed.success || parsed.data.id !== id || parsed.data.version !== version) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, message);
  }
  const workflow = parsed.data;
  if (
    workflow.compatibility.platform !== 'linux' ||
    workflow.compatibility.targetExecutable !== target
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      'Workflow 不是这个 Linux X11 目标的已发布版本',
    );
  }
  await localArtifact(dataRoot, ['assets', id, 'CURRENT'], 'file');
  assertLinuxWorkflowInputs(workflow.steps);
  const latest = await store.readPointer(id);
  if (latest?.currentVersion !== version) {
    const changed = latest === null ? '无' : artifactId(latest.currentVersion);
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      `已发布版本已变更：${version} → ${changed}；未发送输入`,
    );
  }
  return {
    workflow,
    workflowRef: { id, version, contentHash },
    params: resolveParams(workflow.params, params),
  };
}
