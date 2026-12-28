import type { ReactNode } from 'react';
import type { LogFileSummary, LogReadResponse } from '../../contracts/ipc.js';
import { formatDateTime } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Badge, BrandMark, Button } from './ui.js';
import { Sheet } from './Sheet.js';

/**
 * 日志 Sheet（Issue #42）：只读本地日志/审计文件。
 *
 * 文件列表来自 `logs:list`，正文来自 `logs:read`；没有清空、编辑或删除入口。
 * 读取失败显示错误与重试，不用空文本冒充「文件为空」。
 */

export type LogsError = { readonly code: string; readonly message: string };

export type LogsViewProps = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly files: readonly LogFileSummary[];
  readonly listError: LogsError | undefined;
  readonly selectedId: string | undefined;
  readonly readStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly read: LogReadResponse | undefined;
  readonly readError: LogsError | undefined;
  readonly onReload: () => void;
  readonly onSelect: (fileId: string) => void;
  readonly onRetryRead: () => void;
};

export type LogsSheetProps = LogsViewProps & {
  readonly onClose: () => void;
};

/** 日志内容本体：可嵌进首页日志区，也可由 LogsSheet 包在抽屉里。 */
export function LogsView(props: LogsViewProps): ReactNode {
  const selected = props.files.find((file) => file.fileId === props.selectedId);
  return (
    <div className="logs-sheet">
      <section className="log-file-column" aria-label={T.logsSheet.title}>
        <div className="sheet-section-head">
          <span>
            {T.logsSheet.readOnly}
            {' · '}
            {props.files.length}
          </span>
          <Button onClick={props.onReload} disabled={props.status === 'loading'}>
            {T.logsSheet.refresh}
          </Button>
        </div>

        {props.status === 'loading' || props.status === 'idle' ? (
          <div className="sheet-note" role="status">
            {T.logsSheet.loading}
          </div>
        ) : null}
        {props.status === 'error' && props.listError !== undefined ? (
          <div className="banner" data-severity="error" role="alert">
            <span>
              {fill(T.logsSheet.loadFailed, {
                code: props.listError.code,
                message: props.listError.message,
              })}
            </span>
            <Button onClick={props.onReload}>{T.logsSheet.retry}</Button>
          </div>
        ) : null}
        {props.status === 'ready' && props.files.length === 0 ? (
          <div className="sheet-note" role="status">
            <BrandMark size={28} mascot label={T.logsSheet.empty} />
          </div>
        ) : null}
        {props.status === 'ready' && props.files.length > 0 ? (
          <ul className="log-file-list">
            {props.files.map((file) => (
              <li key={file.fileId}>
                <button
                  type="button"
                  className="log-file-row"
                  aria-current={file.fileId === props.selectedId}
                  onClick={() => props.onSelect(file.fileId)}
                >
                  <span className="log-file-id">{file.fileId}</span>
                  <span className="log-file-meta">
                    <Badge tone="neutral">{T.logsSheet.areas[file.area]}</Badge>
                    <span>{fill(T.logsSheet.bytes, { n: file.bytes })}</span>
                    <span>{formatDateTime(file.modifiedAt)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="log-read-column" aria-label={T.logsSheet.contentLabel}>
        {props.selectedId === undefined ? (
          <div className="sheet-note" role="status">
            {T.logsSheet.selectHint}
          </div>
        ) : null}
        {props.readStatus === 'loading' ? (
          <div className="sheet-note" role="status">
            {T.logsSheet.readLoading}
          </div>
        ) : null}
        {props.readStatus === 'error' && props.readError !== undefined ? (
          <div className="banner" data-severity="error" role="alert">
            <span>
              {fill(T.logsSheet.readFailed, {
                code: props.readError.code,
                message: props.readError.message,
              })}
            </span>
            <Button onClick={props.onRetryRead}>{T.logsSheet.retry}</Button>
          </div>
        ) : null}
        {props.readStatus === 'ready' && props.read !== undefined ? (
          <>
            <div className="log-read-head">
              <code className="log-read-id">{props.read.fileId}</code>
              {selected === undefined ? null : (
                <Badge tone="neutral">{T.logsSheet.areas[selected.area]}</Badge>
              )}
              <span className="titlebar-spacer" />
              <span className="log-read-meta">
                {fill(T.logsSheet.lines, { n: props.read.lines.length })}
                {props.read.truncated
                  ? ` · ${fill(T.logsSheet.truncated, { n: props.read.lines.length })}`
                  : ''}
              </span>
            </div>
            {props.read.lines.length === 0 ? (
              <div className="sheet-note" role="status">
                {T.logsSheet.emptyFile}
              </div>
            ) : (
              <pre className="log-lines">{props.read.lines.join('\n')}</pre>
            )}
          </>
        ) : null}
      </section>
    </div>
  );
}

export function LogsSheet(props: LogsSheetProps): ReactNode {
  return (
    <Sheet
      titleId="logs-sheet-title"
      title={T.logsSheet.title}
      subtitle={T.logsSheet.subtitle}
      closeLabel={T.logsSheet.close}
      wide
      onClose={props.onClose}
    >
      <LogsView {...props} />
    </Sheet>
  );
}
