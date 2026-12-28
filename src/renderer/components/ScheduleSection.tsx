import { useState, type FormEvent, type ReactNode } from 'react';
import type { ScheduleCreateRequest, ScheduleSummary } from '../../contracts/ipc.js';
import { fill, T } from '../i18n/zh-CN.js';
import { formatClock } from '../format.js';
import { Badge, BrandMark, Button } from './ui.js';

/** 定时任务分区：列表来自主进程，取消前必须再确认一次。 */
export type ScheduleDraft = Pick<
  ScheduleCreateRequest,
  'name' | 'cron' | 'timeZone' | 'goalText'
>;

export type ScheduleSectionProps = {
  readonly schedules: readonly ScheduleSummary[];
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly onCreate: (draft: ScheduleDraft) => void;
  readonly onCancel: (scheduleId: string) => void;
};

const DEFAULT_CRON = '0 9 * * *';
const DEFAULT_TIME_ZONE = 'Asia/Hong_Kong';

export function ScheduleSection(props: ScheduleSectionProps): ReactNode {
  const [name, setName] = useState('');
  const [cron, setCron] = useState(DEFAULT_CRON);
  const [timeZone, setTimeZone] = useState(DEFAULT_TIME_ZONE);
  const [goalText, setGoalText] = useState('');
  const [pendingCancel, setPendingCancel] = useState<ScheduleSummary | undefined>(undefined);
  const canSubmit =
    !props.busy &&
    name.trim().length > 0 &&
    cron.trim().length > 0 &&
    timeZone.trim().length > 0 &&
    goalText.trim().length > 0;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canSubmit) return;
    props.onCreate({
      name: name.trim(),
      cron: cron.trim(),
      timeZone: timeZone.trim(),
      goalText: goalText.trim(),
    });
  };

  return (
    <div className="settings-section schedule-section">
      <p className="field-hint">{T.scheduleDialog.subtitle}</p>
      {props.error === undefined ? null : (
        <div className="blocker" role="alert">
          {props.error}
        </div>
      )}

      <form className="field-list" onSubmit={submit}>
        <label className="field">
          <span>{T.scheduleDialog.name}</span>
          <input
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder={T.scheduleDialog.namePlaceholder}
            maxLength={80}
          />
        </label>
        <div className="field-grid">
          <label className="field">
            <span>{T.scheduleDialog.cron}</span>
            <input
              value={cron}
              onChange={(event) => setCron(event.currentTarget.value)}
              placeholder={T.scheduleDialog.cronPlaceholder}
              maxLength={120}
            />
          </label>
          <label className="field">
            <span>{T.scheduleDialog.timeZone}</span>
            <input
              value={timeZone}
              onChange={(event) => setTimeZone(event.currentTarget.value)}
              placeholder={T.scheduleDialog.timeZonePlaceholder}
              maxLength={80}
            />
          </label>
        </div>
        <label className="field">
          <span>{T.scheduleDialog.goalText}</span>
          <input
            value={goalText}
            onChange={(event) => setGoalText(event.currentTarget.value)}
            placeholder={T.scheduleDialog.goalTextPlaceholder}
            maxLength={2000}
          />
        </label>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button type="submit" variant="primary" disabled={!canSubmit}>
            {props.busy ? T.scheduleDialog.creating : T.scheduleDialog.create}
          </Button>
        </div>
      </form>

      <p className="field-hint">{T.scheduleDialog.note}</p>

      {pendingCancel === undefined ? null : (
        <div className="banner" data-severity="warning" role="alert">
          <div>
            <strong>{T.scheduleDialog.cancelTitle}</strong>
            <p>{fill(T.scheduleDialog.cancelBody, { name: pendingCancel.name })}</p>
          </div>
          <div className="button-row">
            <Button onClick={() => setPendingCancel(undefined)}>
              {T.scheduleDialog.cancelKeep}
            </Button>
            <Button
              variant="danger"
              disabled={props.busy}
              onClick={() => {
                if (pendingCancel !== undefined) props.onCancel(pendingCancel.scheduleId);
                setPendingCancel(undefined);
              }}
            >
              {T.scheduleDialog.cancelConfirm}
            </Button>
          </div>
        </div>
      )}

      <div className="schedule-list">
        {props.schedules.length === 0 ? (
          <BrandMark size={28} mascot label={T.scheduleDialog.empty} />
        ) : (
          props.schedules.map((schedule) => (
            <div className="kv" key={schedule.scheduleId}>
              <span>
                {schedule.name}
                <br />
                <span style={{ color: 'var(--text-3)' }}>
                  {schedule.nextRunAt === undefined
                    ? '—'
                    : fill(T.scheduleDialog.nextRun, {
                        time: formatClock(schedule.nextRunAt),
                      })}
                  {schedule.lastResult === undefined
                    ? ''
                    : ` · ${fill(T.scheduleDialog.lastResult, {
                        result: T.scheduleResults[schedule.lastResult],
                      })}`}
                </span>
              </span>
              <span className="button-row">
                <Badge tone={schedule.enabled ? 'accent' : 'neutral'}>
                  {schedule.enabled ? T.rightRail.enabled : T.rightRail.disabled}
                </Badge>
                <Button
                  variant="danger"
                  onClick={() => setPendingCancel(schedule)}
                  disabled={props.busy}
                >
                  {T.scheduleDialog.cancelTask}
                </Button>
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
