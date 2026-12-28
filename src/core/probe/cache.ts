import type { InputMode, ProbeCacheRecord, ProbePlan } from '../../contracts/device.js';

/**
 * 探测缓存端口（TRD §6.4「探测缓存」、PRD §5.1）。
 *
 * 设备层不自己决定存哪里：运行时要能换内存实现（测试）、文件实现（真实运行）
 * 或未来的资产库实现，所以这里只定义读写语义。缓存键由调用方算好传入，
 * 本端口不做键的构造或失效判断——失效来自 `ProbeCacheKey` 字段变化，
 * 键一变就是另一个键，旧记录自然读不到（§6.4 失效条件 1–8）。
 */
export interface ProbeCacheStore {
  /** 按 `keyHash` 读取；不存在或已被清理返回 `null`。 */
  read(keyHash: string): Promise<ProbeCacheRecord | null>;
  /** 覆盖写入同一 `keyHash` 的记录。 */
  write(record: ProbeCacheRecord): Promise<void>;
  /** 标记 `suspect`（§6.4 失效条件 9）；记录不存在时返回 `false`。 */
  markSuspect(args: { keyHash: string; runId: string; markedAt: string }): Promise<boolean>;
}

/**
 * 命中判定：只有 `status === 'verified'` 的记录可以直接复用。
 *
 * `suspect` 记录必须重新探测（§6.4 条件 9：连续 2 次复跑首个输入「接口成功
 * 但后置断言不成立」后标记，下次运行前重探，不在任务中途插探测点击）。
 */
export function isCacheUsable(record: ProbeCacheRecord | null): record is ProbeCacheRecord {
  return record !== null && record.status === 'verified';
}

/** 缓存命中的探测结果：不发送任何输入，直接沿用上次结论。 */
export function cacheHitResult(args: {
  record: ProbeCacheRecord;
  cacheKeyHash: string;
  decidedAt: string;
}): {
  status: 'verified';
  inputMode: InputMode | 'unverified';
  keyMode: InputMode | 'unverified';
  captureMode: ProbeCacheRecord['result']['captureMode'];
  cacheHit: true;
  cacheKeyHash: string;
  anchoredTouch: ProbeCacheRecord['result']['anchoredTouch'];
  attempts: ProbeCacheRecord['probeLog'];
  decidedAt: string;
} {
  return {
    status: 'verified',
    inputMode: args.record.result.inputMode,
    keyMode: args.record.result.keyMode,
    captureMode: args.record.result.captureMode,
    cacheHit: true,
    cacheKeyHash: args.cacheKeyHash,
    anchoredTouch: args.record.result.anchoredTouch,
    attempts: args.record.probeLog,
    decidedAt: args.decidedAt,
  };
}

/**
 * 内存实现：测试与单次运行用。
 *
 * 真实运行由组合根换成文件实现（09 章的存储键），这里不落盘。
 */
export class MemoryProbeCacheStore implements ProbeCacheStore {
  private readonly records = new Map<string, ProbeCacheRecord>();

  async read(keyHash: string): Promise<ProbeCacheRecord | null> {
    const record = this.records.get(keyHash);
    return record === undefined ? null : structuredClone(record);
  }

  async write(record: ProbeCacheRecord): Promise<void> {
    this.records.set(record.keyHash, structuredClone(record));
  }

  async markSuspect(args: { keyHash: string; runId: string; markedAt: string }): Promise<boolean> {
    const record = this.records.get(args.keyHash);
    if (record === undefined) return false;
    const existing = record.suspicion;
    const runIds =
      existing === undefined ? [args.runId] : [...new Set([...existing.runIds, args.runId])];
    this.records.set(args.keyHash, {
      ...record,
      status: 'suspect',
      suspicion: { reason: 'repeated_replay_failure', runIds, markedAt: args.markedAt },
    });
    return true;
  }

  /** 测试辅助：直接取原始记录，不经克隆。 */
  peek(keyHash: string): ProbeCacheRecord | undefined {
    return this.records.get(keyHash);
  }

  /** 清掉全部缓存记录（测试与显式失效用）。 */
  clear(): void {
    this.records.clear();
  }
}

/**
 * 按配置版本缓存异步资源（目录、device、probe、recognizer）的 Promise。
 *
 * 规则：
 *  - 同一 key + 同一版本复用同一个 Promise（并发调用只创建一次）；
 *  - 版本前进时淘汰所有更旧版本的条目，包含已 rejected 的 Promise；
 *  - rejected 的 Promise 立即从表里移除，下一次同版本调用会重试，错误不会永久粘住；
 *  - 旧 run 已持有的 Promise 引用不受淘汰影响（不热换模型/预算/设备）。
 */
export class RevisionedPromiseCache<V = unknown> {
  private readonly entries = new Map<string, { revision: number; promise: Promise<V> }>();

  get(key: string, revision: number, factory: () => Promise<V>): Promise<V> {
    this.evictBelow(revision);
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      if (existing.revision === revision) return existing.promise;
      if (existing.revision > revision) {
        // 旧版本调用方不应覆盖或复用更新版本的条目，直接独立执行。
        return Promise.resolve().then(factory);
      }
    }
    const promise = Promise.resolve().then(factory);
    this.entries.set(key, { revision, promise });
    promise.catch(() => {
      const current = this.entries.get(key);
      if (current !== undefined && current.promise === promise) {
        this.entries.delete(key);
      }
    });
    return promise;
  }

  /** 淘汰所有版本小于 `revision` 的条目；返回被淘汰的条目数。 */
  evictBelow(revision: number): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.revision < revision) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  evict(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** 由探测结果构造缓存记录（§6.4 流程第 6、8 步）。 */
export function recordFromProbe(args: {
  plan: ProbePlan;
  keyHash: string;
  result: {
    inputMode: InputMode | 'unverified';
    keyMode: InputMode | 'unverified';
    captureMode: ProbeCacheRecord['result']['captureMode'];
    anchoredTouch: ProbeCacheRecord['result']['anchoredTouch'];
    decidedAt: string;
    attempts: ProbeCacheRecord['probeLog'];
  };
  evidenceRefs: string[];
}): ProbeCacheRecord {
  return {
    schemaVersion: 1,
    keyHash: args.keyHash,
    key: args.plan.cacheKey,
    result: {
      inputMode: args.result.inputMode,
      keyMode: args.result.keyMode,
      captureMode: args.result.captureMode,
      anchoredTouch: args.result.anchoredTouch,
      decidedAt: args.result.decidedAt,
    },
    probeLog: args.result.attempts,
    evidenceRefs: args.evidenceRefs,
    status: 'verified',
  };
}
