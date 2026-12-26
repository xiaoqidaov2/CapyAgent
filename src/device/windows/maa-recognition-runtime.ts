import type { Dirent } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { CapyAgentError, ERROR, messageOf } from '../../contracts/errors.js';
import type { Recognizer } from '../../contracts/recognition.js';
import { MAA_JOB_SUCCEEDED, toMaaImageBuffer } from './maa-recognition-mapping.js';
import {
  type MaaOcrUnavailableDetail,
  type MaaTaskerLike,
  MaaTaskerRecognizer,
  type MaaTaskJobLike,
} from './maa-tasker-recognizer.js';

/**
 * 真实识别运行时：建 Resource/Tasker、加载 OCR 模型、注册模板（TRD §5.2、§6.1）。
 *
 * 原生模块只在这里加载，测试注入 `maaModule` 即可覆盖装配；识别调用本身不 import
 * `@maaxyz/maa-node`。工厂不抛「缺少 OCR 模型」——模型缺失时运行时仍可跑模板/颜色，
 * 但 OCR 请求会以 `DEVICE_RECOGNITION_MODEL_MISSING` 显式失败，不会静默返回 miss。
 */

export type MaaResourceLike = {
  override_image(imageName: string, image: ArrayBuffer): void;
  post_ocr_model(path: string): MaaTaskJobLike;
  destroy(): void;
};

export type MaaTaskerHandleLike = MaaTaskerLike & {
  resource: MaaResourceLike | null;
  destroy(): void;
};

export type MaaRecognitionModuleLike = {
  Resource: new () => MaaResourceLike;
  Tasker: new () => MaaTaskerHandleLike;
};

export type MaaRecognitionRuntimeOptions = {
  /** 默认 `<cwd>/resources/templates`。 */
  readonly templatesDir?: string;
  /** 默认 `CAPYAGENT_OCR_MODELS`，否则 `<cwd>/resources/maa/ocr`。 */
  readonly ocrModelDir?: string;
  /** 测试注入；缺省 `require('@maaxyz/maa-node')`。 */
  readonly maaModule?: MaaRecognitionModuleLike;
};

export type MaaRecognitionRuntime = {
  readonly recognizer: Recognizer;
  /** 已成功注册的模板名（文件名去掉 `.png`）。 */
  readonly templateIds: readonly string[];
  readonly templatesDir: string;
  readonly ocrModelDir: string;
  readonly ocrReady: boolean;
  /** OCR 不可用时的机器可读原因；可用时为 undefined。 */
  readonly ocrUnavailableDetail: MaaOcrUnavailableDetail | undefined;
  /** OCR 不可用时的诊断文本；可用时为 undefined。 */
  readonly ocrUnavailableMessage: string | undefined;
  dispose(): void;
};

const OCR_MODEL_FILES = ['det.onnx', 'rec.onnx', 'keys.txt'] as const;

function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function defaultOcrModelDir(): string {
  const configured = process.env.CAPYAGENT_OCR_MODELS?.trim();
  return configured !== undefined && configured.length > 0
    ? resolve(configured)
    : resolve(process.cwd(), 'resources', 'maa', 'ocr');
}

function loadMaaModule(): MaaRecognitionModuleLike {
  try {
    const require = createRequire(import.meta.url);
    return require('@maaxyz/maa-node') as MaaRecognitionModuleLike;
  } catch (error) {
    throw new CapyAgentError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node', {
      cause: error,
    });
  }
}

async function registerTemplates(
  resource: MaaResourceLike,
  templatesDir: string,
): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(templatesDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingPath(error)) return [];
    throw new CapyAgentError(
      ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
      `failed to read templates directory ${templatesDir}: ${messageOf(error)}`,
      { detail: 'template_load_failed', cause: error },
    );
  }

  const files = entries
    .filter((entry) => entry.isFile() && /\.png$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const registered: string[] = [];
  for (const file of files) {
    const templateId = file.replace(/\.png$/i, '');
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(join(templatesDir, file)));
    } catch (error) {
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
        `failed to read template ${file} in ${templatesDir}: ${messageOf(error)}`,
        { detail: 'template_load_failed', cause: error },
      );
    }
    try {
      resource.override_image(templateId, toMaaImageBuffer(bytes));
    } catch (error) {
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
        `failed to register template ${file} in ${templatesDir}: ${messageOf(error)}`,
        { detail: 'template_load_failed', cause: error },
      );
    }
    registered.push(templateId);
  }
  return registered;
}

type OcrState =
  | { readonly ready: true }
  | {
      readonly ready: false;
      readonly detail: MaaOcrUnavailableDetail;
      readonly message: string;
    };

async function loadOcrModel(resource: MaaResourceLike, ocrModelDir: string): Promise<OcrState> {
  const missing: string[] = [];
  for (const file of OCR_MODEL_FILES) {
    try {
      await access(join(ocrModelDir, file));
    } catch {
      missing.push(file);
    }
  }
  if (missing.length > 0) {
    return {
      ready: false,
      detail: 'ocr_model_missing',
      message: `OCR model files missing in ${ocrModelDir}: ${missing.join(', ')}`,
    };
  }

  try {
    const job = resource.post_ocr_model(ocrModelDir);
    await job.wait();
    if (job.status !== MAA_JOB_SUCCEEDED) {
      return {
        ready: false,
        detail: 'ocr_model_load_failed',
        message: `post_ocr_model(${ocrModelDir}) ended with status ${job.status}`,
      };
    }
    return { ready: true };
  } catch (error) {
    return {
      ready: false,
      detail: 'ocr_model_load_failed',
      message: `post_ocr_model(${ocrModelDir}) failed: ${messageOf(error)}`,
    };
  }
}

export async function createMaaRecognitionRuntime(
  options: MaaRecognitionRuntimeOptions = {},
): Promise<MaaRecognitionRuntime> {
  const templatesDir = resolve(
    options.templatesDir ?? join(process.cwd(), 'resources', 'templates'),
  );
  const ocrModelDir = resolve(options.ocrModelDir ?? defaultOcrModelDir());
  const maa = options.maaModule ?? loadMaaModule();

  const resource = new maa.Resource();
  let tasker: MaaTaskerHandleLike;
  try {
    tasker = new maa.Tasker();
  } catch (error) {
    resource.destroy();
    throw new CapyAgentError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to create Maa Tasker', {
      cause: error,
    });
  }
  let templateIds: readonly string[];
  let ocr: OcrState;
  try {
    templateIds = await registerTemplates(resource, templatesDir);
    tasker.resource = resource;
    ocr = await loadOcrModel(resource, ocrModelDir);
  } catch (error) {
    tasker.destroy();
    resource.destroy();
    throw error;
  }

  let disposed = false;
  const recognizer = new MaaTaskerRecognizer(tasker, {
    templateIds: new Set(templateIds),
    ocrReady: ocr.ready,
    ...(ocr.ready ? {} : { ocrUnavailableDetail: ocr.detail, ocrUnavailableMessage: ocr.message }),
  });

  return {
    recognizer,
    templateIds,
    templatesDir,
    ocrModelDir,
    ocrReady: ocr.ready,
    ocrUnavailableDetail: ocr.ready ? undefined : ocr.detail,
    ocrUnavailableMessage: ocr.ready ? undefined : ocr.message,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        tasker.destroy();
      } finally {
        resource.destroy();
      }
    },
  };
}
