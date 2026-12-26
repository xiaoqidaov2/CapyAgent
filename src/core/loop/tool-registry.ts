import { randomUUID } from 'node:crypto';
import type { SideEffectLevel } from '../../contracts/common.js';
import { type Effect, effectSchema, MAX_APPROVAL_TTL_MS } from '../../contracts/effect.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  MCP_MAX_ARGS_BYTES,
  MCP_MAX_SCHEMA_BYTES,
  MCP_MAX_TOOL_DESCRIPTION_CHARS,
  MCP_MAX_TOOL_ID_CHARS,
  MCP_MAX_TOOL_NAME_CHARS,
  MCP_MAX_TOOLS,
  type McpToolAnnotations,
  mcpToolAnnotationsSchema,
  PLUGIN_EFFECT_KIND,
  PLUGIN_ERROR,
  type PluginServerId,
  type PluginToolDescriptor,
  type PluginToolId,
  type PluginToolSummary,
  pluginServerIdSchema,
  pluginToolDescriptorSchema,
  pluginToolIdSchema,
  pluginToolName,
  pluginVersionSchema,
} from '../../contracts/plugin.js';
import { canonicalJson, sha256Hex } from '../compiler/canonical.js';

/**
 * Dynamic tool catalog (0.2.0, T21).
 *
 * Pure, deterministic registry shared by the MCP transport and the resource
 * prompt. Built-in tools are registered first; every MCP tool is mapped to
 * `mcp.<serverId>.<toolId>`, validated (name, schema, annotations, size and
 * manifest hash) and rejected if it would shadow an existing tool. A plugin
 * tool call is represented as an exact-effect `pluginCall` effect, never as a
 * raw server invocation, so T06 approval and T22 governance stay in the path.
 */

export type JsonObject = Record<string, unknown>;

export type PluginToolCatalogEntry = {
  readonly toolId: PluginToolId;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly annotations?: McpToolAnnotations;
};

const JSON_TYPES: Readonly<Record<string, true>> = {
  null: true,
  boolean: true,
  object: true,
  array: true,
  number: true,
  integer: true,
  string: true,
};

const UNSUPPORTED_SCHEMA_KEYWORDS: Readonly<Record<string, true>> = {
  $ref: true,
  $dynamicRef: true,
  $recursiveRef: true,
  patternProperties: true,
  dependencies: true,
  dependentRequired: true,
  dependentSchemas: true,
  propertyNames: true,
  contains: true,
  unevaluatedProperties: true,
  unevaluatedItems: true,
  prefixItems: true,
  additionalItems: true,
};

const ANNOTATION_KEYWORDS: Readonly<Record<string, true>> = {
  title: true,
  description: true,
  default: true,
  examples: true,
  format: true,
  deprecated: true,
  readOnly: true,
  writeOnly: true,
  $schema: true,
  $id: true,
};

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

function fail(code: (typeof ERROR)[keyof typeof ERROR], message: string, detail: string): never {
  throw new CapyAgentError(code, message, { detail });
}

/** Extract and validate the subset of MCP annotations we honor. */
export function normalizeToolAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (raw === undefined) return undefined;
  const parsed = mcpToolAnnotationsSchema.safeParse(raw);
  if (!parsed.success) {
    fail(
      ERROR.CONTRACT_VALIDATION_FAILED,
      'invalid MCP tool annotations',
      PLUGIN_ERROR.INVALID_TOOL,
    );
  }
  return parsed.data;
}

/**
 * Validate a JSON Schema (subset) used as an MCP tool input schema. Returns an
 * error string instead of throwing so callers can attach tool/path context.
 */
