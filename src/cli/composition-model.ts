import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { ConfigAuthority, type RunConfig } from '../app/config-authority.js';
import { createCredentialVault } from '../app/credential-vault.js';
import type { FrameRef } from '../contracts/common.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { estimateImageTokens } from '../contracts/tokens.js';
import { publicModelText } from '../model/chat-preview.js';
import { sessionCredentialFromEnv } from '../model/config.js';
import { checkDiscoveryBaseUrl, factsOfChoice } from '../model/discovery.js';
import { type ChatImage, PiModelPort } from '../model/port.js';
import { createModelRuntimeFromSnapshot } from '../model/runtime.js';
import type { ChatContext } from './chat-context.js';

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_SIDE = 8192;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function imageHeader(
  bytes: Buffer,
): { width: number; height: number; mimeType: string } | undefined {
  // Accept the PNG header and a bounded sequence of chunks through IEND. The
  // full image (not merely a magic prefix with arbitrary bytes appended) is sent.
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR')
      return undefined;
    let data = false;
    for (let at = 33; at + 12 <= bytes.length; ) {
      const size = bytes.readUInt32BE(at);
      const type = bytes.readUInt32BE(at + 4);
      at += size + 12;
      if (at > bytes.length) break;
      if (type === 0x49444154 && size > 0) data = true; // IDAT
      if (type === 0x49454e44 && size === 0 && data && at === bytes.length) {
        // IEND
        return {
          width: bytes.readUInt32BE(16),
          height: bytes.readUInt32BE(20),
          mimeType: 'image/png',
        };
      }
    }
    return undefined;
  }
  if (
    bytes.length < 16 ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return undefined;
  let width = 0;
  let height = 0;
  for (let at = 2; at + 4 <= bytes.length; ) {
    if (bytes[at++] !== 0xff) break;
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === undefined || at + 2 > bytes.length) break;
    const size = bytes.readUInt16BE(at);
    if (size < 2 || at + size > bytes.length - 2) break;
    if (marker === 0xda && size >= 6 && width > 0 && height > 0)
      return { width, height, mimeType: 'image/jpeg' };
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc &&
      size >= 8
    ) {
      height = bytes.readUInt16BE(at + 3);
      width = bytes.readUInt16BE(at + 5);
    }
    at += size;
  }
  return undefined;
}

async function loadImages(ctx: ChatContext, paths: readonly string[]): Promise<ChatImage[]> {
  if (paths.length > MAX_IMAGES)
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `一次最多附加 ${MAX_IMAGES} 张图片。`);
  const images: ChatImage[] = [];
  let remaining = MAX_IMAGE_BYTES;
  for (const name of paths) {
    ctx.signal.throwIfAborted();
    const label = `第 ${images.length + 1} 张图片`;
    try {
      const file = await open(
        path.resolve(ctx.workspaceRoot, name),
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        const stat = await file.stat();
        if (!stat.isFile())
          throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `${label}必须是普通文件。`);
        if (stat.size > remaining)
          throw new CapyAgentError(
            ERROR.CONTRACT_PARAM_INVALID,
            '附加图片总大小超过 10 MiB 上限。',
          );
        const bytes = Buffer.allocUnsafe(stat.size);
        for (let at = 0; at < bytes.length; ) {
          const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
          if (bytesRead === 0)
            throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `${label}在读取时发生了变化。`);
          at += bytesRead;
        }
        const after = await file.stat();
        if (
          after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs
        ) {
          throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `${label}在读取时发生了变化。`);
        }
        const header = imageHeader(bytes);
        if (header === undefined || header.width < 1 || header.height < 1) {
          throw new CapyAgentError(
            ERROR.CONTRACT_PARAM_INVALID,
            `${label}格式无效；只支持 PNG 或 JPEG。`,
          );
        }
        if (header.width > MAX_IMAGE_SIDE || header.height > MAX_IMAGE_SIDE) {
          throw new CapyAgentError(
            ERROR.CONTRACT_PARAM_INVALID,
            `${label}任一边不得超过 ${MAX_IMAGE_SIDE} 像素。`,
          );
        }
        remaining -= bytes.length;
        images.push({
          content: { type: 'image', data: bytes.toString('base64'), mimeType: header.mimeType },
          tokens: estimateImageTokens(header.width, header.height),
        });
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof CapyAgentError) throw error;
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `无法读取${label}；请检查路径和读取权限，并直接指定文件。`,
      );
    }
  }
  return images;
}

async function authorityFor(ctx: ChatContext): Promise<ConfigAuthority> {
  const { vault } = await createCredentialVault({ dataRoot: ctx.dataRoot, backend: 'auto' });
  const sessionCredential = sessionCredentialFromEnv(process.env);
  return new ConfigAuthority(ctx.dataRoot, {
    actor: 'cli',
    vault,
    ...(sessionCredential === undefined ? {} : { sessionCredential }),
  });
}

export async function chatConfig(ctx: ChatContext): Promise<RunConfig> {
  const authority = await authorityFor(ctx);
  const view = await authority.read();
  return authority.snapshot(view.rev);
}

const SETUP_MESSAGES: Readonly<Partial<Record<string, string>>> = {
  credential_missing: '没有可用的模型凭据；本次请求未发送。请先为当前端点配置凭据。',
  credential_rejected: '模型端点拒绝了凭据（HTTP 401），请检查当前端点的凭据。',
  access_denied: '模型端点拒绝访问（HTTP 403），请检查凭据权限。',
  models_not_supported: '此端点不提供模型列表；请使用 /model <准确的模型 ID> 固定选择。',
  no_models: '模型列表为空；请检查端点地址和可用模型。',
  no_compatible_model: '模型列表中没有符合当前要求的模型。',
  model_not_available: '模型列表中没有固定的模型；请用 /models 查看，再用 /model 选择。',
  network_error: '无法读取模型列表，请检查网络和端点地址。',
};

