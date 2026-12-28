export type ChatContext = {
  readonly dataRoot: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly interactive: boolean;
  readonly print: (line: string) => void;
  /** Fresh foreground user decision only. Non-interactive clients always refuse. */
  readonly confirm: (message: string, signal?: AbortSignal) => Promise<boolean>;
};
