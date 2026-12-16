/**
 * 首版渲染层里已经存在的裸文案基线（`test/renderer/i18n-dictionary.test.ts`）。
 *
 * 这些是演示数据、aria 标签与少量早期组件文案：它们绕过了 `zh-CN.ts` 字典。
 * 测试对清单内的条目豁免，任何**新增**的裸中文 / 裸英文都会失败。清理一条就从这里删一条。
 */
export const RAW_TEXT_BASELINE: readonly string[] = [
  'App.tsx|attribute|会话与 Workflow',
  'App.tsx|jsx-text|Weekly Boss · 讨伐',
  'App.tsx|jsx-text|stale',
  'App.tsx|jsx-text|弈',
  'App.tsx|jsx-text|每日委托 · 标准流程',
  'App.tsx|string|用户拒绝',
  'components/CandidateCard.tsx|jsx-text|无变更项',
  'components/CandidateCard.tsx|string|帧不可用',
  'components/CandidateCard.tsx|template|帧 \u0024{…}',
  'components/Composer.tsx|attribute|模式切换',
  'components/Composer.tsx|jsx-text|Ctrl+Shift+S',
  'components/Conversation.tsx|jsx-text|模型理由：',
  'components/Conversation.tsx|string|第 {n} 轮',
  'components/RunCard.tsx|attribute|七步进度',
  'components/RunCard.tsx|attribute|诊断导出在 CLI 执行',
  'components/RunCard.tsx|attribute|运行卡更多',
  'components/RunCard.tsx|jsx-text|· 当前帧',
  'components/RunCard.tsx|jsx-text|已发送输入',
  'components/RunCard.tsx|jsx-text|报告',
  'main.tsx|string|缺少挂载点 #root',
];
