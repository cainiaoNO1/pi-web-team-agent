import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { isBuiltinToolName } from "../roles/role-registry.ts";
import type {
  RoleToolPolicy,
  SessionRoleKind,
  StaticRoleCatalogItem,
  TeamChildBinding,
} from "../state/session-state.ts";

export const TEAM_TOOL_NAMES = [
  "team_list_roles",
  "team_set_master_title",
  "team_spawn",
  "team_reuse",
  "team_status",
  "team_control",
] as const;

export const DELEGATION_BLOCKED_TOOL_NAMES = [
  "subagent",
  "subagents_enable",
  "bg_wait",
  "subagent_supervisor",
  "contact_supervisor",
  "Agent",
  "get_subagent_result",
  "steer_subagent",
] as const;

const TEAM_TOOL_SET = new Set<string>(TEAM_TOOL_NAMES);
const DELEGATION_BLOCKED_SET = new Set<string>(DELEGATION_BLOCKED_TOOL_NAMES);

export function isTeamToolName(name: string): boolean {
  return TEAM_TOOL_SET.has(name);
}

export function isDelegationBlockedToolName(name: string): boolean {
  return DELEGATION_BLOCKED_SET.has(name);
}

export function isMcpToolName(name: string): boolean {
  return (
    name.startsWith("mcp__")
    || name === "list_mcp_resources"
    || name === "list_mcp_resource_templates"
    || name === "read_mcp_resource"
  );
}

function matchesToolPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true;
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return name.startsWith(prefix);
  }
  return false;
}

function matchesExtensionSelector(toolInfo: ToolInfo | undefined, selector: string): boolean {
  const normalized = selector.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === "*") return true;
  if (!toolInfo) return false;

  const source = toolInfo.sourceInfo?.source?.toLowerCase() ?? "";
  const path = toolInfo.sourceInfo?.path?.replaceAll("\\", "/").toLowerCase() ?? "";
  const name = toolInfo.name.toLowerCase();

  if (name === normalized || name.startsWith(`${normalized}/`)) return true;
  if (source && (source === normalized || source.endsWith(`/${normalized}`) || source.includes(normalized))) {
    return true;
  }
  if (path && (path.includes(`/${normalized}/`) || path.endsWith(`/${normalized}.ts`) || path.endsWith(`/${normalized}.js`))) {
    return true;
  }
  return false;
}

export function evaluateChildToolAccess(params: {
  toolName: string;
  policy: RoleToolPolicy;
  toolInfo?: ToolInfo;
}): { allowed: boolean; reason?: string } {
  const { toolName, policy, toolInfo } = params;

  // 1. 严格防嵌套：子会话永久禁用 team_* 及所有子代理调度工具
  if (isTeamToolName(toolName)) {
    return { allowed: false, reason: "Team Agent 子会话禁止使用工作区团队调度工具（严格防嵌套）" };
  }
  if (isDelegationBlockedToolName(toolName)) {
    return { allowed: false, reason: "Team Agent 子会话严格禁止递归调度子代理（防嵌套）" };
  }

  // 2. 显式禁用名单（excludeTools / disallowed_tools / disallowedTools）
  if (policy.deniedTools.some((pattern) => matchesToolPattern(toolName, pattern))) {
    return { allowed: false, reason: `当前角色禁用工具 ${toolName}` };
  }

  // 3. codemode 策略闭环
  if (toolName === "codemode") {
    const explicitlyListed = policy.allowedBuiltins.includes("codemode");
    if (policy.codemodeMode === "off" && !explicitlyListed) {
      return { allowed: false, reason: "当前角色已关闭 codemode" };
    }
    return { allowed: true };
  }

  // 4. MCP 工具策略
  if (isMcpToolName(toolName)) {
    const explicitlyListed = policy.allowedBuiltins.some((pattern) => matchesToolPattern(toolName, pattern));
    if (policy.mcpEnabled || explicitlyListed) {
      return { allowed: true };
    }
    return { allowed: false, reason: `当前角色未开启 MCP，禁止调用 ${toolName}` };
  }

  // 5. 内建工具白名单检查
  if (isBuiltinToolName(toolName)) {
    if (policy.allowAllBuiltins) return { allowed: true };
    if (policy.allowedBuiltins.includes(toolName)) return { allowed: true };
    return {
      allowed: false,
      reason: `当前角色工具白名单未包含内建工具 ${toolName}（允许范围: ${policy.allowedBuiltins.join(", ") || "none"}）`,
    };
  }

  // 6. 扩展工具：先查 ext: 拒绝选择器，再查显式白名单或 loadExtensions 策略
  if (
    policy.deniedExtensionSelectors.length > 0
    && policy.deniedExtensionSelectors.some((sel) => matchesExtensionSelector(toolInfo, sel))
  ) {
    return { allowed: false, reason: `当前角色拒绝扩展工具 ${toolName}` };
  }

  if (policy.allowedBuiltins.some((pattern) => matchesToolPattern(toolName, pattern))) {
    return { allowed: true };
  }

  if (policy.allowedExtensionSelectors.length > 0) {
    if (policy.allowedExtensionSelectors.some((sel) => matchesExtensionSelector(toolInfo, sel))) {
      return { allowed: true };
    }
    return { allowed: false, reason: `扩展工具 ${toolName} 不在当前角色 ext: 允许范围内` };
  }

  if (policy.loadExtensions) {
    return { allowed: true };
  }

  return { allowed: false, reason: `当前角色未开启扩展工具访问（load_extensions=false），禁止调用 ${toolName}` };
}

