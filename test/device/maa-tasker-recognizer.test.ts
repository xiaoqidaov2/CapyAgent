import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RecognitionImage } from '../../src/contracts/recognition.js';
import type {
  MaaRecognitionDetail,
  MaaRecognitionType,
} from '../../src/device/windows/maa-recognition-mapping.js';
import { MAA_JOB_SUCCEEDED } from '../../src/device/windows/maa-recognition-mapping.js';
import {
  type MaaNodeDetailLike,
  type MaaRecognitionCapabilities,
  type MaaTaskDetailLike,
  type MaaTaskerLike,
  MaaTaskerRecognizer,
  type MaaTaskJobLike,
} from '../../src/device/windows/maa-tasker-recognizer.js';

type Call = { type: MaaRecognitionType; param: Record<string, unknown>; image: ArrayBuffer };

class FakeJob implements MaaTaskJobLike {
  constructor(
    readonly id: string,
    readonly status: number,
    private readonly waitImpl: () => Promise<unknown> = async () => undefined,
  ) {}

  wait(): Promise<unknown> {
    return this.waitImpl();
  }
}

class FakeTasker implements MaaTaskerLike {
  readonly calls: Call[] = [];
  jobStatus: number = MAA_JOB_SUCCEEDED;
  task: MaaTaskDetailLike | null = { nodes: ['node-1'] };
  node: MaaNodeDetailLike | null = { reco: null };
  waitImpl: (() => Promise<unknown>) | undefined;

  post_recognition(
    type: MaaRecognitionType,
    param: Record<string, unknown>,
    image: ArrayBuffer,
  ): MaaTaskJobLike {
    this.calls.push({ type, param, image });
    return new FakeJob(`task-${this.calls.length}`, this.jobStatus, this.waitImpl);
  }

  task_detail(_id: string): MaaTaskDetailLike | null {
    return this.task;
  }

  node_detail(_id: string): MaaNodeDetailLike | null {
    return this.node;
  }
}

const IMAGE: RecognitionImage = { data: new Uint8Array([1, 2, 3, 4]), width: 100, height: 50 };

const CAPABLE: MaaRecognitionCapabilities = {
  templateIds: new Set(['tpl-hp', 'icon']),
  ocrReady: true,
};

function recognitionWith(detail: MaaRecognitionDetail | null): FakeTasker {
  const tasker = new FakeTasker();
  tasker.node = { reco: detail };
  return tasker;
}

test('maps a template request through Tasker.post_recognition and normalizes the box', async () => {
  const tasker = recognitionWith({
    hit: true,
    box: [10, 10, 50, 20],
    detail: {
      all: [{ box: [10, 10, 50, 20], score: 0.93 }],
      filtered: [{ box: [10, 10, 50, 20], score: 0.93 }],
      best: { box: [10, 10, 50, 20], score: 0.93 },
    },
  });
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  const result = await recognizer.recognize(
    {
      kind: 'template',
      templateId: 'tpl-hp',
      region: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      threshold: 0.9,
    },
    IMAGE,
  );

  const call = tasker.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.type, 'TemplateMatch');
  assert.deepEqual(call.param.roi, [10, 10, 50, 20]);
  assert.deepEqual(call.param.template, ['tpl-hp']);
  assert.deepEqual(call.param.threshold, [0.9]);
  assert.deepEqual(new Uint8Array(call.image), new Uint8Array([1, 2, 3, 4]));
  assert.deepEqual(result, {
    kind: 'template',
    hit: true,
    score: 0.93,
    box: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
  });
});

test('maps OCR results to text candidates, dropping empty text entries', async () => {
  const tasker = recognitionWith({
    hit: true,
    detail: {
      all: [
        { text: '背包', score: 0.8, box: [0, 0, 10, 5] },
        { text: '', score: 0, box: [10, 0, 5, 5] },
        { text: '12/20', score: 0.95, box: [10, 0, 20, 5] },
      ],
      best: { text: '12/20', score: 0.95, box: [10, 0, 20, 5] },
    },
  });
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  const result = await recognizer.recognize(
    {
      kind: 'ocr',
      text: '12/20',
      mode: 'contains',
      region: { x: 0, y: 0, width: 0.5, height: 0.5 },
    },
    IMAGE,
  );

  assert.equal(tasker.calls[0]?.type, 'OCR');
  assert.deepEqual(tasker.calls[0]?.param, { roi: [0, 0, 50, 25] });
  assert.deepEqual(result, {
    kind: 'ocr',
    hit: true,
    text: '12/20',
    score: 0.95,
    box: { x: 0.1, y: 0, width: 0.2, height: 0.1 },
    candidates: [
      { text: '背包', score: 0.8, box: { x: 0, y: 0, width: 0.1, height: 0.1 } },
      { text: '12/20', score: 0.95, box: { x: 0.1, y: 0, width: 0.2, height: 0.1 } },
    ],
  });
});

test('maps a color request to ColorMatch bounds and scores the matched ratio', async () => {
  const tasker = recognitionWith({
    hit: true,
    detail: { all: [{ count: 500 }], best: { count: 500 } },
  });
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  const result = await recognizer.recognize(
    {
      kind: 'color',
      color: '#102030',
      tolerance: 16,
      region: { x: 0, y: 0, width: 0.5, height: 0.4 },
    },
    IMAGE,
  );

  const call = tasker.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.type, 'ColorMatch');
  assert.deepEqual(call.param.roi, [0, 0, 50, 20]);
  assert.deepEqual(call.param.lower, [[0, 16, 32]]);
  assert.deepEqual(call.param.upper, [[32, 48, 64]]);
  assert.deepEqual(result, { kind: 'color', hit: true, score: 0.5 });
});

