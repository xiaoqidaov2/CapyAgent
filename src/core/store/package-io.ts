import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type {
  ImportCheck,
  ImportResult,
  SkillChecks,
  SkillFileEntry,
} from '../../contracts/skill.js';
import {
  importResultSchema,
  skillChecksSchema,
  skillManifestSchema,
} from '../../contracts/skill.js';
import { workflowSchema } from '../../contracts/workflow.js';
import { type AssetFileInput, canonicalJson, normalizeRelPath } from './asset-store.js';

/**
 * 单文件包导入导出（PRD §4.4、§10.2，TRD §5.8、LY-14）。
 *
 * 包格式（Issue #26，首版尽量交付）：
 *
 *   <asset files...>     负载，路径与资产库一致
 *   CHECKS.json          文件清单、逐文件 sha256、包校验和
 *
 * 导入严格按「结构 → 校验和 → 权限 → 兼容性 → 依赖」顺序执行；任一步失败即拒绝，
 * 且本模块从不写磁盘——调用方只有在 `result.ok === true` 后才允许保存。
 *
 * ZIP 由 Node 内置能力读写：写出用 store（不压缩），读取额外支持 deflate（`zlib`），
 * 不引入第三方依赖。
 */

export type PackageFileData = {
  readonly path: string;
  readonly data: Uint8Array;
};

export type ExportedPackage = {
  readonly bytes: Uint8Array;
  readonly checks: SkillChecks;
  readonly fileName: string;
};

export type ImportedPackage = {
  readonly result: ImportResult;
  readonly files: readonly PackageFileData[];
  /** 包清单声明的资产类型；结构失败时缺省。 */
  readonly kind?: 'workflow' | 'skill' | 'profile';
};

export type ImportOptions = {
  /** 展示来源；只用于结果，不参与校验。 */
  readonly source?: string;
};

/* --------------------------------------------------------------------- zip */

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;
const DOS_DATE_1980 = 0x0021;

let crcTable: Uint32Array | undefined;

function crc32(data: Uint8Array): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (crcTable[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function packageInvalid(message: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(ERROR.SKILL_PACKAGE_INVALID, message, { cause });
}

function writeZip(entries: readonly PackageFileData[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const data = Buffer.from(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + name.length + data.length);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE_1980, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    data.copy(local, 30 + name.length);
    localParts.push(local);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE_1980, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, end]));
}

