import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTeamCoordinator } from "./orchestrator/coordinator.ts";
import {
  buildChildStaticRoleSection,
  buildMasterStaticOrchestratorSection,
  checkToolCallGuard,
  filterSelectedToolsForSession,
} from "./policy/guard.ts";
import {
  buildStaticRoleCatalogSnapshot,
  discoverRoles,
} from "./roles/role-registry.ts";
import {
  cloneMasterState,
  countActiveChildren,
  createInitialMasterState,
  HOST_BOOT_ID,
  MAX_PERSISTED_DELIVERED_IDS,
  reconstructStateFromBranch,
  TEAM_CHILD_ENTRY_TYPE,
  TEAM_STATE_ENTRY_TYPE,
  type SessionRoleKind,
  type TeamChildBinding,
  type TeamMasterState,
} from "./state/session-state.ts";
import { registerTeamTools } from "./tools/team-tools.ts";
import { updateSessionUI } from "./ui/status-widget.ts";

export default function piWebTeamAgentExtension(pi: ExtensionAPI) {
  const coordinator = getTeamCoordinator();

  let roleKind: SessionRoleKind = "normal";
  let masterState: TeamMasterState | null = null;
  let childBinding: TeamChildBinding | null = null;
  let currentSessionId: string | undefined;

  let lastPersistedSignature = "";

  const persistMasterState = (next: TeamMasterState): void => {
    // 关键：保持 masterState 的对象身份稳定。
    // 并行工具调用会各自持有 `state` 引用，如果这里改成 clone 并替换身份，
    // 先保存的一方会把另一方刚预占的子会话从台账里抹掉。
    if (masterState !== next) masterState = next;

    // 落地快照与状态对象分离：appendEntry 只写快照，不反向影响运行态。
    const snapshot = cloneMasterState(masterState);
    // 每次落盘都打上当前宿主进程的 bootId：只有 bootId 变化才代表宿主重启。
    snapshot.hostBootId = HOST_BOOT_ID;
    // deliveryId 只保留最近一批，避免快照随时间无限膨胀。
    if (snapshot.deliveredIds.length > MAX_PERSISTED_DELIVERED_IDS) {
      snapshot.deliveredIds = snapshot.deliveredIds.slice(-MAX_PERSISTED_DELIVERED_IDS);
    }
    // 同一状态会被多个完成事件重复触发落盘：内容未变就跳过 appendEntry。
    // 实测 20 条快照占主会话 .jsonl 的 22%，其中相当一部分是完全重复写入。
    const signature = JSON.stringify(snapshot);
    if (signature !== lastPersistedSignature) {
      lastPersistedSignature = signature;
      pi.appendEntry(TEAM_STATE_ENTRY_TYPE, snapshot);
    }
    coordinator.updateMasterStateSnapshot(masterState);
  };

  const syncActiveTools = (): void => {
    const active = pi.getActiveTools();
    const allTools = pi.getAllTools();
    const next = filterSelectedToolsForSession({
      roleKind,
      selectedTools: active,
      allTools,
      childBinding,
    });
    const changed =
      next.length !== active.length
      || next.some((name, index) => name !== active[index]);
    if (changed) {
      pi.setActiveTools(next);
    }
  };

  const refreshUI = (ctx: ExtensionContext, stateOverride?: TeamMasterState | null): void => {
    const effectiveMaster = stateOverride !== undefined ? stateOverride : masterState;
    updateSessionUI({
      ctx,
      roleKind,
      masterState: effectiveMaster,
      childBinding,
    });
  };

  const bindMasterToCoordinator = (ctx: ExtensionContext): void => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId || !masterState) return;
    coordinator.registerMasterRuntime({
      masterSessionId: sessionId,
      cwd: ctx.cwd,
      sessionDir: ctx.sessionManager.getSessionDir(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      pi,
      ctx,
      getState: () => masterState,
      saveState: persistMasterState,
      refreshUI: (runtimeCtx, nextState) => refreshUI(runtimeCtx, nextState),
    });
  };

  const restoreSessionState = async (ctx: ExtensionContext): Promise<void> => {
    const previousSessionId = currentSessionId;
    const sessionId = ctx.sessionManager.getSessionId();
    currentSessionId = sessionId;

    if (previousSessionId && previousSessionId !== sessionId) {
      coordinator.unregisterMasterRuntime(previousSessionId, pi);
    }

    const liveChild = sessionId ? coordinator.getChildBinding(sessionId) ?? null : null;
    const branch = ctx.sessionManager.getBranch();
    const reconstructed = reconstructStateFromBranch(branch, liveChild);

    roleKind = reconstructed.kind;
    masterState = reconstructed.masterState;
    childBinding = reconstructed.childBinding;

    if (roleKind === "team_child" && childBinding) {
      coordinator.setChildBinding(childBinding);
      // 自愈：子会话首次启动时若分支里还没有绑定条目（spawn 时 live 会话对象不可用），
      // 由子会话自己的扩展实例补写，保证刷新/重启后角色与工具约束不丢失。
      const persisted = branch.some(
        (entry) => entry.type === "custom" && entry.customType === TEAM_CHILD_ENTRY_TYPE,
      );
      if (!persisted) {
        pi.appendEntry(TEAM_CHILD_ENTRY_TYPE, childBinding);
      }
    }

    if (masterState) {
      // 修正因分支复制或迁移可能造成的 sessionId/cwd 偏差
      if (sessionId && masterState.masterSessionId !== sessionId) {
        masterState.masterSessionId = sessionId;
      }
      if (!masterState.cwd) {
        masterState.cwd = ctx.cwd;
      }
      coordinator.reserveWorkspaceGroupNo(masterState.cwd, masterState.groupNo);
      bindMasterToCoordinator(ctx);
    }

    syncActiveTools();
    refreshUI(ctx);

    if (roleKind === "team_master" && masterState?.active && sessionId) {
      await coordinator.reconcileMasterChildrenOnRestore(sessionId);
    }
  };

  // 注册 6 个工作区调度工具（normal/team_child 模式下由 guard 自动隐藏与拦截）
  registerTeamTools(pi, {
    getMasterState: () => masterState,
    saveMasterState: persistMasterState,
    refreshUI: (ctx, nextState) => refreshUI(ctx, nextState),
  });

  // 注册 /team-agent 开关命令
  pi.registerCommand("team-agent", {
    description: "切换当前会话的 Team Agent 工作区多会话协作模式（开/关）",
    handler: async (_args, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();

      // 1. 子会话严格禁止嵌套激活
      if (roleKind === "team_child" || (sessionId && coordinator.getChildBinding(sessionId))) {
        ctx.ui.notify(
          "当前会话为 Team Agent 子会话，严格禁止嵌套开启调度模式。",
          "warning",
        );
        return;
      }

      // 2. 当前处于 team_master -> 切回普通模式
      if (roleKind === "team_master" && masterState?.active) {
        masterState.active = false;
        roleKind = "normal";
        persistMasterState(masterState);
        syncActiveTools();
        refreshUI(ctx);

        const activeChildren = countActiveChildren(masterState);
        if (activeChildren > 0) {
          ctx.ui.notify(
            `已切换回普通模式（组#${masterState.groupNo}）。注意：当前仍有 ${activeChildren} 个子会话在后台运行，可随时再次输入 /team-agent 恢复调度。`,
            "warning",
          );
        } else {
          ctx.ui.notify("已切换回普通模式，后续对话按普通单会话处理。", "info");
        }
        return;
      }

      // 3. 当前处于 normal -> 激活为 team_master
      if (!sessionId) {
        ctx.ui.notify("无法获取当前会话 ID，请重试。", "error");
        return;
      }

      if (masterState) {
        // 复用原主会话已锁定的 groupNo 与 staticRolesSnapshot，不破坏 Prompt Cache
        masterState.active = true;
        masterState.masterSessionId = sessionId;
        masterState.cwd = ctx.cwd;
        if (!masterState.staticRolesSnapshot) {
          const roles = discoverRoles({ cwd: ctx.cwd });
          masterState.staticRolesSnapshot = buildStaticRoleCatalogSnapshot(roles);
        }
      } else {
        const groupNo = coordinator.allocateGroupNo(ctx.cwd, ctx.sessionManager.getSessionDir());
        const roles = discoverRoles({ cwd: ctx.cwd });
        masterState = createInitialMasterState({
          masterSessionId: sessionId,
          cwd: ctx.cwd,
          groupNo,
          staticRolesSnapshot: buildStaticRoleCatalogSnapshot(roles),
        });
      }

      roleKind = "team_master";
      persistMasterState(masterState);
      bindMasterToCoordinator(ctx);
      syncActiveTools();
      refreshUI(ctx);

      const roleNames = (masterState.staticRolesSnapshot ?? []).map((r) => r.name).join(", ");
      ctx.ui.notify(
        `已开启 Team Agent 模式（工作区组#${masterState.groupNo}）。可用角色：${roleNames || "默认角色"}。直接发送任务即可自动拆解并创建工作区可见子会话；再次输入 /team-agent 可切回普通模式。`,
        "info",
      );
    },
  });

  // 生命周期钩子
  pi.on("session_start", async (_event, ctx) => {
    await restoreSessionState(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    await restoreSessionState(ctx);
  });

  pi.on("session_shutdown", () => {
    if (currentSessionId) {
      coordinator.unregisterMasterRuntime(currentSessionId, pi);
    }
  });

  // Prompt Cache 友好的静态 sections 注入 + 工具 loadout 最终裁剪
  pi.on("before_agent_start", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (roleKind === "normal" && sessionId) {
      const lateBinding = coordinator.getChildBinding(sessionId);
      if (lateBinding) {
        roleKind = "team_child";
        childBinding = lateBinding;
      }
    }

    const allTools = pi.getAllTools();
    const currentSelected = event.systemPromptOptions.selectedTools ?? pi.getActiveTools();
    event.systemPromptOptions.selectedTools = filterSelectedToolsForSession({
      roleKind,
      selectedTools: currentSelected,
      allTools,
      childBinding,
    });

    if (roleKind === "team_master" && masterState?.active) {
      if (!masterState.staticRolesSnapshot) {
        const roles = discoverRoles({ cwd: ctx.cwd });
        masterState.staticRolesSnapshot = buildStaticRoleCatalogSnapshot(roles);
        persistMasterState(masterState);
      }
      event.systemPromptOptions.sections.team_agent_orchestrator =
        buildMasterStaticOrchestratorSection({
          groupNo: masterState.groupNo,
          staticRolesSnapshot: masterState.staticRolesSnapshot,
        });
      delete event.systemPromptOptions.sections.team_agent_role;
      // 清除可能由 pi-subagents 注入的冲突广告段
      delete event.systemPromptOptions.sections.advertised_subagents;
      delete event.systemPromptOptions.sections.active_subagents;
    } else if (roleKind === "team_child" && childBinding) {
      event.systemPromptOptions.sections.team_agent_role =
        buildChildStaticRoleSection(childBinding);
      delete event.systemPromptOptions.sections.team_agent_orchestrator;
      delete event.systemPromptOptions.sections.advertised_subagents;
      delete event.systemPromptOptions.sections.active_subagents;
    } else {
      delete event.systemPromptOptions.sections.team_agent_orchestrator;
      delete event.systemPromptOptions.sections.team_agent_role;
    }
  });

  // 运行期硬拦截兜底（不受扩展加载顺序影响）
  pi.on("tool_call", (event) => {
    return checkToolCallGuard({
      roleKind,
      toolName: event.toolName,
      allTools: pi.getAllTools(),
      childBinding,
    });
  });

  pi.on("agent_end", (_event, ctx) => {
    if (roleKind === "team_master" && masterState) {
      refreshUI(ctx);
    }
  });
}
