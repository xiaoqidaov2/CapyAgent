import type { AgentAction } from '../../contracts/model.js';
import type { RunEvent } from '../../contracts/run.js';

/**
 * 动作描述（设计规范 §5.3「动作摘要」）：把结构化动作翻成一句中文，并保留锚点说明。
 *
 * 危险动作确认卡只拿到 `authId`，而动作摘要在前一条 `decision.ready` 上；这里按 `stepId`
 * 缓存描述，卡片按步骤取。不参与状态机，只影响文案。
 */
export type ActionDescriptor = {
  stepId: string;
  kind: AgentAction['kind'];
  /** 例：点击「购买」、按键 W × 2、等待条件成立 */
  label: string;
  /** 例：锚点：OCR「购买」· 区域 10%,20% 30%×10% */
  anchor: string;
};

function regionText(region: { x: number; y: number; width: number; height: number }): string {
  const pct = (value: number): string => `${Math.round(value * 100)}%`;
  return `${pct(region.x)},${pct(region.y)} ${pct(region.width)}×${pct(region.height)}`;
}

function anchorOf(action: AgentAction): string {
  switch (action.kind) {
    case 'tap':
      switch (action.target.strategy) {
        case 'ocr':
          return `锚点：OCR「${action.target.text}」· 区域 ${regionText(action.target.region)}`;
        case 'template':
          return `锚点：模板 ${action.target.templateId} · 区域 ${regionText(action.target.region)}`;
        case 'normalized':
          return `锚点：归一化坐标 (${action.target.x.toFixed(2)}, ${action.target.y.toFixed(2)})`;
        case 'fixed':
          return `锚点：固定坐标 (${action.target.x.toFixed(2)}, ${action.target.y.toFixed(2)}) · 已审查`;
      }
      return '锚点：—';
    case 'key':
      return `输入：按键 ${action.keys.join(' + ')}`;
    case 'hold':
      return `输入：长按 ${action.key} ${action.durationMs}ms`;
    case 'move':
      return `输入：相对移动 (${action.dx}, ${action.dy})`;
    case 'wheel':
      return `输入：滚轮 (${action.dx ?? 0}, ${action.dy ?? 0})`;
    case 'drag':
      return '输入：拖动目标';
    case 'chord':
      return `输入：组合键 ${action.keys.join(' + ')}`;
    case 'acquireWindow':
      return '输入：发现并认领窗口';
    case 'discoverTargets':
      return '输入：发现可用目标';
    case 'observe':
      return `输入：观察租约 ${action.leaseId}`;
    case 'switchWindow':
      return `输入：切换窗口 ${action.targetId}`;
    case 'releaseWindow':
      return `输入：释放租约 ${action.leaseId}`;
    case 'wait':
      return `输入：等待 ${action.until.length} 条断言成立`;
    case 'queryState':
      return '输入：只读查询状态账本';
    case 'screenshot':
      return '输入：截取当前画面';
    case 'fetchEvidence':
      return `输入：取证 ${action.refs.length} 条`;
    case 'done':
      return '输入：无（结束运行）';
    // 通用执行层（TRD §5.13）：作用于整台电脑，不是游戏窗口
    case 'launchApp':
      return `输入：启动 ${action.executable}`;
    case 'shell':
      return '输入：执行命令';
    case 'readFile':
      return `输入：读文件 ${action.path}`;
    case 'writeFile':
      return `输入：写文件 ${action.path}`;
    case 'applyPatch':
      return `输入：补丁 ${action.path}`;
    case 'deletePath':
      return `输入：删除 ${action.path}`;
    case 'movePath':
      return `输入：移动 ${action.from} -> ${action.to}`;
    case 'makeDir':
      return `输入：新建目录 ${action.path}`;
    case 'searchFiles':
      return `输入：搜索 ${action.path}`;
    case 'listDir':
      return `输入：列目录 ${action.path}`;
    case 'osClick':
      return `输入：系统点击 (${action.x}, ${action.y})`;
    case 'osKey':
      return `输入：系统按键 ${action.keys.join(' + ')}`;
    case 'clipboardRead':
      return '输入：读剪贴板';
    case 'clipboardWrite':
      return '输入：写剪贴板';
    case 'buildTool':
      return `输入：构建工具 ${action.spec.id} v${action.spec.version}`;
    case 'verifyTool':
      return `输入：验证工具 ${action.id} v${action.version}`;
    case 'runTool':
      return `输入：运行工具 ${action.id} v${action.version}`;
    case 'rollbackTool':
      return `输入：回滚工具 ${action.id} v${action.version}`;
    case 'spawnAgent':
      return `输入：分派子代理 ${action.role}`;
    case 'joinAgent':
      return `输入：等待子代理 ${action.agentId}`;
    case 'cancelAgent':
      return `输入：取消子代理 ${action.agentId}`;
    case 'invokePlugin':
      return `输入：调用插件 ${action.toolId}`;
  }
}

