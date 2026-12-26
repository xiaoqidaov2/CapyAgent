import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ActOutput,
  AgentAction,
  CallOptions,
  DecisionInput,
  ModelPort,
  SummaryInput,
  SummaryOutput,
} from '../../src/contracts/model.js';
import type { RecognitionRequest, RecognitionResult } from '../../src/contracts/recognition.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import type { MockDevice } from '../../src/device/mock/mock-device.js';

export const CROSS_PLANE_SETTINGS_POST: Assertion = {
  kind: 'ocr',
  mode: 'contains',
  text: 'Settings',
  region: { x: 0, y: 0, width: 1, height: 1 },
  threshold: 0.6,
};

/**
 * T12 scripted model: drives discoverTargets → acquireWindow → observe → tap → done.
 * Server-issued target/lease ids are read back from the previous tool artifact,
 * never invented by the model.
 */
export class CrossPlaneScriptedModel implements ModelPort {
  readonly profile = {
    id: 'cross-plane-profile',
    endpointId: 'cross-plane-endpoint',
    modelId: 'cross-plane-model',
    credentialRef: 'cross-plane-credential',
    capabilities: {
      imageInput: false,
      structuredOutput: 'json_schema' as const,
      portableSchema: true,
      contextWindowTokens: 8_000,
      maxOutputTokens: 1_000,
      streaming: false,
    },
  };
  readonly actions: AgentAction[] = [];
  private calls = 0;
  private leaseId: string | undefined;

  constructor(
    private readonly dataRoot: string,
    private readonly expectedPost: Assertion = CROSS_PLANE_SETTINGS_POST,
  ) {}

  private async previousFull(input: DecisionInput): Promise<Record<string, unknown> | undefined> {
    const relPath = input.package.trajectory.toolResult?.artifact?.relPath;
    if (relPath === undefined) return undefined;
    try {
      return JSON.parse(await readFile(join(this.dataRoot, relPath), 'utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      return undefined;
    }
  }

  async act(input: DecisionInput, _opts?: CallOptions): Promise<ActOutput> {
    if (input.mode === 'work') {
      const action: AgentAction = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'subagent finished',
      };
      return {
        action,
        rawText: JSON.stringify(action),
        usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
        callId: 'cross-plane-worker-done',
      };
    }
    this.calls += 1;
    let action: AgentAction;
    if (this.calls === 1) {
      action = {
        kind: 'discoverTargets',
        goal: 'open the settings screen of Mock Game',
        appHint: 'Mock Game',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'discover the game window',
      };
    } else if (this.calls === 2) {
      const previous = await this.previousFull(input);
      const targetId = previous?.selectedTargetId;
      if (typeof targetId !== 'string') {
        throw new Error(
          `discoverTargets returned no targetId: ${input.package.trajectory.toolResult?.summary ?? 'no tool result'}`,
        );
      }
      action = {
        kind: 'acquireWindow',
        targetId,
        mode: 'write',
        expectedPost: [],
        sideEffect: 'reversible',
        reason: 'acquire the game window',
      };
    } else if (this.calls === 3) {
      const previous = await this.previousFull(input);
      const leaseId = previous?.leaseId;
      if (typeof leaseId !== 'string') {
        throw new Error(
          `acquireWindow returned no leaseId: ${input.package.trajectory.toolResult?.summary ?? 'no tool result'}`,
        );
      }
      this.leaseId = leaseId;
      action = {
        kind: 'observe',
        leaseId,
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'observe the acquired window',
      };
    } else if (this.calls === 4) {
      if (this.leaseId === undefined) throw new Error('missing lease for tap');
      action = {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.4, y: 0.8 },
        expectedPost: [this.expectedPost],
        sideEffect: 'reversible',
        reason: 'open the settings screen',
      };
    } else {
      action = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'the settings screen is verified',
      };
    }
    this.actions.push(action);
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
      callId: `cross-plane-call-${this.calls}`,
    };
  }

  async summarize(_input: SummaryInput, _opts?: CallOptions): Promise<SummaryOutput> {
    return {
      text: 'summary',
      usage: { inputTokens: 0, outputTokens: 0, imageCount: null, costUsd: null },
      callId: 'cross-plane-summary',
      degraded: false,
    };
  }
}

/**
 * T19 window-run script: spawn a bounded worker, join it, then finish.
 * The worker itself runs in the forked entry and answers `done` in work mode.
 */
export class SubagentScriptedModel implements ModelPort {
  readonly profile = {
    id: 'subagent-profile',
    endpointId: 'subagent-endpoint',
    modelId: 'subagent-model',
    credentialRef: 'subagent-credential',
    capabilities: {
      imageInput: false,
      structuredOutput: 'json_schema' as const,
      portableSchema: true,
      contextWindowTokens: 8_000,
      maxOutputTokens: 1_000,
      streaming: false,
    },
  };
  readonly actions: AgentAction[] = [];
  lastJoinResult: Record<string, unknown> | undefined;
  private calls = 0;

  constructor(private readonly dataRoot: string) {}

