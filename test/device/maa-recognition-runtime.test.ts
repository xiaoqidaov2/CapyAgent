import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RecognitionImage } from '../../src/contracts/recognition.js';
import { MAA_JOB_SUCCEEDED } from '../../src/device/windows/maa-recognition-mapping.js';
import {
  createMaaRecognitionRuntime,
  type MaaRecognitionModuleLike,
  type MaaResourceLike,
  type MaaTaskerHandleLike,
} from '../../src/device/windows/maa-recognition-runtime.js';
import type {
  MaaNodeDetailLike,
  MaaTaskDetailLike,
  MaaTaskJobLike,
} from '../../src/device/windows/maa-tasker-recognizer.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const IMAGE: RecognitionImage = { data: new Uint8Array([1, 2, 3]), width: 10, height: 10 };

class FakeJob implements MaaTaskJobLike {
  constructor(
    readonly id: string,
    readonly status: number,
  ) {}

  async wait(): Promise<void> {}
}

class FakeResource implements MaaResourceLike {
  static readonly instances: FakeResource[] = [];

  readonly images = new Map<string, ArrayBuffer>();
  readonly ocrPaths: string[] = [];
  ocrStatus: number = MAA_JOB_SUCCEEDED;
  destroyed = false;

  constructor() {
    FakeResource.instances.push(this);
  }

  override_image(imageName: string, image: ArrayBuffer): void {
    this.images.set(imageName, image);
  }

  post_ocr_model(path: string): MaaTaskJobLike {
    this.ocrPaths.push(path);
    return new FakeJob(`res-${this.ocrPaths.length}`, this.ocrStatus);
  }

  destroy(): void {
    this.destroyed = true;
  }
}

class BrokenResource extends FakeResource {
  override override_image(): void {
    throw new Error('decode failed');
  }
}

class FakeTasker implements MaaTaskerHandleLike {
  static readonly instances: FakeTasker[] = [];

  resource: MaaResourceLike | null = null;
  destroyed = false;
  task: MaaTaskDetailLike | null = { nodes: ['node-1'] };
  node: MaaNodeDetailLike | null = { reco: { hit: false } };

  constructor() {
    FakeTasker.instances.push(this);
  }

  post_recognition(): MaaTaskJobLike {
    return new FakeJob('task-1', MAA_JOB_SUCCEEDED);
  }

  task_detail(): MaaTaskDetailLike | null {
    return this.task;
  }