test('maps a feature request to FeatureMatch with the requested count', async () => {
  const tasker = recognitionWith({
    hit: true,
    detail: { all: [{}, {}, {}], best: { count: 3, box: [0, 0, 10, 10] } },
  });
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  const result = await recognizer.recognize(
    {
      kind: 'feature',
      templateId: 'icon',
      count: 2,
      region: { x: 0, y: 0, width: 0.2, height: 0.2 },
    },
    IMAGE,
  );

  const call = tasker.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.type, 'FeatureMatch');
  assert.deepEqual(call.param.template, ['icon']);
  assert.equal(call.param.count, 2);
  assert.deepEqual(result, {
    kind: 'feature',
    hit: true,
    count: 3,
    box: { x: 0, y: 0, width: 0.1, height: 0.2 },
  });
});

test('a missing task detail reports task_detail_missing instead of a miss', async () => {
  const tasker = new FakeTasker();
  tasker.task = null;
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'template',
        templateId: 'tpl-hp',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_FAILED &&
      error.detail === 'task_detail_missing',
  );
});

test('an aborted signal rejects before calling the binding', async () => {
  const tasker = new FakeTasker();
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);
  const controller = new AbortController();
  controller.abort(new Error('stop now'));

  await assert.rejects(
    recognizer.recognize(
      { kind: 'ocr', text: 'x', mode: 'contains', region: { x: 0, y: 0, width: 1, height: 1 } },
      IMAGE,
      controller.signal,
    ),
    /stop now/,
  );
  assert.equal(tasker.calls.length, 0);
});

test('an abort during the recognition wait wins over the pending job', async () => {
  const tasker = new FakeTasker();
  tasker.waitImpl = () => new Promise(() => {});
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);
  const controller = new AbortController();

  const pending = recognizer.recognize(
    { kind: 'ocr', text: 'x', mode: 'contains', region: { x: 0, y: 0, width: 1, height: 1 } },
    IMAGE,
    controller.signal,
  );
  controller.abort(new Error('stop now'));
  await assert.rejects(pending, /stop now/);
  assert.equal(tasker.calls.length, 1);
});

test('an invalid color fails before reaching the binding', async () => {
  const tasker = new FakeTasker();
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      { kind: 'color', color: 'red', region: { x: 0, y: 0, width: 1, height: 1 } },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  assert.equal(tasker.calls.length, 0);
});

test('an unregistered template fails explicitly instead of returning a miss', async () => {
  const tasker = new FakeTasker();
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'template',
        templateId: 'missing-template',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING &&
      error.detail === 'template_not_registered' &&
      error.message.includes('tpl-hp'),
  );
  assert.equal(tasker.calls.length, 0);
});

test('an unregistered feature template fails explicitly', async () => {
  const tasker = new FakeTasker();
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'feature',
        templateId: 'missing-template',
        count: 1,
        region: { x: 0, y: 0, width: 1, height: 1 },
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
  );
  assert.equal(tasker.calls.length, 0);
});

test('OCR without a loaded model fails explicitly instead of returning a miss', async () => {
  const tasker = new FakeTasker();
  const recognizer = new MaaTaskerRecognizer(tasker, {
    templateIds: new Set(),
    ocrReady: false,
    ocrUnavailableDetail: 'ocr_model_missing',
    ocrUnavailableMessage: 'OCR model files missing in C:/models',
  });

  await assert.rejects(
    recognizer.recognize(
      { kind: 'ocr', text: 'x', mode: 'contains', region: { x: 0, y: 0, width: 1, height: 1 } },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_MODEL_MISSING &&
      error.detail === 'ocr_model_missing' &&
      error.message.includes('C:/models'),
  );
  assert.equal(tasker.calls.length, 0);
});

class ThrowingTasker extends FakeTasker {
  override post_recognition(): MaaTaskJobLike {
    throw new Error('native boom');
  }
}

test('a failed recognition job reports job_failed', async () => {
  const tasker = new FakeTasker();
  tasker.jobStatus = 4000;
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'template',
        templateId: 'tpl-hp',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_FAILED &&
      error.detail === 'job_failed',
  );
});

test('a native post_recognition throw reports job_failed', async () => {
  const recognizer = new MaaTaskerRecognizer(new ThrowingTasker(), CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'template',
        templateId: 'tpl-hp',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_FAILED &&
      error.detail === 'job_failed' &&
      error.message.includes('native boom'),
  );
});

test('a task without nodes reports task_detail_missing', async () => {
  const tasker = new FakeTasker();
  tasker.task = { nodes: [] };
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'template',
        templateId: 'tpl-hp',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_FAILED &&
      error.detail === 'task_detail_missing',
  );
});

test('a node without RecoDetail reports node_detail_missing', async () => {
  const tasker = new FakeTasker();
  tasker.node = null;
  const recognizer = new MaaTaskerRecognizer(tasker, CAPABLE);

  await assert.rejects(
    recognizer.recognize(
      {
        kind: 'template',
        templateId: 'tpl-hp',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
      IMAGE,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_RECOGNITION_FAILED &&
      error.detail === 'node_detail_missing',
  );
});