export function validateToolSchema(
  schemaInput: unknown,
  path = '$',
  depth = 0,
): string | undefined {
  if (depth > 48) return `${path}: schema nesting too deep`;
  if (!isPlainObject(schemaInput)) return `${path}: schema must be an object`;
  const schema = schemaInput;

  if (jsonBytes(schema) > MCP_MAX_SCHEMA_BYTES) {
    return `${path}: schema exceeds ${MCP_MAX_SCHEMA_BYTES} bytes`;
  }

  for (const key of Object.keys(schema)) {
    if (UNSUPPORTED_SCHEMA_KEYWORDS[key] === true) {
      return `${path}: unsupported schema keyword ${key}`;
    }
  }

  if (schema.type !== undefined) {
    const type = schema.type;
    if (typeof type === 'string') {
      if (JSON_TYPES[type] !== true) return `${path}.type: unknown JSON type ${type}`;
    } else if (Array.isArray(type)) {
      if (type.length === 0) return `${path}.type: must not be empty`;
      for (let index = 0; index < type.length; index += 1) {
        const item = type[index];
        if (typeof item !== 'string' || JSON_TYPES[item] !== true) {
          return `${path}.type[${index}]: unknown JSON type`;
        }
      }
    } else {
      return `${path}.type: expected a string or string array`;
    }
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) return `${path}.properties: expected an object`;
    for (const [key, value] of Object.entries(schema.properties)) {
      const problem = validateToolSchema(value, `${path}.properties.${key}`, depth + 1);
      if (problem !== undefined) return problem;
    }
  }

  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((item) => typeof item !== 'string')
    ) {
      return `${path}.required: expected a string array`;
    }
    if (new Set(schema.required).size !== schema.required.length) {
      return `${path}.required: duplicate entries`;
    }
  }

  if (schema.additionalProperties !== undefined) {
    const additional = schema.additionalProperties;
    if (typeof additional !== 'boolean') {
      const problem = validateToolSchema(additional, `${path}.additionalProperties`, depth + 1);
      if (problem !== undefined) return problem;
    }
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      for (let index = 0; index < schema.items.length; index += 1) {
        const problem = validateToolSchema(
          schema.items[index],
          `${path}.items[${index}]`,
          depth + 1,
        );
        if (problem !== undefined) return problem;
      }
    } else {
      const problem = validateToolSchema(schema.items, `${path}.items`, depth + 1);
      if (problem !== undefined) return problem;
    }
  }

  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const list = schema[keyword];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) {
      return `${path}.${keyword}: expected a non-empty schema array`;
    }
    for (let index = 0; index < list.length; index += 1) {
      const problem = validateToolSchema(list[index], `${path}.${keyword}[${index}]`, depth + 1);
      if (problem !== undefined) return problem;
    }
  }
  for (const keyword of ['not', 'if', 'then', 'else'] as const) {
    if (schema[keyword] === undefined) continue;
    const problem = validateToolSchema(schema[keyword], `${path}.${keyword}`, depth + 1);
    if (problem !== undefined) return problem;
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) return `${path}.enum: expected an array`;
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') return `${path}.pattern: expected a string`;
    try {
      new RegExp(schema.pattern, 'u');
    } catch {
      return `${path}.pattern: invalid regular expression`;
    }
  }
  for (const keyword of [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
  ] as const) {
    const value = schema[keyword];
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    ) {
      return `${path}.${keyword}: expected a non-negative integer`;
    }
  }
  for (const keyword of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
    const value = schema[keyword];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      return `${path}.${keyword}: expected a finite number`;
    }
  }
  if (schema.multipleOf !== undefined) {
    const multiple = schema.multipleOf;
    if (typeof multiple !== 'number' || !Number.isFinite(multiple) || multiple <= 0) {
      return `${path}.multipleOf: expected a positive finite number`;
    }
  }

  for (const key of Object.keys(schema)) {
    if (
      ANNOTATION_KEYWORDS[key] !== true &&
      ![
        'type',
        'properties',
        'required',
        'additionalProperties',
        'items',
        'enum',
        'const',
        'allOf',
        'anyOf',
        'oneOf',
        'not',
        'if',
        'then',
        'else',
        'pattern',
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
        'minProperties',
        'maxProperties',
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
      ].includes(key)
    ) {
      return `${path}: unknown schema keyword ${key}`;
    }
  }
  return undefined;
}

