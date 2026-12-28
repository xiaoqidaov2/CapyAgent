import { z } from 'zod';
import { contentHashSchema, sideEffectLevelSchema } from './common.js';
import {
  MCP_MAX_TOOLS,
  pluginServerIdSchema,
  pluginToolIdSchema,
  pluginVersionSchema,
  serverTransportSchema,
} from './plugin.js';

/**
 * Locally reviewed plugin manifests (0.2.0, T22).
 *
 * A manifest is data, not authority: it pins the exact server version,
 * transport and approved tool-catalog hash, and declares upper-bound effects.
 * The host compares every call against these ceilings and still requires T06
 * exact-effect approval. A declaration is never an OS sandbox; it only lets the
 * host show what a server may do and hard-deny calls outside the reviewed set.
 */

export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;

/** Effect capabilities the host understands without extra care. */
export const PLUGIN_EFFECT_CAPABILITIES = [
  'filesystem.read',
  'filesystem.write',
  'network.connect',
  'network.egress',
  'process.spawn',
  'clipboard.read',
  'clipboard.write',
  'ui.input',
] as const;
export type KnownPluginEffectCapability = (typeof PLUGIN_EFFECT_CAPABILITIES)[number];

const KNOWN_EFFECT_CAPABILITY: Readonly<Record<string, true>> = Object.fromEntries(
  PLUGIN_EFFECT_CAPABILITIES.map((capability) => [capability, true]),
);

export const pluginEffectCapabilitySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9._-]*$/u, 'expected a lowercase effect capability');
export type PluginEffectCapability = z.infer<typeof pluginEffectCapabilitySchema>;

export const PLUGIN_SERVER_EFFECT_KINDS = [
  'spawnProcess',
  'networkConnect',
  'injectCredential',
] as const;
export const pluginServerEffectKindSchema = z.enum(PLUGIN_SERVER_EFFECT_KINDS);
export type PluginServerEffectKind = z.infer<typeof pluginServerEffectKindSchema>;

const boundedText = z.string().min(1).max(300);

/** Upper-bound declaration for one capability on a reviewed server. */
export const pluginEffectCeilingSchema = z.strictObject({
  capability: pluginEffectCapabilitySchema,
  maxRisk: sideEffectLevelSchema,
  description: boundedText,
  dataDestination: boundedText.optional(),
});
export type PluginEffectCeiling = z.infer<typeof pluginEffectCeilingSchema>;

/** What a reviewed tool declares it may do; the catalog hash pins its schema. */
export const pluginToolEffectDeclarationSchema = z.strictObject({
  capability: pluginEffectCapabilitySchema,
  risk: sideEffectLevelSchema,
  dataDestination: boundedText.optional(),
});
export type PluginToolEffectDeclaration = z.infer<typeof pluginToolEffectDeclarationSchema>;

export const pluginToolManifestSchema = z.strictObject({
  toolId: pluginToolIdSchema,
  effects: z.array(pluginToolEffectDeclarationSchema).max(32),
  dataDestinations: z.array(boundedText).max(16).optional(),
  possiblePowers: z.array(boundedText).max(16).optional(),
});
export type PluginToolManifest = z.infer<typeof pluginToolManifestSchema>;

export const pluginManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(PLUGIN_MANIFEST_SCHEMA_VERSION),
    serverId: pluginServerIdSchema,
    version: pluginVersionSchema,
    transport: serverTransportSchema,
    manifestHash: contentHashSchema,
    reviewedAt: z.iso.datetime(),
    reviewedBy: z.string().min(1).max(128),
    /** Highest declared tool effect risk allowed on this server. */
    maxRisk: sideEffectLevelSchema,
    /** Server-level effects the reviewer accepts (spawn/connect/credential). */
    serverEffects: z.array(pluginServerEffectKindSchema).min(1).max(8),
    effectCeilings: z.array(pluginEffectCeilingSchema).max(32),
    dataDestinations: z.array(boundedText).min(1).max(16),
    possiblePowers: z.array(boundedText).min(1).max(16),
    tools: z.array(pluginToolManifestSchema).max(MCP_MAX_TOOLS),
    notes: z.string().max(1000).optional(),
  })
  .superRefine((manifest, ctx) => {
    const toolIds = new Set<string>();
    for (const tool of manifest.tools) {
      if (toolIds.has(tool.toolId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: `duplicate tool manifest: ${tool.toolId}`,
        });
      }
      toolIds.add(tool.toolId);
    }
    const capabilities = new Set<string>();
    for (const ceiling of manifest.effectCeilings) {
      if (capabilities.has(ceiling.capability)) {
        ctx.addIssue({
          code: 'custom',
          path: ['effectCeilings'],
          message: `duplicate effect ceiling: ${ceiling.capability}`,
        });
      }
      capabilities.add(ceiling.capability);
    }
  });
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export function isKnownPluginEffectCapability(capability: string): boolean {
  return KNOWN_EFFECT_CAPABILITY[capability] === true;
}

/** Locate a reviewed tool declaration inside a manifest. */
export function manifestTool(
  manifest: PluginManifest,
  toolId: string,
): PluginToolManifest | undefined {
  return manifest.tools.find((tool) => tool.toolId === toolId);
}
