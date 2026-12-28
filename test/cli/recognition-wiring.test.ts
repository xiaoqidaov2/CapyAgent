import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  assertRecognitionReady,
  createRecognizer,
  describeRecognition,
  NoRecognition,
  type RecognitionSummary,
  type RecognizerRuntime,
  resolveRecognitionDirs,
} from '../../src/cli/composition.js';
import { parseArgs } from '../../src/cli/run.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';

const BASE = [
  'run',
  '--executable',
  'C:/mock/mock-game.exe',
  '--game-profile',
  'profile.json',
  '--goal',
  'open settings',
  '--data-root',
  '.tmp-run',
  '--host-integrity',
  'medium',
  '--goal-assertion',
  '{"kind":"pixel","mode":"point","color":"#112233","region":{"x":0,"y":0,"width":1,"height":1},"point":{"x":0.5,"y":0.5}}',
];

function fakeRuntime(disposed: string[]): RecognizerRuntime {
  return {
    recognizer: new NoRecognition(),
    templateIds: ['menu-settings', 'graphics-tab'],
    templatesDir: 'C:/templates',
    ocrModelDir: 'C:/ocr',
    ocrReady: true,
    dispose: () => {
      disposed.push('runtime');
    },
  };
}

function summary(overrides: Partial<RecognitionSummary> = {}): RecognitionSummary {
  return {
    choice: 'maa',
    templatesDir: 'C:/repo/resources/templates',
    templateIds: ['menu-settings'],
    ocrModelDir: 'C:/repo/resources/maa/ocr',
    ocrReady: true,
    ...overrides,
  };
}

test('a real run defaults to the Maa recognition engine and accepts an explicit none', () => {
  assert.equal(parseArgs(BASE).recognizer, 'maa', 'the CLI default must be the real engine');
  assert.equal(parseArgs([...BASE, '--recognizer', 'none']).recognizer, 'none');
  assert.throws(
    () => parseArgs([...BASE, '--recognizer', 'bogus']),
    /--recognizer must be maa or none/,
  );
});

test('maa resolves the default directories, builds through the factory and disposes once', async () => {
  const previous = process.env.CAPYAGENT_OCR_MODELS;
  delete process.env.CAPYAGENT_OCR_MODELS;
  const calls: { templatesDir: string; ocrModelDir: string }[] = [];
  const disposed: string[] = [];
  try {
    const created = await createRecognizer('maa', {
      runtimeFactory: async (options) => {
        calls.push(options);
        return fakeRuntime(disposed);
      },
    });

    assert.deepEqual(calls, [
      {
        templatesDir: resolve(process.cwd(), 'resources', 'templates'),
        ocrModelDir: resolve(process.cwd(), 'resources', 'maa', 'ocr'),
      },
    ]);
    assert.equal(created.summary.choice, 'maa');
    assert.equal(created.summary.ocrReady, true);
    assert.deepEqual(created.summary.templateIds, ['menu-settings', 'graphics-tab']);
    assert.equal(created.summary.templatesDir, 'C:/templates');

    created.dispose();
    created.dispose();
    assert.deepEqual(disposed, ['runtime'], 'dispose must be idempotent');
  } finally {
    if (previous === undefined) delete process.env.CAPYAGENT_OCR_MODELS;
    else process.env.CAPYAGENT_OCR_MODELS = previous;
  }
});

test('CAPYAGENT_OCR_MODELS and explicit template roots override the defaults', async () => {
  const previous = process.env.CAPYAGENT_OCR_MODELS;
  const envDir = join(resolve('.'), '.tmp-ocr-models');
  process.env.CAPYAGENT_OCR_MODELS = envDir;
  const calls: { templatesDir: string; ocrModelDir: string }[] = [];
  try {
    await createRecognizer('maa', {
      templatesDir: 'assets/templates',
      runtimeFactory: async (options) => {
        calls.push(options);
        return fakeRuntime([]);
      },
    });
    assert.deepEqual(calls, [
      { templatesDir: resolve('assets/templates'), ocrModelDir: resolve(envDir) },
    ]);

    await createRecognizer('maa', {
      templatesDir: 'assets/templates',
      ocrModelDir: 'D:/models/ppocr',
      runtimeFactory: async (options) => {
        calls.push(options);
        return fakeRuntime([]);
      },
    });
    assert.deepEqual(calls[1], {
      templatesDir: resolve('assets/templates'),
      ocrModelDir: resolve('D:/models/ppocr'),
    });
  } finally {
    if (previous === undefined) delete process.env.CAPYAGENT_OCR_MODELS;
    else process.env.CAPYAGENT_OCR_MODELS = previous;
  }
});

