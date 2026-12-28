/**
 * SBOM 与实际渲染 bundle 的一致性检查（Issue #69）。
 *
 * 唯一事实来源是构建期写出的 renderer-bundled-packages.json（见
 * scripts/build/renderer-manifest.mjs）。SBOM 中带 `capyagent:bundledInto` 的组件
 * 必须与该清单逐项相等，且 `capyagent:bundleSha256` 指向当前 app.js；任缺一项即失败。
 */
import { RENDERER_BUNDLE_PATH } from '../build/renderer-manifest.mjs';

export const BUNDLED_INTO_PROPERTY = 'capyagent:bundledInto';
export const BUNDLE_SHA_PROPERTY = 'capyagent:bundleSha256';

const keyOf = (entry) => `${entry.name}@${entry.version}`;

function propertyValue(component, name) {
  return (component.properties ?? []).find((property) => property?.name === name)?.value;
}

export function bundledComponentsFromSbom(sbom) {
  const components = [];
  for (const component of sbom?.components ?? []) {
    const bundledInto = propertyValue(component, BUNDLED_INTO_PROPERTY);
    if (bundledInto !== undefined) components.push(component);
  }
  return components;
}

/**
 * @returns {string[]} problems; empty means the SBOM matches the bundle.
 */
export function compareRendererBundle(manifest, sbom) {
  const problems = [];
  if (manifest === undefined) return ['renderer bundle manifest is missing'];
  if (!Array.isArray(sbom?.components)) return ['SBOM has no components array'];

  const bundled = new Map();
  for (const component of bundledComponentsFromSbom(sbom)) {
    if (propertyValue(component, BUNDLED_INTO_PROPERTY) !== RENDERER_BUNDLE_PATH) {
      problems.push(
        `SBOM component ${keyOf(component)} is marked bundled into ${propertyValue(component, BUNDLED_INTO_PROPERTY)}, expected ${RENDERER_BUNDLE_PATH}`,
      );
      continue;
    }
    const key = keyOf(component);
    if (bundled.has(key)) {
      problems.push(`SBOM lists bundled component ${key} more than once`);
      continue;
    }
    bundled.set(key, component);
  }

  const expectedKeys = new Set();
  for (const entry of manifest.packages) {
    const key = keyOf(entry);
    expectedKeys.add(key);
    const component = bundled.get(key);
    if (component === undefined) {
      problems.push(
        `SBOM is missing bundled package ${key} (inlined into ${RENDERER_BUNDLE_PATH})`,
      );
      continue;
    }
    const recordedSha = propertyValue(component, BUNDLE_SHA_PROPERTY);
    if (recordedSha === undefined) {
      problems.push(`SBOM entry ${key} has no ${BUNDLE_SHA_PROPERTY} property`);
    } else if (recordedSha !== manifest.bundle.sha256) {
      problems.push(
        `SBOM entry ${key} records bundle ${String(recordedSha).slice(0, 12)}…, actual ${manifest.bundle.sha256.slice(0, 12)}…`,
      );
    }
    const componentLicense = component.licenses?.[0]?.license?.id;
    if (typeof componentLicense !== 'string' || componentLicense.length === 0) {
      problems.push(`SBOM entry ${key} has no SPDX license id`);
    }
  }

  for (const key of bundled.keys()) {
    if (!expectedKeys.has(key)) {
      problems.push(`SBOM lists ${key} as bundled, but the renderer bundle does not contain it`);
    }
  }

  return problems;
}