  async act(input: DecisionInput, _opts?: CallOptions): Promise<ActOutput> {
    if (input.mode === 'work') {
      const action: AgentAction = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'subagent finished',
      };
      return {
        action,
        rawText: JSON.stringify(action),
        usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
        callId: 'subagent-worker-done',
      };
    }
    this.calls += 1;
    let action: AgentAction;
    if (this.calls === 1) {
      action = {
        kind: 'spawnAgent',
        goal: 'inspect the workspace',
        scope: {
          workspaceRoots: [this.dataRoot],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
        },
        role: 'investigate',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'delegate a bounded inspection',
      };
    } else if (this.calls === 2) {
      const relPath = input.package.trajectory.toolResult?.artifact?.relPath;
      const previous =
        relPath === undefined
          ? undefined
          : (JSON.parse(await readFile(join(this.dataRoot, relPath), 'utf8')) as Record<
              string,
              unknown
            >);
      const agentId = previous?.agentId;
      if (typeof agentId !== 'string') {
        throw new Error(
          `spawnAgent returned no agentId: ${input.package.trajectory.toolResult?.summary ?? 'no tool result'}`,
        );
      }
      action = {
        kind: 'joinAgent',
        agentId,
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'collect the subagent result',
      };
    } else {
      const relPath = input.package.trajectory.toolResult?.artifact?.relPath;
      this.lastJoinResult =
        relPath === undefined
          ? undefined
          : (JSON.parse(await readFile(join(this.dataRoot, relPath), 'utf8')) as Record<
              string,
              unknown
            >);
      action = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'subagent joined',
      };
    }
    this.actions.push(action);
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
      callId: `subagent-call-${this.calls}`,
    };
  }

  async summarize(_input: SummaryInput, _opts?: CallOptions): Promise<SummaryOutput> {
    return {
      text: 'summary',
      usage: { inputTokens: 0, outputTokens: 0, imageCount: null, costUsd: null },
      callId: 'subagent-summary',
      degraded: false,
    };
  }
}

/** Parent window run delegates one tap to a worker, then joins it. */
export class WindowWorkerScriptedModel implements ModelPort {
  readonly profile = {
    id: 'window-worker-scripted',
    endpointId: '(fake)',
    modelId: 'window-worker-scripted',
    credentialRef: 'none',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only' as const,
      portableSchema: false,
      contextWindowTokens: 8_192,
      maxOutputTokens: 512,
      streaming: false,
    },
  };
  readonly actions: AgentAction[] = [];
  private parentCalls = 0;
  private workerCalls = 0;

  constructor(
    private readonly dataRoot: string,
    private readonly windowId: string,
  ) {}

  async act(input: DecisionInput, _options?: CallOptions): Promise<ActOutput> {
    let action: AgentAction;
    if (input.mode === 'work') {
      this.workerCalls += 1;
      action =
        this.workerCalls === 1
          ? {
              kind: 'tap',
              target: { strategy: 'normalized', x: 0.5, y: 0.5 },
              expectedPost: [],
              sideEffect: 'reversible',
              reason: 'worker taps the target',
            }
          : { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason: 'worker finished' };
      return {
        action,
        rawText: JSON.stringify(action),
        usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
        callId: `window-worker-call-${this.workerCalls}`,
      };
    }
    this.parentCalls += 1;
    if (this.parentCalls === 1) {
      action = {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.4, y: 0.4 },
        expectedPost: [],
        sideEffect: 'reversible',
        reason: 'parent taps first',
      };
    } else if (this.parentCalls === 2) {
      action = {
        kind: 'spawnAgent',
        goal: 'tap the granted window once',
        scope: {
          workspaceRoots: [this.dataRoot],
          appIds: [],
          accountAliases: [],
          effects: ['tap'],
          networkOrigins: [],
          windows: [{ windowId: this.windowId, mode: 'write' }],
          tools: ['tap'],
        },
        role: 'operate',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'delegate one tap',
      };
    } else if (this.parentCalls === 3) {
      const relPath = input.package.trajectory.toolResult?.artifact?.relPath;
      const previous =
        relPath === undefined
          ? undefined
          : (JSON.parse(await readFile(join(this.dataRoot, relPath), 'utf8')) as Record<
              string,
              unknown
            >);
      const agentId = previous?.agentId;
      if (typeof agentId !== 'string') {
        throw new Error(`spawnAgent returned no agentId: ${JSON.stringify(previous)}`);
      }
      action = {
        kind: 'joinAgent',
        agentId,
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'join the worker',
      };
    } else {
      action = { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason: 'all taps done' };
    }
    this.actions.push(action);
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
      callId: `window-worker-parent-${this.parentCalls}`,
    };
  }

  async summarize(_input: SummaryInput): Promise<SummaryOutput> {
    return {
      text: 'window worker scripted summary',
      usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
      callId: 'window-worker-summary',
      degraded: false,
    };
  }
}

/** OCR sees Settings once the device received at least one click. */
export class SettingsAfterClickRecognizer {
  private readonly device: MockDevice;
  private readonly ready: (() => boolean) | undefined;

  constructor(device: MockDevice, ready?: () => boolean) {
    this.device = device;
    this.ready = ready;
  }

  async recognize(_request: RecognitionRequest): Promise<RecognitionResult> {
    const clicked =
      this.ready === undefined
        ? this.device.callsLog.some((call) => call.method === 'click')
        : this.ready();
    return {
      kind: 'ocr',
      hit: true,
      candidates: [
        {
          text: clicked ? 'Settings' : 'Main Menu',
          score: 0.95,
          box: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
        },
      ],
    };
  }
}
