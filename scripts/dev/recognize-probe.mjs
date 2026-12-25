#!/usr/bin/env node
/**
 * 真实识别探针：对一张 PNG 或当前窗口截图跑 OCR / 模板 / 颜色识别。
 *
 * 先 `npm run build`，再：
 *   node scripts/dev/recognize-probe.mjs --image shot.png \
 *     --template crop.png --template-id probe --text CAPYAGENT --color '#2078C8'
 *
 * 不传 --image 时按窗口截图：
 *   node scripts/dev/recognize-probe.mjs --title 记事本 --save-shot .tmp-ocr/window.png
 *   node scripts/dev/recognize-probe.mjs --foreground
 *   node scripts/dev/recognize-probe.mjs --hwnd 0x1A2B3C
 *
 * 输出 JSON；任一步识别报错时退出码 1，错误码与 detail 原样打印。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const RUNTIME_ENTRY = path.join(
  ROOT,
  'dist',
  'src',
  'device',
  'windows',
  'maa-recognition-runtime.js',
);

function usage(message) {
  if (message !== undefined) console.error(message);
  console.error(
    [
      'usage: node scripts/dev/recognize-probe.mjs [--image <png>] [--title <text> | --hwnd <id> | --foreground]',
      '       [--save-shot <png>] [--template <png>] [--template-id <id>] [--text <expected>]',
      '       [--color <#RRGGBB>] [--tolerance <0-255>] [--region x,y,w,h]',
      '       [--capture framepool|printwindow] [--ocr-dir <dir>] [--threshold <0-1>]',
    ].join('\n'),
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    capture: 'framepool',
    threshold: 0.8,
    region: '0,0,1,1',
    templateId: 'probe',
  };
  const valueFor = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) usage(`${flag} needs a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--image':
        options.image = path.resolve(valueFor(i, arg));
        i += 1;
        break;
      case '--title':
        options.title = valueFor(i, arg);
        i += 1;
        break;
      case '--hwnd':
        options.hwnd = valueFor(i, arg);
        i += 1;
        break;
      case '--foreground':
        options.foreground = true;
        break;
      case '--save-shot':
        options.saveShot = path.resolve(valueFor(i, arg));
        i += 1;
        break;
      case '--template':
        options.template = path.resolve(valueFor(i, arg));
        i += 1;
        break;
      case '--template-id':
        options.templateId = valueFor(i, arg);
        i += 1;
        break;
      case '--text':
        options.text = valueFor(i, arg);
        i += 1;
        break;
      case '--color':
        options.color = valueFor(i, arg);
        i += 1;
        break;
      case '--tolerance':
        options.tolerance = Number(valueFor(i, arg));
        i += 1;
        break;
      case '--region':
        options.region = valueFor(i, arg);
        i += 1;
        break;
      case '--capture':
        options.capture = valueFor(i, arg);
        i += 1;
        break;
      case '--ocr-dir':
        options.ocrDir = path.resolve(valueFor(i, arg));
        i += 1;
        break;
      case '--threshold':
        options.threshold = Number(valueFor(i, arg));
        i += 1;
        break;
      case '--help':
      case '-h':
        usage();
        break;
      default:
        usage(`unknown argument: ${arg}`);
    }
  }
  if (
    options.image !== undefined &&
    (options.title !== undefined || options.hwnd !== undefined || options.foreground === true)
  ) {
    usage('--image cannot be combined with window selection');
  }
  if (
    [options.title, options.hwnd, options.foreground].filter((value) => value !== undefined)
      .length > 1
  ) {
    usage('choose one of --title, --hwnd or --foreground');
  }
  if (options.capture !== 'framepool' && options.capture !== 'printwindow') {
    usage('--capture must be framepool or printwindow');
  }
  if (!Number.isFinite(options.threshold) || options.threshold < 0 || options.threshold > 1) {
    usage('--threshold must be within 0..1');
  }
  if (
    options.tolerance !== undefined &&
    (!Number.isInteger(options.tolerance) || options.tolerance < 0 || options.tolerance > 255)
  ) {
    usage('--tolerance must be an integer within 0..255');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.templateId)) {
    usage('--template-id may only contain letters, digits, dot, underscore and dash');
  }
  return options;
}

function parseRegion(raw) {
  const parts = raw.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) {
    usage('--region must be x,y,w,h in 0..1');
  }
  const [x, y, width, height] = parts;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) {
    usage('--region must stay inside 0..1 and have positive width/height');
  }
  return { x, y, width, height };
}

/** 只读 PNG 的 IHDR 宽高；识别层要的是截图像素尺寸，不解码像素。 */
function pngSize(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature)) {
    throw new Error('image must be a PNG file');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function hwndKey(raw) {
  const trimmed = raw.trim();
  return BigInt(trimmed).toString();
}

function foregroundHwnd() {
  const output = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Add-Type -Name W -Namespace Native -MemberDefinition \'[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();\'; [Native.W]::GetForegroundWindow().ToInt64()',
    ],
    { encoding: 'utf8' },
  );
  return output.trim();
}