export function describeAction(action: AgentAction, stepId: string): ActionDescriptor {
  let label: string;
  switch (action.kind) {
    case 'tap':
      label = action.target.strategy === 'ocr' ? `点击「${action.target.text}」` : '点击目标锚点';
      break;
    case 'key':
      label = `按键 ${action.keys.join(' + ')}`;
      break;
    case 'hold':
      label = `长按 ${action.key}`;
      break;
    case 'move':
      label = '移动鼠标';
      break;
    case 'wheel':
      label = '滚轮滚动';
      break;
    case 'drag':
      label = '拖动目标';
      break;
    case 'chord':
      label = `组合键 ${action.keys.join(' + ')}`;
      break;
    case 'acquireWindow':
      label = '发现并认领窗口';
      break;
    case 'discoverTargets':
      label = '发现目标';
      break;
    case 'observe':
      label = '观察窗口';
      break;
    case 'switchWindow':
      label = '切换窗口';
      break;
    case 'releaseWindow':
      label = '释放窗口';
      break;
    case 'wait':
      label = '等待条件成立';
      break;
    case 'queryState':
      label = '查询状态';
      break;
    case 'screenshot':
      label = '截图';
      break;
    case 'fetchEvidence':
      label = '取证';
      break;
    case 'done':
      label = '结束运行';
      break;
    case 'launchApp':
      label = `启动程序 ${action.executable}`;
      break;
    case 'shell':
      label = '执行命令';
      break;
    case 'readFile':
      label = '读文件';
      break;
    case 'writeFile':
      label = '写文件';
      break;
    case 'applyPatch':
      label = '修改文件';
      break;
    case 'deletePath':
      label = '删除文件';
      break;
    case 'movePath':
      label = '移动文件';
      break;
    case 'makeDir':
      label = '新建目录';
      break;
    case 'searchFiles':
      label = '搜索文件';
      break;
    case 'listDir':
      label = '列目录';
      break;
    case 'osClick':
      label = '系统点击';
      break;
    case 'osKey':
      label = '系统按键';
      break;
    case 'clipboardRead':
      label = '读剪贴板';
      break;
    case 'clipboardWrite':
      label = '写剪贴板';
      break;
    case 'buildTool':
      label = '构建工具';
      break;
    case 'verifyTool':
      label = '验证工具';
      break;
    case 'runTool':
      label = '运行工具';
      break;
    case 'rollbackTool':
      label = '回滚工具';
      break;
    case 'spawnAgent':
      label = '分派子代理';
      break;
    case 'joinAgent':
      label = '等待子代理';
      break;
    case 'cancelAgent':
      label = '取消子代理';
      break;
    case 'invokePlugin':
      label = '调用插件';
      break;
  }
  return { stepId, kind: action.kind, label, anchor: anchorOf(action) };
}

/** 只对 `decision.ready` 记录描述；其余事件原样返回同一个 Map。 */
export function recordActionLabel(
  labels: Readonly<Record<string, ActionDescriptor>>,
  event: RunEvent,
): Readonly<Record<string, ActionDescriptor>> {
  if (event.type !== 'decision.ready') return labels;
  return { ...labels, [event.stepId]: describeAction(event.action, event.stepId) };
}
