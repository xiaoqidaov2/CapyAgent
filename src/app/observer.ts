import type { Region } from '../contracts/common.js';
import type { Frame } from '../contracts/device.js';
import { CapyAgentError, ERROR, messageOf } from '../contracts/errors.js';
import type { AnchorHit, OcrHit } from '../contracts/model.js';
import type {
  OcrCandidate,
  OcrRecognitionResult,
  RecognitionImage,
  RecognitionResult,
  Recognizer,
} from '../contracts/recognition.js';
import type { StateLedger } from '../contracts/run.js';
import {
  FRAME_OBSERVATION_TTL_MS,
  type LeaseRef,
  type ObservationRef,
  type RunObservation,
} from '../contracts/run-context.js';
import type { ObservationPort, ObservationRead } from '../core/loop/loop.js';
import type { Clock } from '../core/loop/ports.js';
import {
  frameFreshness,
  type ObservationRevalidation,
  type RunContext,
  stableDigest,
} from '../core/run-context.js';
import { diffLedger } from '../core/verify/ledger.js';
import type { AssertionLedgerWriter } from './ledger-update.js';

/**
 * 真实观察层（TRD §4.3、§5.2）。
 *
 * 一次观察只做三件事：整帧 OCR、把命中转成锚点、给账本拍前后两张快照求差。
 * 账本本身不在这里改——只有断言结果能改（见 `ledger-update.ts`），所以
 * `ledgerDiff` 表达的是“自上次观察以来断言写入了什么”。
 *
 * 识别失败不让整轮崩：没有识别引擎、引擎报错或返回了别的类型，都记一条空观察
 * 继续走，错误交给 `onFailure`（组合根写进运行报告）。被取消是另一回事——
 * 取消照常抛出，不伪装成“观察为空”。
 */

/** 整帧搜索区域；OCR 命中缺 `box` 时只能退回这个区域。 */
const FULL_FRAME: Region = { x: 0, y: 0, width: 1, height: 1 };

/**
 * 观察用的 OCR 请求。
 *
 * 识别端口描述的是“在区域内找文本”的断言式请求，整帧读取没有专门的形状，
 * 因此用 `.*`（正则可匹配任意文本）表达“这一段里的文本我全要”。适配器只把
 * 区域交给识别引擎，返回该区域的全部候选文本；筛选留给断言求值器。
 */
const FULL_FRAME_OCR = {
  kind: 'ocr',
  text: '.*',
  mode: 'regex',
  region: FULL_FRAME,
} as const;

export type ObservationFailure = {
  readonly message: string;
};

export type AppObserverOptions = {
  readonly recognizer: Recognizer;
  readonly ledger: AssertionLedgerWriter;
  /** 诊断出口；观察失败时调用一次，不得抛错（抛错会打断观察）。 */
  readonly onFailure?: (failure: ObservationFailure) => void;
  /** Unified plane (T12): observations/leases/evidence hashes live here. */
  readonly context?: RunContext;
  /** Injected clock; defaults to the system clock for legacy callers. */
  readonly clock?: Clock;
  /** Maximum accepted frame age; defaults to two seconds (T12). */
  readonly frameMaxAgeMs?: number;
};

export type LeaseObservation = {
  readonly read: ObservationRead;
  readonly observation: RunObservation;
  readonly ref: ObservationRef;
  readonly leaseRef: LeaseRef | undefined;
};

export type LeaseObservationArgs = {
  readonly leaseId: string;
  readonly frame: Frame;
  readonly ledger: StateLedger;
  readonly signal: AbortSignal;
  /** Digest of the planned action this observation is meant to drive. */
  readonly actionDigest?: string;
  readonly targetId?: string;
};

export type LeaseRefreshArgs = {
  readonly previous: string | ObservationRef;
  readonly leaseId: string;
  readonly frame: Frame;
  readonly ledger: StateLedger;
  readonly signal: AbortSignal;
  readonly actionDigest?: string;
  readonly targetId?: string;
};