test('none never constructs a runtime and reports that recognition is unused', async () => {
  const created = await createRecognizer('none', {
    runtimeFactory: async () => {
      throw new Error('the none choice must not load the native runtime');
    },
  });
  assert.ok(created.recognizer instanceof NoRecognition);
  assert.equal(created.summary.choice, 'none');
  assert.equal(created.summary.templatesDir, null);
  assert.equal(created.summary.ocrModelDir, null);
  created.dispose();
});

test('a missing OCR model fails explicitly with DEVICE_RECOGNITION_MODEL_MISSING', () => {
  const missing = summary({
    ocrReady: false,
    ocrUnavailableDetail: 'ocr_model_missing',
    ocrUnavailableMessage: 'OCR model files missing in C:/ocr: rec.onnx',
  });
  assert.throws(
    () => assertRecognitionReady(missing),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.DEVICE_RECOGNITION_MODEL_MISSING);
      assert.equal(error.detail, 'ocr_model_missing');
      assert.match(error.message, /rec\.onnx/);
      return true;
    },
  );
  assert.doesNotThrow(() => assertRecognitionReady(summary({ choice: 'none' })));
});

test('the dry-run recognition section prints directories, readiness and both choices', () => {
  const ready = new Map(describeRecognition(summary()).map((entry) => [entry.label, entry.value]));
  assert.equal(ready.get('choice'), 'maa');
  assert.match(ready.get('templatesDir') ?? '', /resources[\\/]templates$/);
  assert.equal(ready.get('templates'), '1 registered: menu-settings');
  assert.equal(ready.get('ocr'), 'ready');
  assert.equal(ready.get('choices'), 'maa, none');

  const missing = new Map(
    describeRecognition(
      summary({
        ocrReady: false,
        ocrUnavailableDetail: 'ocr_model_missing',
        ocrUnavailableMessage: 'OCR model files missing in C:/ocr: rec.onnx',
      }),
    ).map((entry) => [entry.label, entry.value]),
  );
  assert.match(missing.get('ocr') ?? '', /^MISSING — .*rec\.onnx/);
});

test('a data-root templates directory wins over the cwd default when it exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-recognition-'));
  try {
    await mkdir(join(root, 'templates'));
    assert.equal(
      resolveRecognitionDirs({ dataRoot: root }).templatesDir,
      join(root, 'templates'),
      'an existing <dataRoot>/templates must be used',
    );
    assert.equal(
      resolveRecognitionDirs({ dataRoot: root, templatesDir: 'assets/templates' }).templatesDir,
      resolve('assets/templates'),
      'an explicit templatesDir must still win',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a data root without a templates directory keeps the cwd default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-recognition-'));
  try {
    assert.equal(
      resolveRecognitionDirs({ dataRoot: root }).templatesDir,
      resolve(process.cwd(), 'resources', 'templates'),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createRecognizer forwards the resolved data-root directory to the runtime factory', async () => {
  const previous = process.env.CAPYAGENT_OCR_MODELS;
  delete process.env.CAPYAGENT_OCR_MODELS;
  const root = await mkdtemp(join(tmpdir(), 'capyagent-recognition-'));
  const calls: { templatesDir: string; ocrModelDir: string }[] = [];
  try {
    await mkdir(join(root, 'templates'));
    const created = await createRecognizer('maa', {
      dataRoot: root,
      runtimeFactory: async (options) => {
        calls.push(options);
        return { ...fakeRuntime([]), templatesDir: options.templatesDir };
      },
    });
    assert.deepEqual(calls, [
      {
        templatesDir: join(root, 'templates'),
        ocrModelDir: resolve(process.cwd(), 'resources', 'maa', 'ocr'),
      },
    ]);
    assert.equal(created.summary.templatesDir, join(root, 'templates'));
    created.dispose();
  } finally {
    if (previous === undefined) delete process.env.CAPYAGENT_OCR_MODELS;
    else process.env.CAPYAGENT_OCR_MODELS = previous;
    await rm(root, { recursive: true, force: true });
  }
});
