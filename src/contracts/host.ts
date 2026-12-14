import { z } from 'zod';
import { sideEffectLevelSchema } from './common.js';
import { assertionSchema } from './workflow.js';

/**
 * 通用执行层契约（TRD §5.13、PRD §5.2）。
 *
 * 「手和脚」：启动程序、跑命令、读写文件、系统级输入。游戏动作层（`model.ts` 的
 * `AgentAction`）只作用于一个已绑定窗口，能力上限由人决定；这一层让 agent 能自己
 * 打开游戏、查进程、读配置。
 *
 * 安全模型（不可协商）：
 *   1. 路径围栏 —— 所有文件动作只能落在运行声明的 `allowedRoots` 内。
 *   2. 逐次授权 —— `shell` 与写文件恒为 `dangerous`。
 *   3. 命令约束 —— 超时上限、输出上限、拒绝模式清单。
 */

/* ------------------------------------------------------------------- shell */

/** Shell 超时上限（毫秒）。超过即截到这个值，不报错。 */
export const SHELL_TIMEOUT_CEILING_MS = 120_000;
/** 单次调用的输出上限（字节，stdout 与 stderr 各自）。 */
export const SHELL_OUTPUT_LIMIT_BYTES = 16 * 1024;
/** 读文件默认与上限（字节）。 */
export const READ_FILE_DEFAULT_BYTES = 256 * 1024;
export const READ_FILE_MAX_BYTES = 1024 * 1024;
/** 列目录条数上限。 */
export const LIST_DIR_MAX_ENTRIES = 1000;
/** 剪贴板写入上限（字符）。 */
export const CLIPBOARD_WRITE_LIMIT = 64 * 1024;
/** 单个补丁文件上限（字节）；超过则拒绝，不把大文件读进内存。 */
export const PATCH_MAX_BYTES = 1024 * 1024;
/** 搜索单条结果的最大字符数。 */
export const SEARCH_MATCH_MAX_CHARS = 300;
/** 搜索正则的最大长度；超长模式直接拒绝，避免模型塞入病态表达式。 */
export const SEARCH_PATTERN_MAX_CHARS = 512;
/** 搜索默认与最大结果条数。 */
export const SEARCH_DEFAULT_MAX_RESULTS = 100;
export const SEARCH_MAX_RESULTS = 1000;
/** 搜索时单个文件的最大读取字节；更大的文件跳过并计入 `skipped`。 */
export const SEARCH_MAX_FILE_BYTES = 512 * 1024;
/** 搜索最多扫描的文件数，防止对巨大目录树无限遍历。 */
export const SEARCH_MAX_FILES_SCANNED = 5000;

/**
 * 拒绝模式（TRD §5.13）。
 *
 * 匹配命令原文小写化后的字符串。这是**兜底**不是**沙箱**：它挡住明显的破坏性
 * 命令，不能替代操作系统权限。真正的隔离靠给灵弈一个低权限账户。
 */
export const DESTRUCTIVE_PATTERNS: readonly { readonly pattern: string; readonly why: string }[] = [
  { pattern: 'rm -rf /', why: 'deletes the filesystem root' },
  { pattern: 'rmdir /s /q c:\\', why: 'deletes the system drive' },
  { pattern: 'remove-item -recurse c:\\', why: 'deletes the system drive' },
  { pattern: 'format c:', why: 'formats the system drive' },
  { pattern: 'takeown', why: 'changes ownership of protected files' },
  { pattern: 'chmod 777 /', why: 'opens the filesystem root to everyone' },
  { pattern: 'shutdown', why: 'powers the machine off' },
  { pattern: 'restart-computer', why: 'reboots the machine' },
  { pattern: 'stop-computer', why: 'powers the machine off' },
  { pattern: 'sc config', why: 'reconfigures a Windows service' },
  { pattern: 'reg add ', why: 'writes the registry' },
  { pattern: 'schtasks /create', why: 'installs a scheduled task' },
  { pattern: 'set-mppreference', why: 'changes antivirus policy' },
  { pattern: 'netsh advfirewall set', why: 'changes firewall policy' },
];

/* ------------------------------------------------------------ action schemas */

/** Every host-level action kind (TRD §5.13); shared by actions and Trace audit. */
export const HOST_ACTION_KINDS = [
  'launchApp',
  'shell',
  'readFile',
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'searchFiles',
  'listDir',
  'osClick',
  'osKey',
  'clipboardRead',
  'clipboardWrite',
] as const;

export const hostActionKindSchema = z.enum(HOST_ACTION_KINDS);

const hostActionTail = {
  /** 执行后要验证的断言；通用执行层的验证多为退出码/文件内容，这里可省。 */
  expectedPost: z.array(assertionSchema).optional(),
  sideEffect: sideEffectLevelSchema,
  reason: z.string().min(1),
};

/** 启动一个程序。参数数组直接交给 spawn，不经 shell。 */
export const launchAppActionSchema = z.strictObject({
  kind: z.literal('launchApp'),
  ...hostActionTail,
  executable: z.string().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().min(1).optional(),
});

