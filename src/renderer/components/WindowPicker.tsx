import type { ReactNode } from 'react';
import type { CapabilitySnapshot } from '../../contracts/ipc.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { WindowCapability, WindowPickerError } from '../state/window-picker.js';
import { Button } from './ui.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.js';

export type WindowPickerProps = {
  binding: Pick<NonNullable<CapabilitySnapshot['binding']>, 'windowTitle' | 'windowClass'> | undefined;
  error: WindowPickerError | undefined;
  probing: boolean;
  capabilities: readonly WindowCapability[];
  onClose: () => void;
};

export function WindowPicker(props: WindowPickerProps): ReactNode {
  const text = T.windowPicker;
  const binding = props.error?.kind === 'lost' ? undefined : props.binding;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogContent className="modal-wide" data-dialog="window-picker">
        <DialogTitle>{text.targetTitle}</DialogTitle>
        <DialogDescription>{text.targetSubtitle}</DialogDescription>
        {props.error === undefined ? null : (
          <div className="picker-error" role="alert">
            <div className="picker-error-head">
              <strong>{props.error.kind === 'lost' ? text.windowLost : text.reprobeFailed}</strong>
              <span className="picker-error-code">{fill(text.errorCode, { code: props.error.code })}</span>
            </div>
          </div>
        )}
        {binding === undefined ? (
          <p className="field-hint">{text.pendingIntent}</p>
        ) : (
          <section className="window-bound" data-target-status="bound">
            <h3>{text.boundTitle}</h3>
            <div className="kv"><span>{text.windowTitle}</span><span>{binding.windowTitle || text.untitled}</span></div>
            <div className="kv"><span>{text.classLabel}</span><span>{binding.windowClass}</span></div>
          </section>
        )}
        <section className="window-bound">
          <h3>{text.evidenceTitle}</h3>
          {props.probing ? <p role="status">{text.probing}</p> : null}
          {props.capabilities.map(({ kind, status }) => (
            <div className="kv" key={kind} data-capability={kind}>
              <span>{text.capability[kind]}</span>
              <span>{text.capability[status]}</span>
            </div>
          ))}
          <p className="field-hint">{text.noManualBind}</p>
        </section>
        <div className="button-row">
          <Button onClick={props.onClose}>{text.close}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