async function captureWindow(options) {
  const require = createRequire(import.meta.url);
  const maa = require('@maaxyz/maa-node');
  const rows = (await maa.Win32Controller.find()) ?? [];

  let selected;
  if (options.title !== undefined) {
    const needle = options.title.toLowerCase();
    selected = rows.find((row) => String(row[2]).toLowerCase().includes(needle));
    if (selected === undefined) {
      const titles = rows
        .map((row) => String(row[2]))
        .filter((title) => title.length > 0)
        .slice(0, 30);
      throw new Error(
        `no window title contains ${JSON.stringify(options.title)}; visible: ${JSON.stringify(titles)}`,
      );
    }
  } else if (options.hwnd !== undefined) {
    const key = hwndKey(options.hwnd);
    selected = rows.find((row) => hwndKey(String(row[0])) === key) ?? [key, '', ''];
  } else {
    const key = hwndKey(foregroundHwnd());
    selected = rows.find((row) => hwndKey(String(row[0])) === key) ?? [key, '', ''];
  }

  const handle = String(selected[0]);
  const captureFlag =
    maa.Win32ScreencapMethod[options.capture === 'printwindow' ? 'PrintWindow' : 'FramePool'];
  const inputFlag = maa.Win32InputMethod.PostMessage;
  const controller = new maa.Win32Controller(handle, captureFlag, inputFlag, inputFlag);
  try {
    const connection = controller.post_connection();
    await connection.wait();
    if (!connection.succeeded)
      throw new Error(`window connect failed with status ${connection.status}`);
    const screencap = controller.post_screencap();
    await screencap.wait();
    const data = screencap.get();
    if (data === null)
      throw new Error(`window screencap returned no image (status ${screencap.status})`);
    return {
      buffer: Buffer.from(data),
      window: {
        hwnd: handle,
        className: selected[1],
        title: selected[2],
        capture: options.capture,
      },
    };
  } finally {
    controller.destroy();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(RUNTIME_ENTRY)) {
    usage(`built runtime not found at ${RUNTIME_ENTRY}; run npm run build first`);
  }
  const { createMaaRecognitionRuntime } = await import(pathToFileURL(RUNTIME_ENTRY).href);

  const region = parseRegion(options.region);
  let imageBytes;
  let windowInfo;
  if (options.image !== undefined) {
    imageBytes = await readFile(options.image);
  } else {
    const captured = await captureWindow(options);
    imageBytes = captured.buffer;
    windowInfo = captured.window;
    if (options.saveShot !== undefined) await writeFile(options.saveShot, imageBytes);
  }
  const size = pngSize(imageBytes);
  const image = { data: new Uint8Array(imageBytes), width: size.width, height: size.height };

  let templatesDir;
  let tempTemplatesDir;
  if (options.template !== undefined) {
    tempTemplatesDir = await mkdtemp(path.join(tmpdir(), 'capyagent-recognition-'));
    templatesDir = tempTemplatesDir;
    await writeFile(
      path.join(templatesDir, `${options.templateId}.png`),
      await readFile(options.template),
    );
  }
  const ocrModelDir =
    options.ocrDir ??
    path.resolve(
      process.env.CAPYAGENT_OCR_MODELS?.trim() || path.join(ROOT, 'resources', 'maa', 'ocr'),
    );

  const report = {
    image: { source: options.image ?? 'window', width: size.width, height: size.height },
    ...(windowInfo === undefined ? {} : { window: windowInfo }),
    region,
    ocr: null,
    template: null,
    color: null,
    errors: [],
  };

  const runtime = await createMaaRecognitionRuntime({
    ...(templatesDir === undefined ? {} : { templatesDir }),
    ocrModelDir,
  });
  try {
    const recognize = async (name, request) => {
      try {
        report[name] = await runtime.recognizer.recognize(request, image);
      } catch (error) {
        report.errors.push({
          step: name,
          code: error instanceof Error && 'code' in error ? error.code : undefined,
          detail: error instanceof Error && 'detail' in error ? error.detail : undefined,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };

    await recognize('ocr', {
      kind: 'ocr',
      text: options.text ?? '.*',
      mode: options.text === undefined ? 'regex' : 'contains',
      region,
    });
    if (options.text !== undefined && report.ocr !== null) {
      const texts = (report.ocr.candidates ?? []).map((candidate) => candidate.text);
      report.ocr.textMatched = texts.some((text) => text.includes(options.text));
      report.ocr.expectedText = options.text;
    }

    if (options.template !== undefined) {
      await recognize('template', {
        kind: 'template',
        templateId: options.templateId,
        region,
        threshold: options.threshold,
      });
    }
    if (options.color !== undefined) {
      await recognize('color', {
        kind: 'color',
        color: options.color,
        region,
        ...(options.tolerance === undefined ? {} : { tolerance: options.tolerance }),
      });
    }

    console.log(
      JSON.stringify(
        {
          ...report,
          templates: runtime.templateIds,
          ocrReady: runtime.ocrReady,
          ...(runtime.ocrUnavailableMessage === undefined
            ? {}
            : { ocrUnavailableMessage: runtime.ocrUnavailableMessage }),
        },
        null,
        2,
      ),
    );
    process.exitCode = report.errors.length > 0 ? 1 : 0;
  } finally {
    runtime.dispose();
    if (tempTemplatesDir !== undefined)
      await rm(tempTemplatesDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
