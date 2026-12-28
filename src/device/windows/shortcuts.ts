import { Buffer } from 'node:buffer';
import { type ChildProcess, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Read-only Windows shortcut discovery (0.2.0, T10).
 *
 * A `.lnk` is parsed through the Windows Shell (`Shell.Application`) to obtain
 * its real target, arguments, working directory and publisher. The shortcut
 * payload is never executed and its text (including arguments) is never treated
 * as an instruction; callers only use the resolved facts for matching and for
 * an explicitly authorized launch effect. Paths and titles stay inside the
 * main process; the model receives only an opaque target id and minimal facts.
 */

export type ShortcutSource = 'desktop' | 'start_menu';

export type ShortcutSearchRoot = {
  readonly path: string;
  readonly source: ShortcutSource;
};

export type ResolvedShortcut = {
  readonly name: string;
  readonly source: ShortcutSource;
  readonly targetPath: string;
  readonly arguments: string;
  readonly workingDirectory: string;
  readonly publisher: string | null;
  readonly description: string;
};

export type ShortcutPowerShellOutput = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError?: string;
};

export type ShortcutPowerShellRunner = (
  script: string,
  timeoutMs: number,
) => Promise<ShortcutPowerShellOutput>;

export type DiscoverShortcutsOptions = {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly roots?: readonly ShortcutSearchRoot[];
  readonly maxFiles?: number;
  readonly timeoutMs?: number;
  readonly powershellPath?: string;
  readonly runPowerShell?: ShortcutPowerShellRunner;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_FILES = 400;
const OUTPUT_LIMIT_BYTES = 256 * 1024;

/** Default shortcut search roots for the current interactive user. */
export function shortcutRootsFromEnv(env: NodeJS.ProcessEnv = process.env): ShortcutSearchRoot[] {
  const userProfile = env.USERPROFILE ?? env.HOME ?? homedir();
  const appData = env.APPDATA ?? join(userProfile, 'AppData', 'Roaming');
  const programData = env.PROGRAMDATA ?? 'C:\\ProgramData';
  const publicDir = env.PUBLIC ?? join(userProfile, 'Public');
  const roots: ShortcutSearchRoot[] = [
    { path: join(userProfile, 'Desktop'), source: 'desktop' },
    { path: join(publicDir, 'Desktop'), source: 'desktop' },
    { path: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), source: 'start_menu' },
    {
      path: join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      source: 'start_menu',
    },
  ];
  const oneDrive = env.OneDrive ?? env.OneDriveConsumer ?? env.OneDriveCommercial;
  if (oneDrive !== undefined && oneDrive.trim() !== '') {
    roots.splice(1, 0, { path: join(oneDrive, 'Desktop'), source: 'desktop' });
  }
  return roots;
}

