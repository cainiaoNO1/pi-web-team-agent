import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  abortChildSession,
  calibrateChildSession,
  ChildSessionBusyError,
  ensureNewChildSession,
  ensureSessionAlive,
  locateChildSessionFile,
  persistChildBindingWithRetry,
  resolveLivePiWebSession,
  readChildLastAssistantOutcome,
  renameMasterSession,
  sendChildPrompt,
  steerChildSession,
} from "../bridge/pi-web-bridge.ts";
import { getTeamCoordinator } from "../orchestrator/coordinator.ts";
import { discoverRoles } from "../roles/role-registry.ts";
import {
  countActiveChildren,
  DEFAULT_MAX_CONCURRENT_CHILDREN,
  DEFAULT_MAX_DISPATCH_COUNT,
  DEFAULT_MAX_REUSE_PER_CHILD,
  findChildInMaster,
  formatLedgerSnapshot,
  formatMasterSessionName,
  inspectChildJsonlFinalState,
  makeDispatchId,
  releaseChildSlot,
  reserveChildSlot,
  sanitizeShortTitle,
  type TeamChildBinding,
  type TeamChildRecord,
  type TeamMasterState,
} from "../state/session-state.ts";

/** 检测 chrome-devtools MCP 的单实例 profile 是否已被占用（子会话无法共享）。 */
function detectChromeMcpProfileInUse(): boolean {
  const profileDir = join(homedir(), ".cache", "chrome-devtools-mcp", "chrome-profile");
  return ["SingletonLock", "SingletonSocket", "SingletonCookie"].some((name) => {
    try {
      return existsSync(join(profileDir, name));
    } catch {
      return false;
    }
  });
}

export interface TeamToolsContextProvider {
  getMasterState: () => TeamMasterState | null;
  saveMasterState: (next: TeamMasterState) => void;
  refreshUI: (ctx: ExtensionContext, state: TeamMasterState | null) => void;
}

function textResult(text: string, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    details: details ?? {},
  };
}

function requireActiveMaster(
  provider: TeamToolsContextProvider,
): { state: TeamMasterState } | { errorText: string } {
  const state = provider.getMasterState();
  if (!state || !state.active) {
    return {
      errorText: "当前会话未处于 /team-agent 主会话模式，无法执行团队调度操作。",
    };
  }
  return { state };
}