/** Validate one JSON value against the supported JSON Schema subset. */
export function validateJsonValue(
  schemaInput: unknown,
  value: unknown,
  path = '$',
  depth = 0,
): string | undefined {
  if (depth > 64) return `${path}: value nesting too deep`;
  if (!isPlainObject(schemaInput)) return `${path}: schema is not an object`;
  const schema = schemaInput;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((type) => matchesType(type, value));
    if (!matches) return `${path}: expected ${types.join(' or ')}`;
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) return `${path}: enum is not an array`;
    const encoded = canonicalJson(value);
    if (!schema.enum.some((option) => canonicalJson(option) === encoded)) {
      return `${path}: value is not in enum`;
    }
  }
  if (schema.const !== undefined && canonicalJson(value) !== canonicalJson(schema.const)) {
    return `${path}: value does not equal const`;
  }

  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      return `${path}: shorter than minLength ${schema.minLength}`;
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      return `${path}: longer than maxLength ${schema.maxLength}`;
    }
    if (typeof schema.pattern === 'string') {
      const pattern = new RegExp(schema.pattern, 'u');
      if (!pattern.test(value)) return `${path}: does not match pattern`;
    }
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `${path}: expected a finite number`;
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path}: less than minimum ${schema.minimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path}: greater than maximum ${schema.maximum}`;
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      return `${path}: not greater than exclusiveMinimum ${schema.exclusiveMinimum}`;
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      return `${path}: not less than exclusiveMaximum ${schema.exclusiveMaximum}`;
    }
    if (typeof schema.multipleOf === 'number') {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        return `${path}: not a multiple of ${schema.multipleOf}`;
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return `${path}: fewer than minItems ${schema.minItems}`;
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `${path}: more than maxItems ${schema.maxItems}`;
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        for (let index = 0; index < schema.items.length && index < value.length; index += 1) {
          const problem = validateJsonValue(
            schema.items[index],
            value[index],
            `${path}[${index}]`,
            depth + 1,
          );
          if (problem !== undefined) return problem;
        }
      } else {
        for (let index = 0; index < value.length; index += 1) {
          const problem = validateJsonValue(
            schema.items,
            value[index],
            `${path}[${index}]`,
            depth + 1,
          );
          if (problem !== undefined) return problem;
        }
      }
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    if (
      typeof schema.minProperties === 'number' &&
      Object.keys(value).length < schema.minProperties
    ) {
      return `${path}: fewer than minProperties ${schema.minProperties}`;
    }
    if (
      typeof schema.maxProperties === 'number' &&
      Object.keys(value).length > schema.maxProperties
    ) {
      return `${path}: more than maxProperties ${schema.maxProperties}`;
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.hasOwn(value, key)) {
          return `${path}.${key}: missing required property`;
        }
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (properties !== undefined && Object.hasOwn(properties, key)) {
        const problem = validateJsonValue(properties[key], child, `${path}.${key}`, depth + 1);
        if (problem !== undefined) return problem;
      } else if (schema.additionalProperties === false) {
        return `${path}.${key}: additional property is not allowed`;
      } else if (isPlainObject(schema.additionalProperties)) {
        const problem = validateJsonValue(
          schema.additionalProperties,
          child,
          `${path}.${key}`,
          depth + 1,
        );
        if (problem !== undefined) return problem;
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (let index = 0; index < schema.allOf.length; index += 1) {
      const problem = validateJsonValue(schema.allOf[index], value, path, depth + 1);
      if (problem !== undefined) return problem;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (
      !schema.anyOf.some(
        (branch) => validateJsonValue(branch, value, path, depth + 1) === undefined,
      )
    ) {
      return `${path}: does not match any anyOf branch`;
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) => validateJsonValue(branch, value, path, depth + 1) === undefined,
    ).length;
    if (matches !== 1) return `${path}: expected exactly one oneOf match`;
  }
  if (
    schema.not !== undefined &&
    validateJsonValue(schema.not, value, path, depth + 1) === undefined
  ) {
    return `${path}: matches forbidden not schema`;
  }
  return undefined;
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'string':
      return typeof value === 'string';
    default:
      return false;
  }
}

/** Normalize and validate raw MCP `tools/list` entries. */
export function normalizePluginToolCatalog(
  serverId: PluginServerId,
  rawTools: readonly unknown[],
): PluginToolCatalogEntry[] {
  if (!Array.isArray(rawTools)) {
    fail(
      ERROR.CONTRACT_VALIDATION_FAILED,
      'MCP tool list is not an array',
      PLUGIN_ERROR.INVALID_TOOL,
    );
  }
  if (rawTools.length > MCP_MAX_TOOLS) {
    fail(
      ERROR.CONTRACT_VALIDATION_FAILED,
      `MCP server exposes more than ${MCP_MAX_TOOLS} tools`,
      PLUGIN_ERROR.TOOL_LIMIT_EXCEEDED,
    );
  }
  const seen = new Set<string>();
  const entries: PluginToolCatalogEntry[] = [];
  for (let index = 0; index < rawTools.length; index += 1) {
    const raw = rawTools[index];
    if (!isPlainObject(raw)) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool[${index}] is not an object`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const parsedId = pluginToolIdSchema.safeParse(raw.name);
    if (!parsedId.success) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool[${index}] has an invalid name`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const toolId = parsedId.data;
    if (seen.has(toolId)) {
      fail(
        ERROR.MODEL_TOOL_NOT_ALLOWED,
        `duplicate MCP tool id: ${toolId}`,
        PLUGIN_ERROR.TOOL_COLLISION,
      );
    }
    seen.add(toolId);
    if (pluginToolName(serverId, toolId).length > MCP_MAX_TOOL_NAME_CHARS) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `mapped tool name too long: ${toolId}`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    if (raw.description !== undefined && typeof raw.description !== 'string') {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool ${toolId} description is not a string`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const description = (raw.description ?? '').trim();
    if (description.length > MCP_MAX_TOOL_DESCRIPTION_CHARS) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool ${toolId} description exceeds ${MCP_MAX_TOOL_DESCRIPTION_CHARS} characters`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    if (!isPlainObject(raw.inputSchema) || raw.inputSchema.type !== 'object') {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool ${toolId} inputSchema must be an object schema`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const schemaProblem = validateToolSchema(raw.inputSchema, `${toolId}.inputSchema`);
    if (schemaProblem !== undefined) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool ${toolId} has an invalid inputSchema: ${schemaProblem}`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const annotations = normalizeToolAnnotations(raw.annotations);
    entries.push({
      toolId,
      description,
      inputSchema: raw.inputSchema,
      ...(annotations === undefined ? {} : { annotations }),
    });
  }
  return entries.sort((left, right) => left.toolId.localeCompare(right.toolId));
}

/** Stable SHA-256 of the normalized tool catalog (approval is bound to this). */
export function computeToolManifestHash(entries: readonly PluginToolCatalogEntry[]): string {
  const payload = [...entries]
    .sort((left, right) => left.toolId.localeCompare(right.toolId))
    .map((entry) => ({
      toolId: entry.toolId,
      description: entry.description,
      inputSchema: entry.inputSchema,
      ...(entry.annotations === undefined ? {} : { annotations: entry.annotations }),
    }));
  return sha256Hex(canonicalJson(payload));
}

export function pluginToolRisk(annotations?: McpToolAnnotations): SideEffectLevel {
  if (annotations?.destructiveHint === true || annotations?.openWorldHint === true) {
    return 'irreversible';
  }
  // A server's readOnlyHint is untrusted and never lowers a plugin call below reviewable risk.
  return 'reversible';
}

function materializePluginTools(
  serverId: PluginServerId,
  version: string,
  manifestHash: string,
  entries: readonly PluginToolCatalogEntry[],
): PluginToolDescriptor[] {
  return entries.map((entry) =>
    pluginToolDescriptorSchema.parse({
      serverId,
      toolId: entry.toolId,
      name: pluginToolName(serverId, entry.toolId),
      version,
      manifestHash,
      description: entry.description,
      inputSchema: entry.inputSchema,
      ...(entry.annotations === undefined ? {} : { annotations: entry.annotations }),
    }),
  );
}

export type BuiltinToolDescriptor = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly risk: SideEffectLevel;
};

export type RegisteredTool =
  | { readonly source: 'builtin'; readonly descriptor: BuiltinToolDescriptor }
  | {
      readonly source: 'plugin';
      readonly descriptor: PluginToolDescriptor;
      readonly risk: SideEffectLevel;
    };

export type PluginServerCatalogRegistration = {
  readonly serverId: PluginServerId;
  readonly version: string;
  readonly manifestHash: string;
  readonly rawTools: readonly unknown[];
};

export type PluginEffectBuildInput = {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly runId: string;
  readonly agentId: string;
  readonly stepId: string;
  readonly scopeRev: number;
  readonly now: number;
  readonly effectId?: string;
  readonly ttlMs?: number;
  readonly intent?: string;
};

const BUILTIN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/u;

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly pluginServers = new Map<
    string,
    {
      readonly version: string;
      readonly manifestHash: string;
      readonly descriptors: PluginToolDescriptor[];
    }
  >();

  registerBuiltin(input: BuiltinToolDescriptor): BuiltinToolDescriptor {
    if (!BUILTIN_NAME_PATTERN.test(input.name)) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `invalid builtin tool name: ${input.name}`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    if (this.tools.has(input.name)) {
      fail(
        ERROR.MODEL_TOOL_NOT_ALLOWED,
        `duplicate tool name: ${input.name}`,
        PLUGIN_ERROR.TOOL_COLLISION,
      );
    }
    if (!isPlainObject(input.inputSchema) || input.inputSchema.type !== 'object') {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `builtin tool ${input.name} inputSchema must be an object schema`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const problem = validateToolSchema(input.inputSchema, `${input.name}.inputSchema`);
    if (problem !== undefined) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `builtin tool ${input.name} schema: ${problem}`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const descriptor: BuiltinToolDescriptor = {
      name: input.name,
      description: input.description,
      inputSchema: input.inputSchema,
      risk: input.risk,
    };
    this.tools.set(descriptor.name, { source: 'builtin', descriptor });
    return descriptor;
  }

  /**
   * Validate and install an MCP server catalog atomically. The computed
   * manifest hash must equal the approved hash or nothing is registered.
   */
  registerPluginCatalog(
    registration: PluginServerCatalogRegistration,
  ): readonly PluginToolDescriptor[] {
    const serverId = pluginServerIdSchema.parse(registration.serverId);
    const version = pluginVersionSchema.parse(registration.version);
    if (this.pluginServers.has(serverId)) {
      fail(
        ERROR.CONTRACT_PARAM_INVALID,
        `plugin server catalog already registered: ${serverId}`,
        PLUGIN_ERROR.DUPLICATE_SERVER,
      );
    }
    const entries = normalizePluginToolCatalog(serverId, registration.rawTools);
    const computed = computeToolManifestHash(entries);
    if (computed !== registration.manifestHash) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool manifest changed for ${serverId}`,
        PLUGIN_ERROR.MANIFEST_MISMATCH,
      );
    }
    const descriptors = materializePluginTools(serverId, version, computed, entries);
    for (const descriptor of descriptors) {
      if (this.tools.has(descriptor.name)) {
        fail(
          ERROR.MODEL_TOOL_NOT_ALLOWED,
          `MCP tool would shadow existing tool: ${descriptor.name}`,
          PLUGIN_ERROR.TOOL_COLLISION,
        );
      }
    }
    this.pluginServers.set(serverId, { version, manifestHash: computed, descriptors });
    for (const descriptor of descriptors) {
      this.tools.set(descriptor.name, {
        source: 'plugin',
        descriptor,
        risk: pluginToolRisk(descriptor.annotations),
      });
    }
    return descriptors;
  }

  unregisterPluginServer(serverId: string): number {
    const existing = this.pluginServers.get(serverId);
    if (existing === undefined) return 0;
    for (const descriptor of existing.descriptors) {
      const current = this.tools.get(descriptor.name);
      if (current?.source === 'plugin' && current.descriptor.serverId === serverId) {
        this.tools.delete(descriptor.name);
      }
    }
    this.pluginServers.delete(serverId);
    return existing.descriptors.length;
  }

  get(toolName: string): RegisteredTool | undefined {
    return this.tools.get(toolName);
  }

  list(): readonly RegisteredTool[] {
    return [...this.tools.values()].sort((left, right) =>
      left.descriptor.name.localeCompare(right.descriptor.name),
    );
  }

  listPluginTools(serverId: PluginServerId): readonly PluginToolDescriptor[] {
    return this.pluginServers.get(serverId)?.descriptors ?? [];
  }

  summaryOf(descriptor: PluginToolDescriptor): PluginToolSummary {
    const risk = pluginToolRisk(descriptor.annotations);
    return {
      serverId: descriptor.serverId,
      toolId: descriptor.toolId,
      name: descriptor.name,
      version: descriptor.version,
      description: descriptor.description,
      risk,
      ...(descriptor.annotations?.readOnlyHint === undefined
        ? {}
        : { readOnlyHint: descriptor.annotations.readOnlyHint }),
      ...(descriptor.annotations?.destructiveHint === undefined
        ? {}
        : { destructiveHint: descriptor.annotations.destructiveHint }),
    };
  }

  /** Validate call arguments and return the resolved catalog entry. */
  validateCall(
    toolName: string,
    args: unknown,
  ): { readonly entry: RegisteredTool; readonly args: Record<string, unknown> } {
    const entry = this.tools.get(toolName);
    if (entry === undefined) {
      fail(ERROR.MODEL_TOOL_NOT_ALLOWED, `unknown tool: ${toolName}`, 'unknown_tool');
    }
    if (!isPlainObject(args)) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        'tool arguments must be an object',
        PLUGIN_ERROR.INVALID_ARGUMENTS,
      );
    }
    if (jsonBytes(args) > MCP_MAX_ARGS_BYTES) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `tool arguments exceed ${MCP_MAX_ARGS_BYTES} bytes`,
        PLUGIN_ERROR.INVALID_ARGUMENTS,
      );
    }
    const problem = validateJsonValue(entry.descriptor.inputSchema, args, toolName);
    if (problem !== undefined) {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `invalid arguments for ${toolName}: ${problem}`,
        PLUGIN_ERROR.INVALID_ARGUMENTS,
      );
    }
    return { entry, args };
  }

  /** Build the T06 `pluginCall` effect bound to the exact plugin version and arguments. */
  buildPluginEffect(input: PluginEffectBuildInput): Effect {
    const { entry, args } = this.validateCall(input.toolName, input.args);
    if (entry.source !== 'plugin') {
      fail(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `not a plugin tool: ${input.toolName}`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const now = Math.trunc(input.now);
    const ttl = Math.max(1, Math.trunc(input.ttlMs ?? MAX_APPROVAL_TTL_MS));
    const descriptor = entry.descriptor;
    return effectSchema.parse({
      id: input.effectId ?? `plugin-${randomUUID()}`,
      runId: input.runId,
      agentId: input.agentId,
      stepId: input.stepId,
      kind: PLUGIN_EFFECT_KIND,
      resource: descriptor.name,
      normalizedArgsHash: sha256Hex(canonicalJson(args)),
      scopeRev: input.scopeRev,
      risk: entry.risk,
      expiresAt: new Date(now + ttl).toISOString(),
      intent: input.intent ?? `Call MCP tool ${descriptor.name}`,
      target: descriptor.toolId,
      pluginId: descriptor.serverId,
      pluginVersion: descriptor.version,
    });
  }
}

/** Helper for transport/UI: map a server tool list into validated summaries. */
export function pluginToolSummaries(
  descriptors: readonly PluginToolDescriptor[],
): PluginToolSummary[] {
  return descriptors.map((descriptor) => {
    const risk = pluginToolRisk(descriptor.annotations);
    return {
      serverId: descriptor.serverId,
      toolId: descriptor.toolId,
      name: descriptor.name,
      version: descriptor.version,
      description: descriptor.description,
      risk,
      ...(descriptor.annotations?.readOnlyHint === undefined
        ? {}
        : { readOnlyHint: descriptor.annotations.readOnlyHint }),
      ...(descriptor.annotations?.destructiveHint === undefined
        ? {}
        : { destructiveHint: descriptor.annotations.destructiveHint }),
    };
  });
}