function readZip(bytes: Uint8Array): PackageFileData[] {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 22) throw packageInvalid('zip is too short');
  let eocd = -1;
  const start = Math.max(0, buffer.length - 22 - 0xffff);
  for (let index = buffer.length - 22; index >= start; index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD_SIGNATURE) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw packageInvalid('zip end-of-central-directory not found');

  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || centralSize === 0xffffffff) {
    throw packageInvalid('zip64 packages are not supported');
  }
  if (centralOffset + centralSize > buffer.length) {
    throw packageInvalid('zip central directory is out of bounds');
  }

  const entries: PackageFileData[] = [];
  const seen = new Set<string>();
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw packageInvalid('zip central directory entry is malformed');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    if ((flags & 1) !== 0) throw packageInvalid(`zip entry is encrypted: ${name}`);
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw packageInvalid(`zip local header is malformed: ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) {
      throw packageInvalid(`zip entry data is out of bounds: ${name}`);
    }
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(compressed);
    } else if (method === 8) {
      try {
        data = new Uint8Array(inflateRawSync(compressed));
      } catch (cause) {
        throw packageInvalid(`zip entry cannot be inflated: ${name}`, cause);
      }
    } else {
      throw packageInvalid(`zip entry uses unsupported compression method ${method}: ${name}`);
    }

    if (data.byteLength !== uncompressedSize) {
      throw packageInvalid(`zip entry size mismatch: ${name}`);
    }
    if (crc32(data) !== crc) {
      throw new CapyAgentError(ERROR.STORE_CHECKSUM_MISMATCH, `zip entry CRC mismatch: ${name}`);
    }

    let path: string;
    try {
      path = normalizeRelPath(name);
    } catch (cause) {
      throw packageInvalid(`zip entry path is unsafe: ${name}`, cause);
    }
    if (path !== name) throw packageInvalid(`zip entry path is not canonical: ${name}`);
    if (seen.has(path.toLowerCase())) throw packageInvalid(`duplicate zip entry: ${path}`);
    seen.add(path.toLowerCase());

    entries.push({ path, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

/* ------------------------------------------------------------------- export */

/**
 * 把一个资产版本导出成 zip + `CHECKS.json`。同一组文件永远得到同一份字节：
 * 顺序、时间戳与压缩方式都是固定的。
 */
export function exportPackage(
  id: string,
  version: string,
  files: readonly AssetFileInput[],
): ExportedPackage {
  if (files.length === 0) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'cannot export an empty package');
  }
  const seen = new Set<string>();
  const entries: PackageFileData[] = [];
  for (const file of files) {
    const path = normalizeRelPath(file.path);
    if (path === 'CHECKS.json') {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'CHECKS.json is reserved for the package manifest',
      );
    }
    if (seen.has(path.toLowerCase())) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `duplicate package file: ${path}`);
    }
    seen.add(path.toLowerCase());
    const data = typeof file.data === 'string' ? new TextEncoder().encode(file.data) : file.data;
    entries.push({ path, data });
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));

  const fileEntries: SkillFileEntry[] = entries.map((entry) => ({
    path: entry.path,
    sha256: sha256(entry.data),
    bytes: entry.data.byteLength,
  }));
  const checks = skillChecksSchema.parse({
    files: fileEntries,
    packageSha256: sha256(canonicalJson(fileEntries)),
  });
  const checksJson = `${JSON.stringify(checks, null, 2)}\n`;
  const zipEntries: PackageFileData[] = [
    ...entries,
    { path: 'CHECKS.json', data: new TextEncoder().encode(checksJson) },
  ];

  return {
    bytes: writeZip(zipEntries),
    checks,
    fileName: `${id}-${version}.zip`,
  };
}

/* ------------------------------------------------------------------- import */

/**
 * 校验一个包并返回其中的文件。不写磁盘；任一步失败给 `ok: false` 与失败阶段。
 *
 * 失败阶段与错误码严格对应 TRD §5.8：结构 → `SKILL_PACKAGE_INVALID`，
 * 校验和 → `STORE_CHECKSUM_MISMATCH`，兼容性 → `CONTRACT_SCHEMA_VERSION_UNSUPPORTED`。
 */
export function importPackage(bytes: Uint8Array, options: ImportOptions = {}): ImportedPackage {
  const checks: ImportCheck[] = [];
  const source = options.source ?? 'package';

  const fail = (stage: ImportCheck['stage'], error: unknown): ImportedPackage => {
    const code = error instanceof CapyAgentError ? error.code : ERROR.SKILL_PACKAGE_INVALID;
    const detail = error instanceof CapyAgentError ? error.detail : undefined;
    const message = error instanceof Error ? error.message : String(error);
    checks.push({ stage, passed: false, code, ...(detail === undefined ? {} : { detail }) });
    return {
      result: importResultSchema.parse({
        ok: false,
        status: 'rejected',
        checks,
        warnings: [message],
        badges: [],
      }),
      files: [],
    };
  };

  // 1. 结构
  let entries: PackageFileData[];
  let checksJson: SkillChecks;
  try {
    entries = readZip(bytes);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    const checksEntry = byPath.get('CHECKS.json');
    if (checksEntry === undefined) throw packageInvalid('package has no CHECKS.json');
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(checksEntry.data));
    } catch (cause) {
      throw packageInvalid('CHECKS.json is not valid JSON', cause);
    }
    const parsedChecks = skillChecksSchema.safeParse(parsed);
    if (!parsedChecks.success) {
      throw packageInvalid(
        `CHECKS.json is malformed: ${parsedChecks.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    checksJson = parsedChecks.data;
    const allowed = new Set(['CHECKS.json', ...checksJson.files.map((file) => file.path)]);
    for (const file of checksJson.files) {
      if (!byPath.has(file.path)) throw packageInvalid(`listed file is missing: ${file.path}`);
    }
    for (const entry of entries) {
      if (!allowed.has(entry.path)) throw packageInvalid(`unlisted file in package: ${entry.path}`);
    }
    checks.push({ stage: 'structure', passed: true });
  } catch (error) {
    return fail('structure', error);
  }

  // 2. 校验和
  try {
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    for (const file of checksJson.files) {
      const entry = byPath.get(file.path);
      if (entry === undefined) throw packageInvalid(`listed file is missing: ${file.path}`);
      const actual = sha256(entry.data);
      if (actual !== file.sha256 || entry.data.byteLength !== file.bytes) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `checksum mismatch for ${file.path}: declared ${file.sha256}/${file.bytes}, actual ${actual}/${entry.data.byteLength}`,
        );
      }
    }
    const packageSha = sha256(canonicalJson(checksJson.files));
    if (packageSha !== checksJson.packageSha256) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `package checksum mismatch: declared ${checksJson.packageSha256}, actual ${packageSha}`,
      );
    }
    checks.push({ stage: 'checksum', passed: true });
  } catch (error) {
    return fail('checksum', error);
  }

  const files = entries.filter((entry) => entry.path !== 'CHECKS.json');
  const textFile = (name: string): string | undefined => {
    const entry = files.find((file) => file.path === name);
    return entry === undefined ? undefined : new TextDecoder().decode(entry.data);
  };
  const jsonFile = (name: string): unknown => {
    const text = textFile(name);
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw packageInvalid(`${name} is not valid JSON`, cause);
    }
  };

  // 3. 权限
  let manifestJson: unknown;
  try {
    manifestJson = jsonFile('manifest.json');
    if (manifestJson !== undefined) {
      if (
        typeof manifestJson === 'object' &&
        manifestJson !== null &&
        'permissions' in manifestJson &&
        manifestJson.permissions !== 'readOnlyText'
      ) {
        throw packageInvalid(
          `package permission must be readOnlyText, got ${JSON.stringify(manifestJson.permissions)}`,
        );
      }
    }
    checks.push({ stage: 'permission', passed: true });
  } catch (error) {
    return fail('permission', error);
  }

  // 4. 兼容性：schemaVersion 高于当前支持直接拒绝；Skill 清单必须合法。
  let skillId: string | undefined;
  let version: string | undefined;
  let kind: ImportedPackage['kind'];
  try {
    const workflowJson = jsonFile('workflow.json');
    const candidates: { name: string; value: unknown }[] = [];
    if (manifestJson !== undefined) candidates.push({ name: 'manifest.json', value: manifestJson });
    if (workflowJson !== undefined) candidates.push({ name: 'workflow.json', value: workflowJson });
    for (const candidate of candidates) {
      if (typeof candidate.value !== 'object' || candidate.value === null) {
        throw packageInvalid(`${candidate.name} must be a JSON object`);
      }
      const schemaVersion = (candidate.value as Record<string, unknown>).schemaVersion;
      if (schemaVersion === undefined) {
        throw packageInvalid(`${candidate.name} has no schemaVersion`);
      }
      if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion)) {
        throw packageInvalid(`${candidate.name} schemaVersion must be an integer`);
      }
      if (schemaVersion > 1) {
        throw new CapyAgentError(
          ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
          `${candidate.name} schemaVersion ${schemaVersion} is newer than the supported 1`,
        );
      }
    }

    if (manifestJson !== undefined) {
      const parsed = skillManifestSchema.safeParse(manifestJson);
      if (!parsed.success) {
        throw packageInvalid(
          `manifest.json is not a valid Skill manifest: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        );
      }
      skillId = parsed.data.id;
      version = parsed.data.version;
      kind = 'skill';
    } else if (workflowJson !== undefined) {
      const parsed = workflowSchema.safeParse(workflowJson);
      if (!parsed.success) {
        throw packageInvalid(
          `workflow.json is not a valid Workflow: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        );
      }
      skillId = parsed.data.id;
      version = parsed.data.version;
      kind = 'workflow';
    }
    checks.push({ stage: 'compatibility', passed: true });
  } catch (error) {
    return fail('compatibility', error);
  }

  // 5. 依赖：首版契约没有依赖字段；清单里出现非空依赖只能拒绝，不能假装满足。
  try {
    if (
      manifestJson !== undefined &&
      typeof manifestJson === 'object' &&
      manifestJson !== null &&
      'dependencies' in manifestJson
    ) {
      const dependencies = manifestJson.dependencies;
      if (Array.isArray(dependencies) && dependencies.length > 0) {
        throw packageInvalid('package declares dependencies that this build cannot verify');
      }
    }
    checks.push({ stage: 'dependency', passed: true });
  } catch (error) {
    return fail('dependency', error);
  }

  const recordId = `imp_${sha256(checksJson.packageSha256).slice(0, 24)}`;
  const result = importResultSchema.parse({
    ok: true,
    status: 'pending_review',
    ...(skillId === undefined ? {} : { skillId }),
    ...(version === undefined ? {} : { version }),
    checks,
    recordId,
    source,
    warnings: [],
    badges: [],
  });
  return { result, files, ...(kind === undefined ? {} : { kind }) };
}
