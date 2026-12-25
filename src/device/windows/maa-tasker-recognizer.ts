import { CapyAgentError, ERROR, messageOf } from '../../contracts/errors.js';
import type {
  RecognitionImage,
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
} from '../../contracts/recognition.js';
import {
  buildMaaParam,
  MAA_JOB_SUCCEEDED,
  type MaaRecognitionDetail,
  type MaaRecognitionType,
  maaRecognitionType,
  mapMaaResult,
  toMaaImageBuffer,
  toMaaRoi,
} from './maa-recognition-mapping.js';

/**
 * 基于 `maa.Tasker.post_recognition` 的识别端口实现（TRD §5.2、§6.1、§6.7）。
 *
 * MaaFramework 5.x 的 `post_recognition` 是两段式：先投递识别任务拿到 TaskId，
 * 等任务结束，再从 `task_detail(taskId).nodes[0]` 取 NodeId，
 * 最后用 `node_detail(nodeId).reco` 读取 `RecoDetail`。`recognition_detail`
 * 接收的是 RecoId 而不是 TaskId，不能直接用 post 的返回值查询。
 *
 * 能力缺失（未注册模板、OCR 模型未加载）必须在投递前显式失败：
 * `hit: false` 只表示“画面上没有”，不能冒充“这层根本做不到”。
 */

export type MaaTaskJobLike = {
  readonly id: string;
  readonly status: number;
  wait(): Promise<unknown>;
};

export type MaaTaskDetailLike = {
  readonly nodes?: readonly string[];
};

export type MaaNodeDetailLike = {
  readonly reco?: MaaRecognitionDetail | null;
};

/** `maa.Tasker` 中本实现依赖的结构子集；单测用同形状的假 Tasker。 */
export type MaaTaskerLike = {
  post_recognition(
    recoType: MaaRecognitionType,
    recoParam: Record<string, unknown>,
    image: ArrayBuffer,
  ): MaaTaskJobLike;
  task_detail(id: string): MaaTaskDetailLike | null;
  node_detail(id: string): MaaNodeDetailLike | null;
};

export type MaaOcrUnavailableDetail = 'ocr_model_missing' | 'ocr_model_load_failed';

export type MaaRecognitionCapabilities = {
  /** 已注册到 Resource 的模板名（`override_image` 的名字）。 */
  readonly templateIds: ReadonlySet<string>;
  readonly ocrReady: boolean;
  /** OCR 不可用时的机器可读原因；ready 时忽略。 */
  readonly ocrUnavailableDetail?: MaaOcrUnavailableDetail;
  /** OCR 不可用时的诊断文本；ready 时忽略。 */
  readonly ocrUnavailableMessage?: string;
};

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new Error('recognition aborted');
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** 等待任务结束，同时响应 AbortSignal；任务本身由 Maa 继续跑完，结果丢弃。 */
function waitForJob(job: MaaTaskJobLike, signal: AbortSignal | undefined): Promise<unknown> {
  if (signal === undefined) return job.wait();
  if (signal.aborted) return Promise.reject(abortReason(signal));
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const onAbort = (): void => reject(abortReason(signal));
  signal.addEventListener('abort', onAbort, { once: true });
  job.wait().then(
    (value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    },
    (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    },
  );
  return promise;
}

export class MaaTaskerRecognizer implements Recognizer {
  constructor(
    private readonly tasker: MaaTaskerLike,
    private readonly capabilities: MaaRecognitionCapabilities,
  ) {}

  private assertAvailable(request: RecognitionRequest): void {
    if (request.kind === 'ocr' && !this.capabilities.ocrReady) {
      const message =
        this.capabilities.ocrUnavailableMessage ??
        'OCR model is not loaded; OCR requests cannot run';
      throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_MODEL_MISSING, message, {
        detail: this.capabilities.ocrUnavailableDetail ?? 'ocr_model_missing',
      });
    }
    if (request.kind !== 'template' && request.kind !== 'feature') return;
    if (this.capabilities.templateIds.has(request.templateId)) return;
    const known = [...this.capabilities.templateIds].sort();
    throw new CapyAgentError(
      ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
      `template ${JSON.stringify(request.templateId)} is not registered; known templates: ${
        known.length === 0 ? '(none)' : known.join(', ')
      }`,
      { detail: 'template_not_registered' },
    );
  }

  async recognize(
    request: RecognitionRequest,
    image: RecognitionImage,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    if (isAborted(signal)) throw abortReason(signal);
    this.assertAvailable(request);

    const roi = toMaaRoi(request.region, image);
    const param = buildMaaParam(request, roi);
    let job: MaaTaskJobLike;
    try {
      job = this.tasker.post_recognition(
        maaRecognitionType(request),
        param,
        toMaaImageBuffer(image.data),
      );
    } catch (error) {
      if (isAborted(signal)) throw abortReason(signal);
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_FAILED,
        `failed to post recognition: ${messageOf(error)}`,
        { detail: 'job_failed', cause: error },
      );
    }

    try {
      await waitForJob(job, signal);
    } catch (error) {
      if (isAborted(signal)) throw abortReason(signal);
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_FAILED,
        `recognition job failed: ${messageOf(error)}`,
        {
          detail: 'job_failed',
          cause: error,
        },
      );
    }
    if (isAborted(signal)) throw abortReason(signal);
    if (job.status !== MAA_JOB_SUCCEEDED) {
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_FAILED,
        `recognition job ${job.id} ended with status ${job.status}`,
        { detail: 'job_failed' },
      );
    }

    const task = this.tasker.task_detail(job.id);
    const nodeId = task?.nodes?.[0];
    if (task === null || nodeId === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_FAILED,
        `recognition job ${job.id} has no node detail`,
        { detail: 'task_detail_missing' },
      );
    }
    const reco = this.tasker.node_detail(nodeId)?.reco;
    if (reco === undefined || reco === null) {
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_FAILED,
        `recognition node ${nodeId} has no RecoDetail`,
        { detail: 'node_detail_missing' },
      );
    }
    return mapMaaResult(request, reco, image, roi);
  }
}