export function registerTeamTools(
  pi: ExtensionAPI,
  provider: TeamToolsContextProvider,
): void {
  const coordinator = getTeamCoordinator();

  // 1. team_list_roles
  pi.registerTool({
    name: "team_list_roles",
    label: "列出团队角色",
    description:
      "实时读取 pi-web Agents 与 pi-subagents 配置，列出全部可调度角色、职责说明、工具权限边界及当前解析出的模型与思考强度。",
    parameters: Type.Object({
      includeDisabled: Type.Optional(
        Type.Boolean({ description: "是否包含 enabled=false 的角色，默认 false" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const check = requireActiveMaster(provider);
      if ("errorText" in check) return textResult(check.errorText);
      const { state } = check;

      const roles = discoverRoles({
        cwd: ctx.cwd,
        includeDisabled: Boolean(params.includeDisabled),
        masterModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
        masterThinking: pi.getThinkingLevel(),
        modelRegistry: ctx.modelRegistry,
      });

      const lines: string[] = [`共发现 ${roles.length} 个可用角色（实时解析结果）：`];
      for (const role of roles) {
        const toolSummary = role.toolPolicy.allowAllBuiltins
          ? "all-builtins"
          : (role.toolPolicy.allowedBuiltins.join(", ") || "none");
        const denyNote = role.toolPolicy.deniedTools.length > 0
          ? ` | deny=[${role.toolPolicy.deniedTools.join(", ")}]`
          : "";
        const mcpNote = role.toolPolicy.mcpEnabled ? " | mcp=on" : " | mcp=off";
        const warnNote = role.resolvedModel.warning ? ` | 警告: ${role.resolvedModel.warning}` : "";
        lines.push(
          `- **${role.name}** (${role.scope}${role.enabled ? "" : ", disabled"}): ${role.description}\n  model=\`${role.resolvedModel.spec}\` | thinking=\`${role.resolvedModel.thinking}\` (${role.resolvedModel.source}) | tools=[${toolSummary}]${denyNote}${mcpNote}${warnNote}`,
        );
      }

      lines.push("", formatLedgerSnapshot(state));
      return textResult(lines.join("\n"), { roleCount: roles.length });
    },
  });

  // 2. team_set_master_title
  pi.registerTool({
    name: "team_set_master_title",
    label: "设置主会话标题",
    description:
      "将当前主会话重命名为 `<组号>-<简短中文标题>`（仅作侧边栏展示，不影响真实 sessionId 主子绑定）。标题中的数字前缀会被自动剥离，避免与子会话编号 `<组号>-<序号>.` 混淆。",
    parameters: Type.Object({
      title: Type.String({ description: "简短中文标题（不含组号前缀），如“用户中心重构”" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const check = requireActiveMaster(provider);
      if ("errorText" in check) return textResult(check.errorText);
      const { state } = check;

      const fullName = formatMasterSessionName(state.groupNo, params.title);
      if (fullName === `${state.groupNo}-`) {
        return textResult("标题不能为空或纯数字，请提供简短中文标题。");
      }

      await renameMasterSession(state.masterSessionId, fullName, pi);
      state.masterTitle = fullName;
      provider.saveMasterState(state);
      coordinator.updateMasterStateSnapshot(state);
      provider.refreshUI(ctx, state);

      return textResult(
        `已将主会话重命名为 \`${fullName}\`。\n\n${formatLedgerSnapshot(state)}`,
        { masterTitle: fullName },
      );
    },
  });

  // 3. team_spawn
  pi.registerTool({
    name: "team_spawn",
    label: "新开工作区子会话",
    description:
      "在同一工作区真实新开一个可见子会话（自动命名 `<组号>-N.<标题>`，按角色自动配置模型、思考强度、角色指令与工具权限），并立即派发拆解后的提示词执行。",
    parameters: Type.Object({
      role: Type.String({ description: "目标角色名（如 backend、frontend、free-chore、scaffold、reviewer、scout、worker 等）" }),
      title: Type.String({ description: "子任务简短中文标题（不含序号前缀），如“后端接口开发”" }),
      prompt: Type.String({ description: "拆解给该子会话的完整执行提示词（含目标、文件/模块边界、验收与返回格式要求）" }),
      masterTitle: Type.Optional(
        Type.String({ description: "可选：若主会话尚未命名，可顺带传入简短中文标题一次性完成主会话命名" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const check = requireActiveMaster(provider);
      if ("errorText" in check) return textResult(check.errorText);
      const { state } = check;

      const cleanTitle = sanitizeShortTitle(params.title);
      if (!cleanTitle) {
        return textResult("子会话标题不能为空或纯数字，请提供简短中文标题。");
      }

      const cleanPrompt = params.prompt.trim();
      if (!cleanPrompt) {
        return textResult("派发给子会话的 prompt 不能为空。");
      }

      // 实时解析最新角色配置与模型/思考强度
      const roles = discoverRoles({
        cwd: ctx.cwd,
        includeDisabled: false,
        masterModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
        masterThinking: pi.getThinkingLevel(),
        modelRegistry: ctx.modelRegistry,
      });

      const roleName = params.role.trim();
      const matchedRole = roles.find((r) => r.name === roleName);
      if (!matchedRole) {
        const available = roles.map((r) => r.name).join(", ");
        return textResult(
          `未找到可用角色 \`${roleName}\`。当前可用角色：${available || "（无）"}。\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      // 步骤 1：`同步预占`并发槽位与序号。
      // 必须在任何 await 之前完成：所有并行 team_spawn 会在同一个事件循环内跑完这段同步逻辑，
      // 否则「先读 activeCount 再 await 创建」的竞态会让 5 个并行 spawn 突破 4 个上限（已实测复现）。
      const reserved = reserveChildSlot(state, {
        groupNo: state.groupNo,
        seq: state.nextSeq,
        title: cleanTitle,
        role: matchedRole.name,
      });
      if (!reserved) {
        const activeCount = countActiveChildren(state);
        return textResult(
          `[并发上限拦截] 当前主会话已有 ${activeCount} 个子会话占用并发名额（含创建中，上限 ${DEFAULT_MAX_CONCURRENT_CHILDREN}）。请先等待已有子会话完成收敛，或使用 team_control(action="abort") 中止冗余任务后再派发。\n\n${formatLedgerSnapshot(state)}`,
          { blocked: true, reason: "max_concurrent_children", activeCount },
        );
      }

      const seq = reserved.seq;
      const label = reserved.label;
      const sessionName = reserved.sessionName;

      // 若传入 masterTitle 且主会话尚未命名，顺带完成主会话命名（先同步占位，避免并行 spawn 重复改名）
      if (params.masterTitle && !state.masterTitle) {
        const fullMasterName = formatMasterSessionName(state.groupNo, params.masterTitle);
        if (fullMasterName !== `${state.groupNo}-`) {
          state.masterTitle = fullMasterName;
          provider.saveMasterState(state);
          coordinator.updateMasterStateSnapshot(state);
          await renameMasterSession(state.masterSessionId, fullMasterName, pi);
        }
      }

      const targetProvider = matchedRole.resolvedModel.provider || undefined;
      const targetModelId = matchedRole.resolvedModel.modelId || undefined;
      const targetThinking = matchedRole.resolvedModel.thinking || undefined;

      // 步骤 2：调用 POST /api/agent/new 创建空白受管会话（ensure_session，不锁死 toolNames）
      let ensured;
      try {
        ensured = await ensureNewChildSession({
          cwd: ctx.cwd,
          provider: targetProvider,
          modelId: targetModelId,
          thinkingLevel: targetThinking,
        });
      } catch (error) {
        // 释放预占槽位（序号不回收：并行场景下回收会导致重号）
        releaseChildSlot(state, reserved);
        provider.saveMasterState(state);
        coordinator.updateMasterStateSnapshot(state);
        provider.refreshUI(ctx, state);
        return textResult(
          `创建子会话 \`${sessionName}\` 失败：${error instanceof Error ? error.message : String(error)}\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      const childSessionId = ensured.sessionId;
      const now = Date.now();
      reserved.sessionId = childSessionId;
      reserved.createdAt = now;
      reserved.updatedAt = now;

      // 步骤 3：写入进程全局 child-bindings + 持久化 team-agent-child 条目
      const binding: TeamChildBinding = {
        version: 1,
        masterSessionId: state.masterSessionId,
        childSessionId,
        groupNo: state.groupNo,
        seq,
        label,
        title: cleanTitle,
        sessionName,
        role: matchedRole.name,
        roleSystemPrompt: matchedRole.systemPrompt,
        toolPolicy: matchedRole.toolPolicy,
        strictNoNesting: true,
        createdAt: now,
      };
      coordinator.setChildBinding(binding);
      // live 会话对象可能因跨 realm 暂时不可见，这里带重试；仍失败则由子会话 session_start 自愈补写。
      const bindingPersisted = await persistChildBindingWithRetry(childSessionId, binding, 2400, 400);
      if (!bindingPersisted) {
        console.error(
          `[pi-web-team-agent] 子会话 ${childSessionId} 的 team-agent-child 绑定未能通过 live 会话写入，`
          + "已交由子会话首次 session_start 自愈补写。",
        );
      }

      // 步骤 4：设置显示名称并二次校准模型与思考强度
      const calibration = await calibrateChildSession({
        sessionId: childSessionId,
        sessionName,
        provider: targetProvider,
        modelId: targetModelId,
        thinkingLevel: targetThinking,
        currentModel: ensured.model,
        currentThinking: ensured.thinkingLevel,
      });

      const dispatchId = makeDispatchId(childSessionId, 1);
      const record: TeamChildRecord = reserved;
      record.sessionId = childSessionId;
      record.masterSessionId = state.masterSessionId;
      record.model = calibration.appliedModel;
      record.thinking = calibration.appliedThinking;
      record.status = "running";
      record.dispatchCount = 1;
      record.activeDispatchId = dispatchId;
      record.lastTaskSummary = cleanPrompt.slice(0, 180);
      record.updatedAt = Date.now();

      provider.saveMasterState(state);
      coordinator.updateMasterStateSnapshot(state);
      provider.refreshUI(ctx, state);

      // 步骤 5：先挂监听，再发提示词
      const liveChild = resolveLivePiWebSession(childSessionId);
      coordinator.watchChildDispatch({
        masterSessionId: state.masterSessionId,
        childSessionId,
        dispatchId,
        sessionFile: liveChild?.sessionFile,
        liveSession: liveChild,
      });

      try {
        await sendChildPrompt(childSessionId, cleanPrompt);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        coordinator.unwatchChild(childSessionId);
        record.status = "failed";
        record.activeDispatchId = undefined;
        record.lastError = `首次派发提示词失败：${errMsg}`;
        record.updatedAt = Date.now();
        provider.saveMasterState(state);
        coordinator.updateMasterStateSnapshot(state);
        provider.refreshUI(ctx, state);
        return textResult(
          `子会话 \`${sessionName}\` 已创建（sessionId=\`${childSessionId}\`），但派发提示词失败：${errMsg}\n\n${formatLedgerSnapshot(state)}`,
          { childSessionId, status: "failed" },
        );
      }

      const warnings = [
        ...(matchedRole.resolvedModel.warning ? [matchedRole.resolvedModel.warning] : []),
        ...calibration.warnings,
        ...(matchedRole.toolPolicy.mcpEnabled && detectChromeMcpProfileInUse()
          ? ["主会话已占用 chrome-devtools MCP 的默认浏览器 profile，子会话无法复用同一实例；浏览器操作请留在主会话执行。"]
          : []),
      ];
      const warnBlock = warnings.length > 0 ? `\n- 注意事项：${warnings.join("；")}` : "";

      return textResult(
        [
          `已新开工作区子会话并启动执行：`,
          `- 会话名称：\`${sessionName}\`（sessionId=\`${childSessionId}\`）`,
          `- 角色 / 模型：\`${record.role}\` / \`${record.model}\`（thinking=\`${record.thinking}\`）`,
          `- 状态：\`running\`（完成后将自动回传结果并唤醒主会话）${warnBlock}`,
          "",
          formatLedgerSnapshot(state),
        ].join("\n"),
        {
          childSessionId,
          label,
          sessionName,
          role: record.role,
          model: record.model,
          thinking: record.thinking,
        },
      );
    },
  });

  // 4. team_reuse
  pi.registerTool({
    name: "team_reuse",
    label: "复用已有子会话",
    description:
      "选定当前主会话下某个已空闲/已完成的子会话，沿用其完整上下文追加派发新任务（仅限当前主会话归属的子会话，单子会话最多连续复用 5 次）。",
    parameters: Type.Object({
      target: Type.String({ description: "目标子会话的 sessionId 或当前组内展示序号（如 1-1、2-1）" }),
      prompt: Type.String({ description: "追加派发给该子会话的新指令" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const check = requireActiveMaster(provider);
      if ("errorText" in check) return textResult(check.errorText);
      const { state } = check;

      const child = findChildInMaster(state, params.target);
      if (!child) {
        return textResult(
          `在当前主会话台账中未找到子会话 \`${params.target}\`（禁止跨主会话访问）。\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      if (child.status === "creating" || child.status === "running") {
        return textResult(
          `子会话 \`${child.sessionName}\` 当前正处于 \`${child.status}\` 状态，无法并发重复派发；如需纠偏请使用 \`team_control(action="steer")\`。\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      // 并发上限护栏
      const activeCount = countActiveChildren(state);
      if (activeCount >= DEFAULT_MAX_CONCURRENT_CHILDREN) {
        return textResult(
          `[并发上限拦截] 当前主会话已有 ${activeCount} 个子会话占用并发名额（含创建中，上限 ${DEFAULT_MAX_CONCURRENT_CHILDREN}），请先等待收敛后再复用派发。\n\n${formatLedgerSnapshot(state)}`,
          { blocked: true, reason: "max_concurrent_children", activeCount },
        );
      }

      // 单子会话连续复用熔断护栏（最多连续 reuse 5 次 => dispatchCount <= 6）
      if (child.dispatchCount >= DEFAULT_MAX_DISPATCH_COUNT) {
        return textResult(
          `[复用次数熔断] 子会话 \`${child.sessionName}\` 已执行 ${child.dispatchCount} 轮（达到单子会话连续复用上限 ${DEFAULT_MAX_REUSE_PER_CHILD} 次）。为避免上下文过长或陷入死循环，请改用 \`team_spawn\` 新开干净子会话，或先向用户确认。\n\n${formatLedgerSnapshot(state)}`,
          { blocked: true, reason: "max_reuse_exceeded", dispatchCount: child.dispatchCount },
        );
      }

      const cleanPrompt = params.prompt.trim();
      if (!cleanPrompt) {
        return textResult("追加派发的 prompt 不能为空。");
      }

      // 同步预占运行态：若把状态变更放在 await 之后，并行 team_reuse 会同时通过并发上限检查。
      const previousStatus = child.status;
      const previousDispatchId = child.activeDispatchId;
      const previousTaskSummary = child.lastTaskSummary;
      const nextDispatchCount = child.dispatchCount + 1;
      const dispatchId = makeDispatchId(child.sessionId, nextDispatchCount);

      child.dispatchCount = nextDispatchCount;
      child.status = "running";
      child.activeDispatchId = dispatchId;
      child.lastError = undefined;
      child.lastTaskSummary = cleanPrompt.slice(0, 180);
      child.updatedAt = Date.now();

      provider.saveMasterState(state);
      coordinator.updateMasterStateSnapshot(state);
      provider.refreshUI(ctx, state);

      // 若空闲超过 10 分钟已被回收，先唤醒重新装载；失败则回滚预占状态
      let liveChild;
      try {
        liveChild = await ensureSessionAlive(child.sessionId);
      } catch (error) {
        child.dispatchCount = nextDispatchCount - 1;
        child.status = previousStatus;
        child.activeDispatchId = previousDispatchId;
        child.lastTaskSummary = previousTaskSummary;
        child.updatedAt = Date.now();
        provider.saveMasterState(state);
        coordinator.updateMasterStateSnapshot(state);
        provider.refreshUI(ctx, state);
        return textResult(
          `唤醒历史子会话 \`${child.sessionName}\` 失败：${error instanceof Error ? error.message : String(error)}\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      // 先重挂监听，再发提示词
      coordinator.watchChildDispatch({
        masterSessionId: state.masterSessionId,
        childSessionId: child.sessionId,
        dispatchId,
        sessionFile: liveChild?.sessionFile,
        liveSession: liveChild,
      });

      try {
        await sendChildPrompt(child.sessionId, cleanPrompt);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        coordinator.unwatchChild(child.sessionId);

        if (error instanceof ChildSessionBusyError) {
          // 子会话仍在收尾上一轮（状态同步有延迟）：回滚预占，不把健康子会话误标为 failed
          child.dispatchCount = nextDispatchCount - 1;
          child.status = previousStatus;
          child.activeDispatchId = previousDispatchId;
          child.lastTaskSummary = previousTaskSummary;
          child.updatedAt = Date.now();
          provider.saveMasterState(state);
          coordinator.updateMasterStateSnapshot(state);
          provider.refreshUI(ctx, state);
          return textResult(
            `子会话 \`${child.sessionName}\` 仍在收尾上一轮（完成状态同步有延迟），本次复用未生效，请等 5~10 秒后重试 \`team_reuse\`。\n\n${formatLedgerSnapshot(state)}`,
            { childSessionId: child.sessionId, retryable: true, reason: "child_busy" },
          );
        }

        child.status = "failed";
        child.activeDispatchId = undefined;
        child.lastError = `复用派发提示词失败：${errMsg}`;
        child.updatedAt = Date.now();
        provider.saveMasterState(state);
        coordinator.updateMasterStateSnapshot(state);
        provider.refreshUI(ctx, state);
        return textResult(
          `复用子会话 \`${child.sessionName}\` 发送提示词失败：${errMsg}\n\n${formatLedgerSnapshot(state)}`,
          { childSessionId: child.sessionId, status: "failed" },
        );
      }

      return textResult(
        [
          `已复用子会话 \`${child.sessionName}\`（sessionId=\`${child.sessionId}\`，第 ${child.dispatchCount} 轮），继续执行中。`,
          "",
          formatLedgerSnapshot(state),
        ].join("\n"),
        {
          childSessionId: child.sessionId,
          dispatchCount: child.dispatchCount,
        },
      );
    },
  });

  // 5. team_status
  pi.registerTool({
    name: "team_status",
    label: "查看团队子会话状态",
    description:
      "查询当前主会话下全部或指定子会话的实时状态、角色、模型、轮次与最新输出内容。",
    parameters: Type.Object({
      target: Type.Optional(
        Type.String({ description: "可选：指定子会话的 sessionId 或展示序号（如 1-1）；不传则返回全部台账" }),
      ),
      includeFullOutput: Type.Optional(
        Type.Boolean({ description: "指定 target 时是否返回未截断的完整最后一条助手回复，默认 false" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const check = requireActiveMaster(provider);
      if ("errorText" in check) return textResult(check.errorText);
      const { state } = check;

      if (!params.target) {
        const hint = params.includeFullOutput
          ? "（未指定 target，已忽略 includeFullOutput；需要某个子会话的完整输出请传 target）\n\n"
          : "";
        return textResult(`${hint}${formatLedgerSnapshot(state)}`, {
          total: state.children.length,
          running: countActiveChildren(state),
        });
      }

      const child = findChildInMaster(state, params.target);
      if (!child) {
        return textResult(
          `未找到子会话 \`${params.target}\`。\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      let outputText = child.lastResultSummary || "";
      if (params.includeFullOutput) {
        const outcome = await readChildLastAssistantOutcome(child.sessionId);
        if (outcome.text) {
          outputText = outcome.text;
        } else {
          const file = locateChildSessionFile(ctx.sessionManager.getSessionDir(), child.sessionId);
          const inspected = inspectChildJsonlFinalState(file);
          if (inspected.text) outputText = inspected.text;
        }
      }

      const lines: string[] = [
        `### 子会话详情：${child.sessionName}`,
        `- **sessionId**：\`${child.sessionId}\``,
        `- **状态**：\`${child.status}\` | **角色**：\`${child.role}\` | **模型**：\`${child.model}\` (${child.thinking})`,
        `- **派发轮次**：第 ${child.dispatchCount} 轮`,
        `- **最近任务摘要**：${child.lastTaskSummary}`,
      ];
      if (child.lastError) {
        lines.push(`- **最近错误/中止原因**：${child.lastError}`);
      }
      if (outputText) {
        lines.push(`- **最近输出**：\n\n${outputText}`);
      } else {
        lines.push("- **最近输出**：（暂无助手输出）");
      }
      lines.push("", formatLedgerSnapshot(state));

      return textResult(lines.join("\n"), {
        childSessionId: child.sessionId,
        status: child.status,
      });
    },
  });

  // 6. team_control
  pi.registerTool({
    name: "team_control",
    label: "控制运行中子会话",
    description:
      "向正在运行中的指定子会话发送引导纠偏指令（steer），或强行中止不再需要/卡死的子会话（abort）。",
    parameters: Type.Object({
      target: Type.String({ description: "目标子会话的 sessionId 或展示序号（如 1-1）" }),
      action: StringEnum(["steer", "abort"] as const, {
        description: "控制动作：steer=追加运行中引导纠偏，abort=中止子会话",
      }),
      message: Type.Optional(
        Type.String({ description: "当 action='steer' 时必填的纠偏指令；action='abort' 时可选填中止原因" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const check = requireActiveMaster(provider);
      if ("errorText" in check) return textResult(check.errorText);
      const { state } = check;

      const child = findChildInMaster(state, params.target);
      if (!child) {
        return textResult(
          `在当前主会话台账中未找到子会话 \`${params.target}\`。\n\n${formatLedgerSnapshot(state)}`,
        );
      }

      if (params.action === "steer") {
        const msg = params.message?.trim();
        if (!msg) {
          return textResult("action='steer' 时必须提供非空的 message 参数。");
        }
        if (child.status === "creating") {
          return textResult(
            `子会话 \`${child.sessionName}\` 仍在创建中（预占槽位），请等它就绪（状态变为 running）后再 steer。\n\n${formatLedgerSnapshot(state)}`,
          );
        }
        if (child.status !== "running") {
          return textResult(
            `子会话 \`${child.sessionName}\` 当前状态为 \`${child.status}\`，不在运行中；如需继续派发请使用 \`team_reuse\`。\n\n${formatLedgerSnapshot(state)}`,
          );
        }
        await steerChildSession(child.sessionId, msg);
        return textResult(
          `已向运行中子会话 \`${child.sessionName}\` 发送引导纠偏指令。\n\n${formatLedgerSnapshot(state)}`,
          { childSessionId: child.sessionId, action: "steer" },
        );
      }

      // abort
      try {
        await abortChildSession(child.sessionId);
      } catch {
        // 即使远端已空闲或已退出，依然清理本地运行态与 activeDispatchId
      }
      coordinator.markChildManuallyAborted({
        masterSessionId: state.masterSessionId,
        childSessionId: child.sessionId,
        reason: params.message?.trim() || "主会话已手动中止该子会话",
      });

      return textResult(
        `已中止子会话 \`${child.sessionName}\`（sessionId=\`${child.sessionId}\`）并释放并发名额。\n\n${formatLedgerSnapshot(state)}`,
        { childSessionId: child.sessionId, action: "abort" },
      );
    },
  });
}