function quotePowerShellSingle(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Build the batch Shell COM script; exported so tests can inspect it without running it. */
export function buildShortcutScript(
  roots: readonly ShortcutSearchRoot[],
  maxFiles: number,
): string {
  const payload = Buffer.from(JSON.stringify(roots), 'utf8').toString('base64');
  const limit = Math.max(1, Math.trunc(maxFiles));
  return String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
$OutputEncoding = $utf8
$roots = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${quotePowerShellSingle(payload)})) | ConvertFrom-Json)
$shell = New-Object -ComObject Shell.Application
$items = New-Object System.Collections.ArrayList
foreach ($r in @($roots)) {
  $rootPath = [string]$r.path
  if ([string]::IsNullOrWhiteSpace($rootPath)) { continue }
  if (-not (Test-Path -LiteralPath $rootPath)) { continue }
  $found = @(Get-ChildItem -LiteralPath $rootPath -Filter *.lnk -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First ${limit})
  foreach ($file in $found) {
    try {
      $folder = $shell.NameSpace($file.DirectoryName)
      if ($null -eq $folder) { continue }
      $item = $folder.ParseName($file.Name)
      if ($null -eq $item) { continue }
      $link = $item.GetLink
      if ($null -eq $link) { continue }
      $publisher = $null
      try {
        $company = $item.ExtendedProperty('System.CompanyName')
        if ($null -ne $company -and -not [string]::IsNullOrWhiteSpace([string]$company)) {
          $publisher = [string]$company
        }
      } catch { $publisher = $null }
      [void]$items.Add([pscustomobject]@{
        name = [string]$item.Name
        source = [string]$r.source
        targetPath = [string]$link.Path
        arguments = [string]$link.Arguments
        workingDirectory = [string]$link.WorkingDirectory
        publisher = $publisher
        description = [string]$item.Description
      })
    } catch { }
  }
}
if ($items.Count -eq 0) {
  [Console]::Out.WriteLine('[]')
} else {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @($items) -Depth 4 -Compress))
}
`;
}

/** Parse the JSON line(s) emitted by `buildShortcutScript`; malformed records are skipped. */
export function parseShortcutOutput(stdout: string): ResolvedShortcut[] {
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line === '' || (!line.startsWith('[') && !line.startsWith('{'))) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const list = Array.isArray(raw) ? raw : [raw];
    const shortcuts: ResolvedShortcut[] = [];
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.targetPath !== 'string' || record.targetPath.trim() === '') continue;
      const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name : '';
      if (name === '') continue;
      const source = record.source === 'desktop' ? 'desktop' : 'start_menu';
      shortcuts.push({
        name,
        source,
        targetPath: record.targetPath,
        arguments: typeof record.arguments === 'string' ? record.arguments : '',
        workingDirectory:
          typeof record.workingDirectory === 'string' ? record.workingDirectory : '',
        publisher:
          typeof record.publisher === 'string' && record.publisher.trim() !== ''
            ? record.publisher.trim()
            : null,
        description: typeof record.description === 'string' ? record.description : '',
      });
    }
    return shortcuts;
  }
  return [];
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function defaultRunPowerShell(
  script: string,
  timeoutMs: number,
  powershellPath: string,
): Promise<ShortcutPowerShellOutput> {
  const { promise, resolve } = Promise.withResolvers<ShortcutPowerShellOutput>();
  let settled = false;
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let child: ChildProcess;
  const finish = (output: ShortcutPowerShellOutput): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(output);
  };
  try {
    child = spawn(
      powershellPath,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodePowerShellCommand(script),
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (error) {
    resolve({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      spawnError: error instanceof Error ? error.message : String(error),
    });
    return promise;
  }
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  }, timeoutMs);
  timer.unref?.();
  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdout.length < OUTPUT_LIMIT_BYTES) stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8');
  });
  child.on('error', (error) => {
    finish({
      exitCode: null,
      stdout,
      stderr,
      timedOut,
      spawnError: error.message,
    });
  });
  child.on('close', (code) => {
    finish({ exitCode: code, stdout, stderr, timedOut });
  });
  return promise;
}

/**
 * Discover `.lnk` files under desktop and start-menu roots and resolve their
 * real targets through the Windows Shell COM API.
 *
 * On non-Windows platforms this returns `[]` unless explicit roots and a
 * runner are injected for tests. Shortcut arguments are returned verbatim as
 * data for matching/authorization preview only; they are never executed here.
 */
export async function discoverShortcuts(
  options: DiscoverShortcutsOptions = {},
): Promise<ResolvedShortcut[]> {
  const platform = options.platform ?? process.platform;
  const roots = options.roots ?? shortcutRootsFromEnv(options.env);
  if (roots.length === 0) return [];
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = options.runPowerShell;
  if (run === undefined && platform !== 'win32') return [];

  const runner =
    run ??
    ((script: string, budgetMs: number) =>
      defaultRunPowerShell(script, budgetMs, options.powershellPath ?? 'powershell.exe'));
  const output = await runner(buildShortcutScript(roots, maxFiles), timeoutMs);
  if (output.timedOut || output.spawnError !== undefined) return [];
  return parseShortcutOutput(output.stdout);
}