export type LeaseRefreshResult = {
  readonly read: ObservationRead;
  readonly revalidation: ObservationRevalidation;
};

function usableText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.trim().length > 0 ? text : undefined;
}

/** 从 OCR 结果里取候选文本；`candidates` 缺省时退回单文本结果。 */
function collectCandidates(result: OcrRecognitionResult): {
  text: string;
  box?: Region;
  score?: number;
}[] {
  const found: { text: string; box?: Region; score?: number }[] = [];
  const push = (candidate: OcrCandidate): void => {
    const text = usableText(candidate.text);
    if (text === undefined) return;
    found.push({
      text,
      ...(candidate.box === undefined ? {} : { box: candidate.box }),
      ...(candidate.score === undefined ? {} : { score: candidate.score }),
    });
  };
  for (const candidate of result.candidates ?? []) push(candidate);
  if (found.length === 0) {
    const text = usableText(result.text);
    if (text !== undefined) {
      push({
        text,
        ...(result.box === undefined ? {} : { box: result.box }),
        ...(result.score === undefined ? {} : { score: result.score }),
      });
    }
  }
  return found;
}

function isUnitInterval(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function centerOf(box: Region): { x: number; y: number } | undefined {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (!isUnitInterval(x) || !isUnitInterval(y)) return undefined;
  return { x, y };
}

export class AppObserver implements ObservationPort {
  private readonly recognizer: Recognizer;
  private readonly ledger: AssertionLedgerWriter;
  private readonly onFailure: ((failure: ObservationFailure) => void) | undefined;
  private readonly context: RunContext | undefined;
  private readonly clock: Clock;
  private readonly frameMaxAgeMs: number;
  /** 上一次返回给循环的账本快照；差异以它为基线。 */
  private lastSnapshot: StateLedger | undefined;

  constructor(options: AppObserverOptions) {
    this.recognizer = options.recognizer;
    this.ledger = options.ledger;
    this.onFailure = options.onFailure;
    this.context = options.context;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.frameMaxAgeMs = options.frameMaxAgeMs ?? FRAME_OBSERVATION_TTL_MS;
  }

  async read(args: {
    frame: Frame;
    ledger: StateLedger;
    signal: AbortSignal;
  }): Promise<ObservationRead> {
    const pending = args.ledger.pendingSideEffects;
    // 基线是“上次观察时的账本”：断言写入发生在两次观察之间，若在同一轮里
    // 取前后快照，写入早已落账，差异永远是空的。
    const before = this.lastSnapshot ?? this.ledger.snapshot(pending);

    const { ocr, anchors } = await this.recognize(args.frame, args.signal);

    const after = this.ledger.snapshot(pending);
    this.lastSnapshot = after;
    return {
      anchors,
      ocr,
      ledger: after,
      ledgerDiff: diffLedger(before, after),
    };
  }

  private async recognize(
    frame: Frame,
    signal: AbortSignal,
  ): Promise<{ ocr: OcrHit[]; anchors: AnchorHit[] }> {
    if (signal.aborted) throw signal.reason;

    const image: RecognitionImage = {
      data: frame.data,
      width: frame.width,
      height: frame.height,
    };

    let result: RecognitionResult;
    try {
      result = await this.recognizer.recognize(FULL_FRAME_OCR, image, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      this.report(error);
      return { ocr: [], anchors: [] };
    }
    if (signal.aborted) throw signal.reason;
    if (result.kind !== 'ocr') {
      this.report(new Error(`recognizer answered kind=${result.kind} for an OCR request`));
      return { ocr: [], anchors: [] };
    }
    if (!result.hit) return { ocr: [], anchors: [] };
    return this.toObservation(result);
  }

  private toObservation(result: OcrRecognitionResult): {
    ocr: OcrHit[];
    anchors: AnchorHit[];
  } {
    const ocr: OcrHit[] = [];
    const anchors: AnchorHit[] = [];
    for (const candidate of collectCandidates(result)) {
      const region = candidate.box ?? FULL_FRAME;
      ocr.push({
        text: candidate.text,
        region,
        ...(candidate.score === undefined ? {} : { confidence: candidate.score }),
      });
      // 没有 `box` 就没有可信的点：退回搜索区域中心等于替模型猜一个坐标，
      // 因此只把命中文本列进 OCR，不产出锚点。
      if (candidate.box === undefined) continue;
      const point = centerOf(candidate.box);
      if (point === undefined) continue;
      anchors.push({
        strategy: 'ocr',
        label: candidate.text,
        point,
        ...(candidate.score === undefined ? {} : { confidence: candidate.score }),
      });
    }
    return { ocr, anchors };
  }

  /**
   * Observe one lease-bound frame. The lease, its window generation and the
   * frame's age are validated before OCR; the resulting observation carries
   * scope, expiry, evidence hash and generation for pre-dispatch revalidation.
   */
  async observeLease(args: LeaseObservationArgs): Promise<LeaseObservation> {
    if (args.signal.aborted) throw args.signal.reason;
    const context = this.context;
    if (context === undefined) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'lease observation needs a RunContext',
        { detail: 'context_missing' },
      );
    }
    const lease = context.validateLease(args.leaseId);
    if (!lease.ok) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `lease ${args.leaseId} is not valid for observation (${lease.code})`,
        { detail: 'stale_lease' },
      );
    }
    const bound = context.leaseBinding(args.leaseId);
    if (bound === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `lease ${args.leaseId} has no bound window/device`,
        { detail: 'lease_binding_missing' },
      );
    }
    const nowMs = this.clock.now();
    const freshness = frameFreshness(args.frame, nowMs, this.frameMaxAgeMs);
    if (!freshness.fresh) {
      throw new CapyAgentError(
        ERROR.DEVICE_CAPTURE_FAILED,
        `frame is stale for lease ${args.leaseId} (age ${String(freshness.ageMs)}ms)`,
        { detail: 'frame_stale' },
      );
    }
    const read = await this.read({ frame: args.frame, ledger: args.ledger, signal: args.signal });
    const envDigest = envDigestFor(bound.binding, bound.windowKey, args.frame);
    const data = observationData(bound.binding.title, bound.windowKey.generation, args.frame, read);
    const semanticDigest = observationSemantic(data);
    const observation = context.recordObservation({
      kind: 'window_frame',
      label: `lease:${args.leaseId}`,
      summary: `frame ${args.frame.contentHash.slice(0, 12)} ${args.frame.width}x${args.frame.height}, anchors=${read.anchors.length}, ocr=${read.ocr.length}`,
      capturedAt: args.frame.capturedAt,
      ttlMs: FRAME_OBSERVATION_TTL_MS,
      evidence: { frameSha256: args.frame.contentHash },
      data,
      metadata: {
        owner: context.owner,
        leaseId: args.leaseId,
        ...(args.targetId === undefined && bound.targetId === undefined
          ? {}
          : { targetId: args.targetId ?? bound.targetId }),
        scopeRev: context.scopeRev,
        generation: bound.windowKey.generation,
        evidenceHash: args.frame.contentHash,
        envDigest,
        semanticDigest,
        ...(args.actionDigest === undefined ? {} : { actionDigest: args.actionDigest }),
      },
    });
    return {
      read,
      observation,
      ref: context.observationRefOf(observation),
      leaseRef: context.leaseRefOf(args.leaseId, {
        ...((args.targetId ?? bound.targetId) === undefined
          ? {}
          : { targetId: args.targetId ?? bound.targetId }),
      }),
    };
  }

  /**
   * Re-fetch and compare an observation after an approval/reasoning wait. The
   * observation ref is only replaced when the subject, anchors/region semantics
   * and planned effect digest are unchanged; otherwise the caller must replan.
   */
  async refreshLease(args: LeaseRefreshArgs): Promise<LeaseRefreshResult> {
    if (args.signal.aborted) throw args.signal.reason;
    const context = this.context;
    if (context === undefined) {
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'lease refresh needs a RunContext', {
        detail: 'context_missing',
      });
    }
    const lease = context.validateLease(args.leaseId);
    if (!lease.ok) {
      const observationId =
        typeof args.previous === 'string' ? args.previous : args.previous.observationId;
      return {
        read: await this.read({ frame: args.frame, ledger: args.ledger, signal: args.signal }),
        revalidation: {
          ok: false,
          status: 'lease_stale',
          observationId,
          reason: `lease is no longer valid (${lease.code})`,
        },
      };
    }
    const bound = context.leaseBinding(args.leaseId);
    const nowMs = this.clock.now();
    const freshness = frameFreshness(args.frame, nowMs, this.frameMaxAgeMs);
    if (!freshness.fresh) {
      throw new CapyAgentError(
        ERROR.DEVICE_CAPTURE_FAILED,
        `refreshed frame is stale (age ${String(freshness.ageMs)}ms)`,
        { detail: 'frame_stale' },
      );
    }
    const read = await this.read({ frame: args.frame, ledger: args.ledger, signal: args.signal });
    const observationId =
      typeof args.previous === 'string' ? args.previous : args.previous.observationId;
    if (bound === undefined) {
      return {
        read,
        revalidation: {
          ok: false,
          status: 'lease_stale',
          observationId,
          reason: 'lease has no bound window/device',
        },
      };
    }
    const envDigest = envDigestFor(bound.binding, bound.windowKey, args.frame);
    const data = observationData(bound.binding.title, bound.windowKey.generation, args.frame, read);
    const semanticDigest = observationSemantic(data);
    const revalidation = context.revalidateObservation(observationId, {
      now: new Date(nowMs).toISOString(),
      owner: context.owner,
      leaseId: args.leaseId,
      ...((args.targetId ?? bound.targetId) === undefined
        ? {}
        : { targetId: args.targetId ?? bound.targetId }),
      windowKey: bound.windowKey,
      generation: bound.windowKey.generation,
      envDigest,
      evidenceHash: args.frame.contentHash,
      data,
      semanticDigest,
      summary: `frame ${args.frame.contentHash.slice(0, 12)} ${args.frame.width}x${args.frame.height}, anchors=${read.anchors.length}, ocr=${read.ocr.length}`,
      ...(args.actionDigest === undefined ? {} : { actionDigest: args.actionDigest }),
    });
    return { read, revalidation };
  }

  private report(error: unknown): void {
    try {
      this.onFailure?.({ message: messageOf(error) });
    } catch {
      // 诊断出口自己出错时不能反过来打断观察。
    }
  }
}