/** 执行一条 shell 命令。恒为 `dangerous`。 */
export const shellActionSchema = z.strictObject({
  kind: z.literal('shell'),
  ...hostActionTail,
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const readFileActionSchema = z.strictObject({
  kind: z.literal('readFile'),
  ...hostActionTail,
  path: z.string().min(1),
  maxBytes: z.number().int().positive().optional(),
  /** 跳过前 N 行（0 基）；与 `limit` 一起用于大文件分段读取。 */
  offset: z.number().int().nonnegative().optional(),
  /** 最多返回多少行；未给 `offset` 时从第 1 行开始。 */
  limit: z.number().int().positive().optional(),
});

export const writeFileActionSchema = z.strictObject({
  kind: z.literal('writeFile'),
  ...hostActionTail,
  path: z.string().min(1),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).optional(),
});

/**
 * 精确文本替换。`oldText` 必须在目标文件中出现：默认只允许出现一次，
 * 多处匹配必须显式 `replaceAll: true`；未找到即报错，绝不模糊匹配。
 */
export const applyPatchActionSchema = z.strictObject({
  kind: z.literal('applyPatch'),
  ...hostActionTail,
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export const deletePathActionSchema = z.strictObject({
  kind: z.literal('deletePath'),
  ...hostActionTail,
  path: z.string().min(1),
});

export const movePathActionSchema = z.strictObject({
  kind: z.literal('movePath'),
  ...hostActionTail,
  from: z.string().min(1),
  to: z.string().min(1),
});

export const makeDirActionSchema = z.strictObject({
  kind: z.literal('makeDir'),
  ...hostActionTail,
  path: z.string().min(1),
});

/**
 * 搜索：`glob` 匹配相对路径（`**`、`*`、`?`），`pattern` 是逐行匹配的 JS 正则。
 * 两者都可省略；只给 `glob` 就是按文件名找，只给 `pattern` 就是全文搜。
 */
export const searchFilesActionSchema = z.strictObject({
  kind: z.literal('searchFiles'),
  ...hostActionTail,
  path: z.string().min(1),
  glob: z.string().min(1).optional(),
  pattern: z.string().min(1).max(SEARCH_PATTERN_MAX_CHARS).optional(),
  maxResults: z.number().int().positive().optional(),
});

export const listDirActionSchema = z.strictObject({
  kind: z.literal('listDir'),
  ...hostActionTail,
  path: z.string().min(1),
  maxEntries: z.number().int().positive().optional(),
});

export const osClickActionSchema = z.strictObject({
  kind: z.literal('osClick'),
  ...hostActionTail,
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  button: z.enum(['left', 'right', 'middle']).optional(),
});

export const osKeyActionSchema = z.strictObject({
  kind: z.literal('osKey'),
  ...hostActionTail,
  keys: z.array(z.string().min(1)).min(1),
});

export const clipboardReadActionSchema = z.strictObject({
  kind: z.literal('clipboardRead'),
  ...hostActionTail,
});

export const clipboardWriteActionSchema = z.strictObject({
  kind: z.literal('clipboardWrite'),
  ...hostActionTail,
  text: z.string().max(CLIPBOARD_WRITE_LIMIT),
});

export const hostActionSchema = z.discriminatedUnion('kind', [
  launchAppActionSchema,
  shellActionSchema,
  readFileActionSchema,
  writeFileActionSchema,
  applyPatchActionSchema,
  deletePathActionSchema,
  movePathActionSchema,
  makeDirActionSchema,
  searchFilesActionSchema,
  listDirActionSchema,
  osClickActionSchema,
  osKeyActionSchema,
  clipboardReadActionSchema,
  clipboardWriteActionSchema,
]);

export type HostAction = z.infer<typeof hostActionSchema>;
export type HostActionKind = HostAction['kind'];
export type LaunchAppAction = z.infer<typeof launchAppActionSchema>;
export type ShellAction = z.infer<typeof shellActionSchema>;
export type ReadFileAction = z.infer<typeof readFileActionSchema>;
export type WriteFileAction = z.infer<typeof writeFileActionSchema>;
export type ApplyPatchAction = z.infer<typeof applyPatchActionSchema>;
export type DeletePathAction = z.infer<typeof deletePathActionSchema>;
export type MovePathAction = z.infer<typeof movePathActionSchema>;
export type MakeDirAction = z.infer<typeof makeDirActionSchema>;
export type SearchFilesAction = z.infer<typeof searchFilesActionSchema>;
export type ListDirAction = z.infer<typeof listDirActionSchema>;
export type OsClickAction = z.infer<typeof osClickActionSchema>;
export type OsKeyAction = z.infer<typeof osKeyActionSchema>;

/* ----------------------------------------------------------------- results */

export type ShellResult = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** 任一输出被截断。 */
  readonly truncated: boolean;
  readonly durationMs: number;
  /** 超时被杀。 */
  readonly timedOut: boolean;
};

export type FileStatResult = {
  /** 经围栏解析后的真实路径。 */
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
};

export type FileReadResult = {
  /** 请求范围的内容（`offset`/`limit` 有值时是行切片，否则是字节前缀）。 */
  readonly content: string;
  /** 返回内容的字节数。 */
  readonly bytes: number;
  /** 返回内容不是文件的全部。 */
  readonly truncated: boolean;
  /** 围栏解析后的真实路径，供读取缓存命中判断。 */
  readonly realPath: string;
  /** 文件总字节数。 */
  readonly size: number;
  /** 读取时看到的修改时间。 */
  readonly mtimeMs: number;
  /** 文件总行数（按 `\n` 计数；无结尾换行也计最后一行）。 */
  readonly totalLines: number;
  /** 返回内容的第一行（1 基）；空结果等于 `offset + 1`。 */
  readonly startLine: number;
  /** 返回内容的最后一行（1 基）；空结果为 `startLine - 1`。 */
  readonly endLine: number;
};

export type PatchResult = {
  readonly path: string;
  readonly replacements: number;
  /** 替换后文件的字节数。 */
  readonly bytes: number;
  readonly mtimeMs: number;
};

export type DeleteResult = {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'link';
};

export type MoveResult = {
  readonly from: string;
  readonly to: string;
};

export type MakeDirResult = {
  readonly path: string;
  /** false 表示目录原本就存在。 */
  readonly created: boolean;
};

export type SearchMatch = {
  /** 相对搜索根的路径，统一用 `/`。 */
  readonly path: string;
  /** 1 基行号。 */
  readonly line: number;
  /** 命中行，去掉首尾空白并压到上限。 */
  readonly text: string;
};

export type SearchFilesResult = {
  readonly matches: SearchMatch[];
  readonly truncated: boolean;
  readonly filesScanned: number;
  readonly filesSkipped: number;
};

export type DirEntry = {
  readonly name: string;
  readonly kind: 'file' | 'directory' | 'other';
  readonly bytes: number;
  readonly modifiedAt: string;
};

export type ListDirResult = {
  readonly entries: DirEntry[];
  readonly truncated: boolean;
};

export type LaunchResult = {
  /** 进程 id；启动即返回，不等待退出。 */
  readonly pid: number | undefined;
  readonly executable: string;
};

/**
 * 通用执行端口（TRD §5.13）。
 *
 * 组合根注入：真实实现走 Node 的 `child_process` 与 `fs`；测试注入替身。
 * 每个方法只是「做一件事」，不做授权判断——授权在护栏里，执行前已经通过。
 * 但**路径围栏与命令约束在执行器内部**：即使护栏漏了，执行器也不越界。
 */
export interface HostPort {
  launch(args: {
    executable: string;
    args?: readonly string[];
    cwd?: string;
  }): Promise<LaunchResult>;
  runShell(args: { command: string; cwd?: string; timeoutMs?: number }): Promise<ShellResult>;
  /** 只读 stat，用于读取缓存的版本判断（路径围栏与 `readFile` 相同）。 */
  statPath(args: { path: string }): Promise<FileStatResult>;
  readFile(args: {
    path: string;
    maxBytes?: number;
    offset?: number;
    limit?: number;
  }): Promise<FileReadResult>;
  writeFile(args: { path: string; content: string; encoding?: 'utf8' | 'base64' }): Promise<void>;
  applyPatch(args: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  }): Promise<PatchResult>;
  deletePath(args: { path: string }): Promise<DeleteResult>;
  movePath(args: { from: string; to: string }): Promise<MoveResult>;
  makeDir(args: { path: string }): Promise<MakeDirResult>;
  searchFiles(args: {
    path: string;
    glob?: string;
    pattern?: string;
    maxResults?: number;
  }): Promise<SearchFilesResult>;
  listDir(args: { path: string; maxEntries?: number }): Promise<ListDirResult>;
  osClick(args: { x: number; y: number; button?: 'left' | 'right' | 'middle' }): Promise<void>;
  osKey(args: { keys: readonly string[] }): Promise<void>;
  clipboardRead(): Promise<string>;
  clipboardWrite(args: { text: string }): Promise<void>;
}

/** 执行器的配置：围栏、超时、输出上限都在这里。 */
export type HostPolicy = {
  /** 文件动作允许的根目录（绝对路径）。 */
  readonly allowedRoots: readonly string[];
  /** 相对路径的起点；缺省是进程工作目录（TRD §3.9A：work 用工作区 cwd）。 */
  readonly cwd?: string;
  /** 允许启动的可执行文件（绝对路径或文件名）。空数组表示一律拒绝。 */
  readonly allowedExecutables: readonly string[];
  /** shell 超时上限，默认 `SHELL_TIMEOUT_CEILING_MS`。 */
  readonly shellTimeoutCeilingMs?: number;
  /** 输出上限，默认 `SHELL_OUTPUT_LIMIT_BYTES`。 */
  readonly outputLimitBytes?: number;
};