  node_detail(): MaaNodeDetailLike | null {
    return this.node;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

class BrokenTasker extends FakeTasker {
  constructor() {
    super();
    throw new Error('no tasker');
  }
}

function moduleWith(
  resource: new () => MaaResourceLike,
  tasker: new () => MaaTaskerHandleLike,
): MaaRecognitionModuleLike {
  return { Resource: resource, Tasker: tasker };
}

function resetFakes(): void {
  FakeResource.instances.length = 0;
  FakeTasker.instances.length = 0;
}

async function makeDirs(): Promise<{ root: string; templatesDir: string; ocrDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-recognition-'));
  const templatesDir = join(root, 'templates');
  const ocrDir = join(root, 'ocr');
  await mkdir(templatesDir, { recursive: true });
  return { root, templatesDir, ocrDir };
}

async function writeOcrModels(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const file of ['det.onnx', 'rec.onnx', 'keys.txt']) {
    await writeFile(join(dir, file), 'stub');
  }
}

test('registers every PNG template and loads OCR from the configured directory', async () => {
  resetFakes();
  const dirs = await makeDirs();
  try {
    await writeFile(join(dirs.templatesDir, 'hp.png'), TINY_PNG);
    await writeFile(join(dirs.templatesDir, 'notes.txt'), 'ignored');
    await writeOcrModels(dirs.ocrDir);

    const runtime = await createMaaRecognitionRuntime({
      templatesDir: dirs.templatesDir,
      ocrModelDir: dirs.ocrDir,
      maaModule: moduleWith(FakeResource, FakeTasker),
    });

    const resource = FakeResource.instances[0];
    const tasker = FakeTasker.instances[0];
    assert.ok(resource !== undefined);
    assert.ok(tasker !== undefined);
    assert.deepEqual(runtime.templateIds, ['hp']);
    assert.equal(runtime.ocrReady, true);
    assert.equal(runtime.ocrUnavailableMessage, undefined);
    assert.equal(tasker.resource, resource);
    assert.deepEqual(resource.ocrPaths, [dirs.ocrDir]);
    assert.equal(resource.images.get('hp')?.byteLength, TINY_PNG.byteLength);
    assert.equal(resource.images.has('notes'), false);

    runtime.dispose();
    assert.equal(tasker.destroyed, true);
    assert.equal(resource.destroyed, true);
    runtime.dispose();
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
});

test('missing OCR models leave the runtime usable but OCR fails explicitly', async () => {
  resetFakes();
  const dirs = await makeDirs();
  try {
    await rm(dirs.templatesDir, { recursive: true, force: true });
    const runtime = await createMaaRecognitionRuntime({
      templatesDir: dirs.templatesDir,
      ocrModelDir: dirs.ocrDir,
      maaModule: moduleWith(FakeResource, FakeTasker),
    });

    assert.deepEqual(runtime.templateIds, []);
    assert.equal(runtime.ocrReady, false);
    assert.match(runtime.ocrUnavailableMessage ?? '', /det\.onnx/);
    await assert.rejects(
      runtime.recognizer.recognize(
        { kind: 'ocr', text: 'x', mode: 'contains', region: { x: 0, y: 0, width: 1, height: 1 } },
        IMAGE,
      ),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.DEVICE_RECOGNITION_MODEL_MISSING &&
        error.detail === 'ocr_model_missing',
    );
    runtime.dispose();
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
});

test('an unknown template at runtime fails explicitly', async () => {
  resetFakes();
  const dirs = await makeDirs();
  try {
    await writeOcrModels(dirs.ocrDir);
    const runtime = await createMaaRecognitionRuntime({
      templatesDir: dirs.templatesDir,
      ocrModelDir: dirs.ocrDir,
      maaModule: moduleWith(FakeResource, FakeTasker),
    });

    await assert.rejects(
      runtime.recognizer.recognize(
        {
          kind: 'template',
          templateId: 'absent',
          region: { x: 0, y: 0, width: 1, height: 1 },
          threshold: 0.9,
        },
        IMAGE,
      ),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING &&
        error.detail === 'template_not_registered',
    );
    runtime.dispose();
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
});

test('CAPYAGENT_OCR_MODELS overrides the default OCR model directory', async () => {
  resetFakes();
  const dirs = await makeDirs();
  const previous = process.env.CAPYAGENT_OCR_MODELS;
  try {
    await writeOcrModels(dirs.ocrDir);
    process.env.CAPYAGENT_OCR_MODELS = dirs.ocrDir;
    const runtime = await createMaaRecognitionRuntime({
      templatesDir: dirs.templatesDir,
      maaModule: moduleWith(FakeResource, FakeTasker),
    });

    assert.equal(runtime.ocrModelDir, dirs.ocrDir);
    assert.deepEqual(FakeResource.instances[0]?.ocrPaths, [dirs.ocrDir]);
    runtime.dispose();
  } finally {
    if (previous === undefined) delete process.env.CAPYAGENT_OCR_MODELS;
    else process.env.CAPYAGENT_OCR_MODELS = previous;
    await rm(dirs.root, { recursive: true, force: true });
  }
});

test('a failed OCR model load is reported on OCR requests, not as a miss', async () => {
  resetFakes();
  const dirs = await makeDirs();
  try {
    await writeOcrModels(dirs.ocrDir);
    const resourceClass = class extends FakeResource {
      override ocrStatus = 4000;
    };
    const runtime = await createMaaRecognitionRuntime({
      templatesDir: dirs.templatesDir,
      ocrModelDir: dirs.ocrDir,
      maaModule: moduleWith(resourceClass, FakeTasker),
    });

    assert.equal(runtime.ocrReady, false);
    assert.match(runtime.ocrUnavailableMessage ?? '', /status 4000/);
    await assert.rejects(
      runtime.recognizer.recognize(
        { kind: 'ocr', text: 'x', mode: 'contains', region: { x: 0, y: 0, width: 1, height: 1 } },
        IMAGE,
      ),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.DEVICE_RECOGNITION_MODEL_MISSING &&
        error.detail === 'ocr_model_load_failed',
    );
    runtime.dispose();
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
});

test('a Tasker construction failure destroys the Resource and reports MAA_LOAD_FAILED', async () => {
  resetFakes();
  const dirs = await makeDirs();
  try {
    await assert.rejects(
      createMaaRecognitionRuntime({
        templatesDir: dirs.templatesDir,
        ocrModelDir: dirs.ocrDir,
        maaModule: moduleWith(FakeResource, BrokenTasker),
      }),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.DEVICE_MAA_LOAD_FAILED,
    );
    assert.equal(FakeResource.instances[0]?.destroyed, true);
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
});

test('a template that cannot be registered aborts the factory with a load error', async () => {
  resetFakes();
  const dirs = await makeDirs();
  try {
    await writeFile(join(dirs.templatesDir, 'broken.png'), TINY_PNG);
    await writeOcrModels(dirs.ocrDir);

    await assert.rejects(
      createMaaRecognitionRuntime({
        templatesDir: dirs.templatesDir,
        ocrModelDir: dirs.ocrDir,
        maaModule: moduleWith(BrokenResource, FakeTasker),
      }),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING &&
        error.detail === 'template_load_failed',
    );
    assert.equal(FakeTasker.instances[0]?.destroyed, true);
    assert.equal(FakeResource.instances[0]?.destroyed, true);
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
});
