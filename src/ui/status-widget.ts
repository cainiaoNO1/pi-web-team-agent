import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  countActiveChildren,
  type SessionRoleKind,
  type TeamChildBinding,
  type TeamMasterState,
} from "../state/session-state.ts";

export const TEAM_STATUS_KEY = "team-agent";
export const TEAM_WIDGET_KEY = "team-agent-board";
const MAX_BOARD_LINE_WIDTH = 92;

function clipLine(text: string, maxWidth = MAX_BOARD_LINE_WIDTH): string {
  if (text.length <= maxWidth) return text;
  return `${text.slice(0, maxWidth - 1)}…`;
}

function shortModelName(model: string): string {
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

function statusBadge(status: string): string {
  switch (status) {
    case "creating":
      return "创建中";
    case "running":
      return "运行中";
    case "completed_idle":
      return "已完成";
    case "failed":
      return "失败";
    case "stopped":
      return "已中止";
    default:
      return status;
  }
}

export function renderTeamBoardLines(state: TeamMasterState): string[] {
  const running = countActiveChildren(state);
  const completed = state.children.filter((c) => c.status === "completed_idle").length;
  const failed = state.children.filter((c) => c.status === "failed").length;
  const stopped = state.children.filter((c) => c.status === "stopped").length;

  const headerTitle = state.masterTitle || `${state.groupNo}-待命名任务`;
  const lines: string[] = [
    clipLine(
      `Team Agent · ${headerTitle}  |  运行 ${running} · 完成 ${completed} · 失败 ${failed} · 中止 ${stopped}`,
    ),
  ];

  if (state.children.length === 0) {
    lines.push("  (尚未派发子会话 — 提交任务后主会话将自动拆分并创建工作区子会话)");
    return lines;
  }

  for (const child of state.children) {
    const round = child.dispatchCount > 1 ? ` #${child.dispatchCount}` : "";
    const modelText = child.model ? `${shortModelName(child.model)}/${child.thinking}` : "待分配";
    const row = `  ${child.sessionName}  [${statusBadge(child.status)} | ${child.role} | ${modelText}${round}]`;
    lines.push(clipLine(row));
  }

  return lines;
}

export function updateSessionUI(params: {
  ctx: ExtensionContext;
  roleKind: SessionRoleKind;
  masterState: TeamMasterState | null;
  childBinding: TeamChildBinding | null;
}): void {
  const { ctx, roleKind, masterState, childBinding } = params;
  if (!ctx.hasUI) return;

  if (roleKind === "team_child" && childBinding) {
    ctx.ui.setStatus(
      TEAM_STATUS_KEY,
      `Team 子会话 ${childBinding.label} · 角色 ${childBinding.role} · 组#${childBinding.groupNo}`,
    );
    ctx.ui.setWidget(TEAM_WIDGET_KEY, undefined);
    return;
  }

  if (roleKind === "team_master" && masterState?.active) {
    const running = countActiveChildren(masterState);
    const completed = masterState.children.filter((c) => c.status === "completed_idle").length;
    const statusText = masterState.children.length === 0
      ? `Team Agent · 组#${masterState.groupNo} 待接收任务`
      : `Team Agent · 组#${masterState.groupNo} · 运行 ${running} / 完成 ${completed}`;
    ctx.ui.setStatus(TEAM_STATUS_KEY, statusText);
    ctx.ui.setWidget(TEAM_WIDGET_KEY, renderTeamBoardLines(masterState), {
      placement: "aboveEditor",
    });
    return;
  }

  // normal 模式：清除看板与状态（若仍有残留运行子会话可保留轻量提醒）
  const activeCount = masterState ? countActiveChildren(masterState) : 0;
  if (activeCount > 0) {
    ctx.ui.setStatus(TEAM_STATUS_KEY, `Team Agent 已暂停 · 仍有 ${activeCount} 个子会话运行中`);
  } else {
    ctx.ui.setStatus(TEAM_STATUS_KEY, undefined);
  }
  ctx.ui.setWidget(TEAM_WIDGET_KEY, undefined);
}