export function filterSelectedToolsForSession(params: {
  roleKind: SessionRoleKind;
  selectedTools: readonly string[];
  allTools?: readonly ToolInfo[];
  childBinding?: TeamChildBinding | null;
}): string[] {
  const { roleKind, selectedTools, allTools, childBinding } = params;

  if (roleKind === "normal") {
    return selectedTools.filter((name) => !isTeamToolName(name));
  }

  if (roleKind === "team_master") {
    const filtered = selectedTools.filter((name) => !isDelegationBlockedToolName(name));
    for (const toolName of TEAM_TOOL_NAMES) {
      if (!filtered.includes(toolName)) {
        filtered.push(toolName);
      }
    }
    return filtered;
  }

  // team_child
  if (!childBinding) {
    return selectedTools.filter(
      (name) => !isTeamToolName(name) && !isDelegationBlockedToolName(name),
    );
  }

  const toolInfoMap = new Map<string, ToolInfo>();
  for (const info of allTools ?? []) {
    toolInfoMap.set(info.name, info);
  }

  return selectedTools.filter((name) =>
    evaluateChildToolAccess({
      toolName: name,
      policy: childBinding.toolPolicy,
      toolInfo: toolInfoMap.get(name),
    }).allowed,
  );
}

export function checkToolCallGuard(params: {
  roleKind: SessionRoleKind;
  toolName: string;
  allTools?: readonly ToolInfo[];
  childBinding?: TeamChildBinding | null;
}): { block: true; reason: string } | undefined {
  const { roleKind, toolName, allTools, childBinding } = params;

  if (roleKind === "normal") {
    if (isTeamToolName(toolName)) {
      return {
        block: true,
        reason: "当前会话处于普通模式，未开启 /team-agent，无法调用团队调度工具。",
      };
    }
    return undefined;
  }

  if (roleKind === "team_master") {
    if (isDelegationBlockedToolName(toolName)) {
      return {
        block: true,
        reason: "当前会话处于 /team-agent 工作区多会话模式，禁止调用原生隐式子代理工具；请改用 team_spawn / team_reuse / team_status / team_control。",
      };
    }
    return undefined;
  }

  // team_child
  if (!childBinding) {
    if (isTeamToolName(toolName) || isDelegationBlockedToolName(toolName)) {
      return {
        block: true,
        reason: "Team Agent 子会话严格禁止嵌套调度子代理。",
      };
    }
    return undefined;
  }

  const toolInfo = allTools?.find((t) => t.name === toolName);
  const verdict = evaluateChildToolAccess({
    toolName,
    policy: childBinding.toolPolicy,
    toolInfo,
  });
  if (!verdict.allowed) {
    return {
      block: true,
      reason: verdict.reason || `当前子会话角色 ${childBinding.role} 禁止调用工具 ${toolName}`,
    };
  }
  return undefined;
}