function setupFailed(error: unknown): never {
  if (!(error instanceof CapyAgentError)) throw error;
  const detail = error.detail;
  throw new CapyAgentError(
    error.code,
    (detail === undefined ? undefined : SETUP_MESSAGES[detail]) ?? publicModelText(error.message),
    { ...(detail === undefined ? {} : { detail }), retryable: error.retryable },
  );
}

async function configuredRuntime(config: RunConfig) {
  const address = checkDiscoveryBaseUrl(config.endpoint.baseUrl);
  if (!address.ok)
    throw new CapyAgentError(ERROR.MODEL_REQUEST_FAILED, address.message, { detail: address.code });
  return createModelRuntimeFromSnapshot(config);
}

export async function createChatModel(options: {
  ctx: ChatContext;
  config: RunConfig;
  images: readonly string[];
  stream: (delta: string) => void;
  frameBytes: (ref: FrameRef) => Promise<Uint8Array | undefined>;
}): Promise<PiModelPort> {
  const { ctx, config } = options;
  const images = await loadImages(ctx, options.images);
  const needsVision = images.length !== 0;
  const requiredCapabilities = needsVision ? { imageInput: true } : {};
  ctx.signal.throwIfAborted();
  try {
    const runtime = await configuredRuntime(config);
    const catalog = await runtime.list({
      signal: ctx.signal,
      requiredCapabilities: {},
      excludeCredentialEcho: true,
    });
    const candidates =
      needsVision && config.selection === 'auto'
        ? catalog.filter((model) => factsOfChoice(model).imageInput.value === true)
        : catalog;
    if (needsVision && catalog.length > 0 && candidates.length === 0) {
      throw new CapyAgentError(
        ERROR.MODEL_CAPABILITY_UNSUPPORTED,
        '模型列表没有声明支持图片的模型；图片未发送。',
        { detail: 'image_input_unconfirmed' },
      );
    }
    const choice = runtime.select(runtime.config.modelId, candidates, { requiredCapabilities });
    const facts = factsOfChoice(choice);
    if (needsVision && facts.imageInput.value !== true) {
      throw new CapyAgentError(
        ERROR.MODEL_CAPABILITY_UNSUPPORTED,
        '当前模型不支持图片或尚无明确的支持声明；图片未发送。',
        { detail: 'image_input_unconfirmed' },
      );
    }
    const rates = facts.pricing.value;
    return new PiModelPort({
      runtime,
      choice,
      frameBytes: options.frameBytes,
      nextCallId: randomUUID,
      chat: { stream: options.stream, images },
      ...(rates === null
        ? {}
        : {
            pricing: {
              inputPerMTok: rates.inputPerMTok,
              outputPerMTok: rates.outputPerMTok,
              ...(rates.cacheReadPerMTok === null
                ? {}
                : { cacheReadPerMTok: rates.cacheReadPerMTok }),
              ...(rates.cacheWritePerMTok === null
                ? {}
                : { cacheWritePerMTok: rates.cacheWritePerMTok }),
            },
          }),
    });
  } catch (error) {
    setupFailed(error);
  }
}

export async function modelCommand(ctx: ChatContext, line: string): Promise<boolean> {
  const [command, arg, extra] = line.trim().split(/\s+/u);
  if (command !== '/model' && command !== '/models') return false;
  if (extra !== undefined || (command === '/models' && arg !== undefined)) {
    ctx.print(command === '/models' ? '用法：/models' : '用法：/model [auto | 模型 ID]');
    return true;
  }
  if (command === '/model') {
    const authority = await authorityFor(ctx);
    const view = await authority.read();
    if (arg === undefined) {
      ctx.print(
        view.selection === 'auto'
          ? '当前模型：自动选择'
          : `当前模型：${publicModelText(view.modelId)}（固定）`,
      );
    } else {
      const selection = arg === 'auto' ? 'auto' : 'pinned';
      ctx.signal.throwIfAborted();
      await authority.save(view.rev, { selection, modelId: arg });
      ctx.print(
        selection === 'auto'
          ? '下一轮将自动选择模型。'
          : `下一轮使用固定模型：${publicModelText(arg)}`,
      );
    }
    return true;
  }

  try {
    ctx.signal.throwIfAborted();
    const runtime = await configuredRuntime(await chatConfig(ctx));
    const catalog = await runtime.list({
      signal: ctx.signal,
      requiredCapabilities: {},
      excludeCredentialEcho: true,
    });
    if (runtime.lastDiscovery?.errorCode === 'models_not_supported') {
      ctx.print('此端点不提供模型列表；当前固定模型尚未通过目录核验。');
    } else if (catalog.length === 0) {
      ctx.print('端点返回了空模型列表。');
    } else {
      ctx.print('端点目录（未试跑模型）：');
      for (const model of catalog) {
        const image = factsOfChoice(model).imageInput.value;
        const vision =
          image === true ? '声明支持图片' : image === false ? '声明不支持图片' : '图片能力未知';
        ctx.print(`- ${publicModelText(model.id).replace(/\s+/gu, ' ')} · ${vision}`);
      }
    }
  } catch (error) {
    setupFailed(error);
  }
  return true;
}