function envDigestFor(
  binding: {
    readonly bindingId: string;
    readonly hwndHex: string;
    readonly pid: number;
    readonly processStartedAt?: string | undefined;
    readonly clientArea: { readonly width: number; readonly height: number };
  },
  key: { readonly generation: number; readonly desktopId: string; readonly accountScope: string },
  frame: Frame,
): string {
  return stableDigest({
    bindingId: binding.bindingId,
    hwndHex: binding.hwndHex.toLowerCase(),
    pid: binding.pid,
    processStartedAt: binding.processStartedAt ?? null,
    desktopId: key.desktopId,
    generation: key.generation,
    accountScope: key.accountScope,
    clientArea: binding.clientArea,
    frameSize: { width: frame.width, height: frame.height },
    captureMode: frame.mode,
  });
}

function observationData(
  subject: string,
  generation: number,
  frame: Frame,
  read: ObservationRead,
): Record<string, unknown> {
  return {
    subject,
    generation,
    clientArea: { width: frame.width, height: frame.height },
    captureMode: frame.mode,
    anchors: read.anchors,
    ocr: read.ocr,
  };
}

function observationSemantic(data: Record<string, unknown>): string {
  return stableDigest({
    subject: data.subject,
    anchors: data.anchors,
    ocr: data.ocr,
    clientArea: data.clientArea,
    captureMode: data.captureMode,
  });
}