/**
 * 主会话静态系统区段（Prompt Cache 绝对稳定：只依赖 groupNo 与首次锁定的静态角色名录，绝不包含实时台账或易变配置）。
 */
export function buildMasterStaticOrchestratorSection(params: {
  groupNo: number;
  staticRolesSnapshot: readonly StaticRoleCatalogItem[];
}): string {
  const roleLines = params.staticRolesSnapshot.length > 0
    ? params.staticRolesSnapshot.map((r) => `- \`${r.name}\`：${r.description}`).join("\n")
    : "- （暂无预设角色，可调用 `team_list_roles` 查看最新可用角色）";

  return [
    `当前会话已开启 **Team Agent 工作区多会话调度模式**（显示组号 \`${params.groupNo}\`，主子关联由系统按真实 \`sessionId\` 严格维护）。`,
    "",
    "### 核心调度职责",
    "1. 你是本大任务的唯一调度与整合中心。收到复杂开发、排查或拆解需求时，优先拆分为明确的子任务，通过 `team_spawn` 在同一工作区创建可见子会话执行，而非亲自代劳全部实现。",
    "2. 只能使用工作区团队工具（`team_list_roles` / `team_set_master_title` / `team_spawn` / `team_reuse` / `team_status` / `team_control`），严禁调用其他隐式子代理工具。",
    "3. **命名规范（仅作界面分组展示）**：首次拆解时调用 `team_set_master_title`（或在首次 `team_spawn` 中传入 `masterTitle`）将主会话命名为 `" + `${params.groupNo}-<简短中文标题>\`；每个子会话由系统自动命名为 \`${params.groupNo}-N.<简短中文标题>\`，标题须简短清晰、体现具体子任务。`,
    "4. **并行与文件写隔离**：并行派发多个子会话时，必须明确划分各自负责的目录/文件边界；对同一文件或强耦合模块的写操作应串行安排或复用同一子会话（`team_reuse`），避免并发写冲突。",
    "5. **复用与收敛**：单个子会话适合沿用原上下文继续迭代时优先使用 `team_reuse`（单会话最多连续复用 5 次，超限或切换主题时请新开 `team_spawn`）；同时运行中的子会话上限为 4 个。",
    "6. **等待唤醒机制（无阻塞等待工具）**：派发子会话后，向用户简短列出已派发的子会话清单并**直接结束当前回合**。系统会在子会话完成时自动合批回传结果与全量实时台账并唤醒你，严禁空转或自行轮询。",
    "7. **实时模型与台账获取**：需查看各角色最新解析的模型、思考强度与工具边界时，请调用 `team_list_roles`；实时子会话状态见每次唤醒回执与工具返回值尾部附带的台账，或调用 `team_status` 查询。",
    "",
    "### 可用角色静态目录（角色名与职责快照）",
    roleLines,
  ].join("\n");
}

/**
 * 子会话静态角色区段（无动态字段，缓存稳定）。
 */
export function buildChildStaticRoleSection(binding: TeamChildBinding): string {
  const parts: string[] = [
    `你当前运行在 **Team Agent 工作区子会话** \`${binding.sessionName}\` 中，担任角色 \`${binding.role}\`（归属主会话 \`${binding.masterSessionId}\`）。`,
    "执行规则：",
    "- 聚焦主会话派发给你的具体子任务边界，不要越界修改无关模块。",
    "- 本子会话**严格禁止嵌套调度子代理**，请直接使用你当前被授权的工具完成工作。",
    "- 完成后请输出清晰简洁的交付摘要：做了什么改动/核查、涉及的文件路径、验证结果以及仍需主会话关注的风险或依赖项。",
  ];

  if (binding.roleSystemPrompt.trim()) {
    parts.push("", "### 角色专属指令", binding.roleSystemPrompt.trim());
  }

  return parts.join("\n");
}
