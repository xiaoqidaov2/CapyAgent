import { useState, type ReactNode } from 'react';
import type {
  AssetSummary,
  AssetVersionSummary,
  AssetVersionStatus,
} from '../../contracts/ipc.js';
import { formatDateTime, shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Badge, BrandMark, Button } from './ui.js';
import { Sheet } from './Sheet.js';

/**
 * 自动化库（Workflow / Skill）：左侧资产列表、右侧资产摘要与版本。
 *
 * 数据来自 `asset:list` 与 `asset:versions`；加载失败显示错误和重试，空列表不伪装
 * 成「已加载但没有」。资产状态只使用 `candidate | published | stale | archived`，
 * Candidate 生命周期留在具体候选详情，不在这里生成或聚合。
 */

export const ASSET_LIBRARY_KINDS = ['workflow', 'skill'] as const;
export type AssetLibraryKind = (typeof ASSET_LIBRARY_KINDS)[number];

const ASSET_STATUSES: readonly AssetVersionStatus[] = [
  'candidate',
  'published',
  'stale',
  'archived',
];

export type AssetLoadError = { readonly code: string; readonly message: string };

export type AssetSheetProps = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly kind: AssetLibraryKind;
  readonly assets: readonly AssetSummary[];
  readonly error: AssetLoadError | undefined;
  readonly selectedAsset: AssetSummary | undefined;
  readonly versionsStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly versions: readonly AssetVersionSummary[];
  readonly versionsError: AssetLoadError | undefined;
  /** `versions` 从「版本」入口打开时优先把焦点放在右侧。 */
  readonly focus: 'assets' | 'versions';
  readonly onKindChange: (kind: AssetLibraryKind) => void;
  readonly onSelectAsset: (assetId: string) => void;
  readonly onReload: () => void;
  readonly onReloadVersions: () => void;
  readonly onClose: () => void;
};

const STATUS_TONE: Readonly<Record<AssetVersionStatus, 'accent' | 'warning' | 'neutral'>> = {
  published: 'accent',
  candidate: 'warning',
  stale: 'warning',
  archived: 'neutral',
};

function ListError(props: {
  error: AssetLoadError;
  template: string;
  retry: string;
  onRetry: () => void;
}): ReactNode {
  return (
    <div className="banner" data-severity="error" role="alert">
      <span>
        {fill(props.template, { code: props.error.code, message: props.error.message })}
      </span>
      <Button onClick={props.onRetry}>{props.retry}</Button>
    </div>
  );
}

