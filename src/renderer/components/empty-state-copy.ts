import type { EmptyStateKind } from '../brand-logo.js';

/** Actionable copy paired with each T02 empty-state illustration. */
export type EmptyStateCopy = {
  title: string;
  body: string;
  actionLabel: string;
};

export const EMPTY_STATE_COPY: Record<EmptyStateKind, EmptyStateCopy> = {
  sessions: {
    title: '还没有会话',
    body: '说出意图，开始第一步：在输入框描述目标，代理会在授权范围内执行。',
    actionLabel: '新建会话',
  },
  work: {
    title: '还没有工作区',
    body: '选择工作区，只在授权范围内读写；代理会在这里整理文件与执行结果。',
    actionLabel: '选择工作区',
  },
  assets: {
    title: '资产库为空',
    body: '完成运行后沉淀可复用资产；通过验证的候选可以在这里查看。',
    actionLabel: '查看资产库',
  },
  schedule: {
    title: '暂无定时任务',
    body: '把稳定的工作流安排为日程，按计划自动复用已授权的步骤。',
    actionLabel: '新建日程',
  },
  evidence: {
    title: '还没有证据',
    body: '运行一次，收集可审查的证据；每次断言与操作都会留下记录。',
    actionLabel: '查看证据',
  },
  logs: {
    title: '还没有日志',
    body: '运行一次，这里会记录执行日志；按会话和时间定位问题。',
    actionLabel: '刷新日志',
  },
};