export function AssetSheet(props: AssetSheetProps): ReactNode {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | AssetVersionStatus>('all');
  const selectedAsset =
    props.selectedAsset !== undefined && props.selectedAsset.kind === props.kind
      ? props.selectedAsset
      : undefined;
  const kindAssets = props.assets.filter((asset) => asset.kind === props.kind);
  const needle = query.trim().toLowerCase();
  const visibleAssets = kindAssets
    .filter((asset) => needle.length === 0 || asset.assetId.toLowerCase().includes(needle))
    .filter(
      (asset) =>
        statusFilter === 'all' ||
        (asset.currentStatus !== undefined && asset.currentStatus === statusFilter),
    );

  return (
    <Sheet
      titleId="asset-sheet-title"
      title={T.assetSheet.title}
      subtitle={T.assetSheet.subtitle}
      closeLabel={T.assetSheet.close}
      wide
      onClose={props.onClose}
    >
      <div className="asset-library-toolbar">
        <div className="asset-kind-tabs" role="tablist" aria-label={T.assetSheet.kindsLabel}>
          {ASSET_LIBRARY_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              role="tab"
              className="asset-kind-tab"
              aria-selected={props.kind === kind}
              onClick={() => props.onKindChange(kind)}
            >
              {T.assetSheet.kinds[kind]}
            </button>
          ))}
        </div>
        <input
          className="asset-search"
          type="search"
          value={query}
          placeholder={T.assetSheet.searchPlaceholder}
          aria-label={T.assetSheet.searchLabel}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <select
          className="asset-status-filter"
          value={statusFilter}
          aria-label={T.assetSheet.statusFilter}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setStatusFilter(
              value === 'all' ? 'all' : (ASSET_STATUSES.find((status) => status === value) ?? 'all'),
            );
          }}
        >
          <option value="all">{T.assetSheet.statusAll}</option>
          {ASSET_STATUSES.map((status) => (
            <option key={status} value={status}>
              {T.assetSheet.statuses[status]}
            </option>
          ))}
        </select>
      </div>
      <p className="asset-library-note">{T.assetSheet.scopeHint}</p>

      <div className="asset-sheet" data-focus={props.focus} data-kind={props.kind}>
        <section className="asset-column" aria-label={T.assetSheet.assets}>
          <div className="sheet-section-head">
            <span>{T.assetSheet.assets}</span>
            <span>{visibleAssets.length}</span>
          </div>
          {props.status === 'loading' || props.status === 'idle' ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.loading}
            </div>
          ) : null}
          {props.status === 'error' && props.error !== undefined ? (
            <ListError
              error={props.error}
              template={T.assetSheet.loadFailed}
              retry={T.assetSheet.retry}
              onRetry={props.onReload}
            />
          ) : null}
          {props.status === 'ready' && kindAssets.length === 0 ? (
            <div className="sheet-note" role="status">
              <BrandMark size={28} mascot label={T.assetSheet.empty} />
            </div>
          ) : null}
          {props.status === 'ready' && kindAssets.length > 0 && visibleAssets.length === 0 ? (
            <div className="sheet-note" role="status">
              <BrandMark size={28} mascot label={T.assetSheet.filteredEmpty} />
            </div>
          ) : null}
          {props.status === 'ready' && visibleAssets.length > 0 ? (
            <ul className="asset-list">
              {visibleAssets.map((asset) => (
                <li key={asset.assetId}>
                  <button
                    type="button"
                    className="asset-row"
                    aria-current={asset.assetId === selectedAsset?.assetId}
                    onClick={() => props.onSelectAsset(asset.assetId)}
                  >
                    <span className="asset-row-id">{asset.assetId}</span>
                    {asset.currentVersion === undefined ? null : (
                      <Badge tone="accent">
                        {T.rail.versionPrefix}
                        {asset.currentVersion}
                      </Badge>
                    )}
                    {asset.currentStatus === undefined ? null : (
                      <Badge tone={STATUS_TONE[asset.currentStatus]}>
                        {T.assetSheet.statuses[asset.currentStatus]}
                      </Badge>
                    )}
                    <span className="asset-row-status">
                      {fill(T.assetSheet.updated, { time: formatDateTime(asset.updatedAt) })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="version-column" aria-label={T.assetSheet.versions}>
          <div className="sheet-section-head">
            <span>{T.assetSheet.versions}</span>
            {selectedAsset === undefined ? null : (
              <code title={selectedAsset.assetId}>{selectedAsset.assetId}</code>
            )}
          </div>
          {selectedAsset === undefined ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.selectHint}
            </div>
          ) : (
            <div className="asset-detail-summary">
              <div className="kv">
                <span>{T.assetSheet.summary.status}</span>
                <span>
                  {selectedAsset.currentStatus === undefined
                    ? '—'
                    : T.assetSheet.statuses[selectedAsset.currentStatus]}
                </span>
              </div>
              <div className="kv">
                <span>{T.assetSheet.summary.version}</span>
                <span>
                  {selectedAsset.currentVersion === undefined
                    ? '—'
                    : `${T.rail.versionPrefix}${selectedAsset.currentVersion}`}
                </span>
              </div>
              <div className="kv">
                <span>{T.assetSheet.summary.updated}</span>
                <span>{formatDateTime(selectedAsset.updatedAt)}</span>
              </div>
            </div>
          )}
          {selectedAsset !== undefined &&
          (props.versionsStatus === 'loading' || props.versionsStatus === 'idle') ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.versionsLoading}
            </div>
          ) : null}
          {selectedAsset !== undefined &&
          props.versionsStatus === 'error' &&
          props.versionsError !== undefined ? (
            <ListError
              error={props.versionsError}
              template={T.assetSheet.versionsFailed}
              retry={T.assetSheet.retry}
              onRetry={props.onReloadVersions}
            />
          ) : null}
          {selectedAsset !== undefined &&
          props.versionsStatus === 'ready' &&
          props.versions.length === 0 ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.versionsEmpty}
            </div>
          ) : null}
          {selectedAsset !== undefined &&
          props.versionsStatus === 'ready' &&
          props.versions.length > 0 ? (
            <ul className="version-list">
              {props.versions.map((version) => (
                <li key={version.version} className="version-row">
                  <div className="version-row-head">
                    <code className="version-number">
                      {T.rail.versionPrefix}
                      {version.version}
                    </code>
                    <Badge tone={STATUS_TONE[version.status]}>
                      {T.assetSheet.statuses[version.status]}
                    </Badge>
                    {version.version === selectedAsset?.currentVersion ? (
                      <Badge tone="accent">{T.assetSheet.current}</Badge>
                    ) : null}
                  </div>
                  <div className="version-row-meta">
                    <span>
                      {T.assetSheet.hash}{' '}
                      <code title={version.contentHash}>{shortHash(version.contentHash)}</code>
                    </span>
                    <span>
                      {T.assetSheet.created} {formatDateTime(version.createdAt)}
                    </span>
                    {version.publishedAt === undefined ? null : (
                      <span>
                        {T.assetSheet.published} {formatDateTime(version.publishedAt)}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    </Sheet>
  );
}
