import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const TEAM_STATE_ENTRY_TYPE = "team-agent-state";
export const TEAM_CHILD_ENTRY_TYPE = "team-agent-child";
export const TEAM_WAKE_MESSAGE_TYPE = "team-agent-wake";

export const DEFAULT_MAX_CONCURRENT_CHILDREN = 4;
export const DEFAULT_MAX_REUSE_PER_CHILD = 5;
export const DEFAULT_MAX_DISPATCH_COUNT = DEFAULT_MAX_REUSE_PER_CHILD + 1;
export const DEFAULT_DEBOUNCE_WINDOW_MS = 400;
export const DEFAULT_POLL_INTERVAL_MS = 3000;
export const MAX_DELIVERED_TEXT_CHARS = 12000;
/** 落盘时最多保留的 deliveryId 数量，避免状态条目无限膨胀。 */
export const MAX_PERSISTED_DELIVERED_IDS = 200;
/** 预占中的子会话占位 sessionId 前缀（spawn 尚未拿到真实 sessionId）。 */
export const PENDING_CHILD_PREFIX = "__pending__";

/**
 * 当前宿主进程的唯一标识（每次进程启动重新生成）。
 * 只有 hostBootId 变化才代表“宿主重启”，用户刷新页面/重新加载会话不等于重启。
 */
export const HOST_BOOT_ID = `${process.pid}-${Date.now()}-${randomUUID()}`;

/** 子会话刚派发时的宽限期：期间落盘记录缺失或未进入 running 都不判定失败。 */
export const CHILD_START_GRACE_MS = 15000;
/** 会话恢复时，比该年龄更小的 running 子会话一律先按“仍在启动”处理。 */
export const RECONCILE_MIN_CHILD_AGE_MS = 20000;
/** 连续探测不到存活证据的最长容忍时间，超过才判定 stopped。 */
export const CHILD_UNKNOWN_MAX_MS = 180000;
/** 连续 miss 达到该次数才执行收割（配合 poll 间隔，约 9s）。 */
export const CHILD_MISS_THRESHOLD = 3;

export type SessionRoleKind = "normal" | "team_master" | "team_child";
export type ChildStatus = "creating" | "running" | "completed_idle" | "failed" | "stopped";

export interface RoleToolPolicy {
  allowAllBuiltins: boolean;
  allowedBuiltins: string[];
  deniedTools: string[];
  mcpEnabled: boolean;
  codemodeMode: "inherit" | "on" | "off";
  loadExtensions: boolean;
  allowedExtensionSelectors: string[];
  deniedExtensionSelectors: string[];
}

export interface StaticRoleCatalogItem {
  name: string;
  description: string;
}

export interface TeamChildRecord {
  sessionId: string;
  masterSessionId: string;
  groupNo: number;
  seq: number;
  label: string;
  title: string;
  sessionName: string;
  role: string;
  model: string;
  thinking: string;
  status: ChildStatus;
  dispatchCount: number;
  activeDispatchId?: string;
  lastTaskSummary: string;
  lastResultSummary?: string;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeamMasterState {
  version: 1;
  active: boolean;
  masterSessionId: string;
  cwd: string;
  groupNo: number;
  masterTitle?: string;
  nextSeq: number;
  staticRolesSnapshot?: StaticRoleCatalogItem[];
  children: TeamChildRecord[];
  deliveredIds: string[];
  /** 写入该状态时所在宿主进程的 bootId；用于区分“宿主重启”与“页面重载”。 */
  hostBootId?: string;
}

export interface TeamChildBinding {
  version: 1;
  masterSessionId: string;
  childSessionId: string;
  groupNo: number;
  seq: number;
  label: string;
  title: string;
  sessionName: string;
  role: string;
  roleSystemPrompt: string;
  toolPolicy: RoleToolPolicy;
  strictNoNesting: true;
  createdAt: number;
}

export interface SessionBranchEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
}

export function normalizeCwdKey(cwd: string): string {
  const normalized = resolve(cwd).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function makeDispatchId(childSessionId: string, dispatchCount: number): string {
  return `${childSessionId}:${dispatchCount}`;
}

/**
 * 展示名消毒：标题里任何「数字前缀」都会让主会话标题与子会话编号（`2-5.xxx`）撞车。
 * 这里反复剥离 `2-` / `2-5-` / `3.` 之类前缀，并剥离会让 `2-5会话` 之类歧义出现的裸前导数字。
 */
export function sanitizeShortTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:\d+\s*[-.\s·、_]+\s*)+/, "")
    .replace(/^\d+(?=[\u4e00-\u9fff\s·、])/, "")
    // 纯数字标题（如「2-5」剩「 5」）无法与子会话编号区分，直接视为无效标题
    .replace(/^\d+$/, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 32)
    .trim();
}

/** 子会话展示名：`<组号>-<序号>.<标题>` */
export function formatChildSessionName(groupNo: number, seq: number, title: string): string {
  return `${groupNo}-${seq}.${sanitizeShortTitle(title)}`;
}

/** 主会话展示名：`<组号>-<标题>`（消毒后不可能长得像 `<组号>-<序号>.`） */
export function formatMasterSessionName(groupNo: number, title: string): string {
  return `${groupNo}-${sanitizeShortTitle(title)}`;
}

/** 判断某个展示名是否像子会话编号（`2-1.标题`）。 */
export function looksLikeChildSessionName(name: string): boolean {
  return /^\d+-\d+\./.test(name.trim());
}

export function isReservedChild(record: Pick<TeamChildRecord, "sessionId">): boolean {
  return record.sessionId.startsWith(PENDING_CHILD_PREFIX);
}

export function cloneMasterState(state: TeamMasterState): TeamMasterState {
  return {
    ...state,
    staticRolesSnapshot: state.staticRolesSnapshot?.map((item) => ({ ...item })),
    children: state.children.map((child) => ({ ...child })),
    deliveredIds: [...state.deliveredIds],
  };
}

export function createInitialMasterState(params: {
  masterSessionId: string;
  cwd: string;
  groupNo: number;
  staticRolesSnapshot?: StaticRoleCatalogItem[];
}): TeamMasterState {
  return {
    version: 1,
    active: true,
    masterSessionId: params.masterSessionId,
    cwd: params.cwd,
    groupNo: params.groupNo,
    nextSeq: 1,
    staticRolesSnapshot: params.staticRolesSnapshot?.map((item) => ({ ...item })),
    children: [],
    deliveredIds: [],
    hostBootId: HOST_BOOT_ID,
  };
}

export function isValidMasterState(data: unknown): data is TeamMasterState {
  if (!data || typeof data !== "object") return false;
  const candidate = data as Partial<TeamMasterState>;
  return (
    candidate.version === 1
    && typeof candidate.active === "boolean"
    && typeof candidate.masterSessionId === "string"
    && typeof candidate.groupNo === "number"
    && Number.isInteger(candidate.groupNo)
    && candidate.groupNo >= 1
    && typeof candidate.nextSeq === "number"
    && Array.isArray(candidate.children)
    && Array.isArray(candidate.deliveredIds)
  );
}

export function isValidChildBinding(data: unknown): data is TeamChildBinding {
  if (!data || typeof data !== "object") return false;
  const candidate = data as Partial<TeamChildBinding>;
  return (
    candidate.version === 1
    && typeof candidate.masterSessionId === "string"
    && typeof candidate.childSessionId === "string"
    && typeof candidate.role === "string"
    && candidate.strictNoNesting === true
    && Boolean(candidate.toolPolicy)
  );
}

export interface ReconstructedSessionState {
  kind: SessionRoleKind;
  masterState: TeamMasterState | null;
  childBinding: TeamChildBinding | null;
}

export function reconstructStateFromBranch(
  branch: readonly SessionBranchEntryLike[],
  liveChildBinding?: TeamChildBinding | null,
): ReconstructedSessionState {
  let persistedChild: TeamChildBinding | null = null;
  let persistedMaster: TeamMasterState | null = null;

  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (entry.customType === TEAM_CHILD_ENTRY_TYPE && isValidChildBinding(entry.data)) {
      persistedChild = entry.data;
    } else if (entry.customType === TEAM_STATE_ENTRY_TYPE && isValidMasterState(entry.data)) {
      persistedMaster = cloneMasterState(entry.data);
    }
  }

  const effectiveChild = liveChildBinding ?? persistedChild;
  if (effectiveChild) {
    return {
      kind: "team_child",
      masterState: null,
      childBinding: effectiveChild,
    };
  }

  if (persistedMaster) {
    return {
      kind: persistedMaster.active ? "team_master" : "normal",
      masterState: persistedMaster,
      childBinding: null,
    };
  }

  return {
    kind: "normal",
    masterState: null,
    childBinding: null,
  };
}

export function countActiveChildren(state: TeamMasterState): number {
  return state.children.filter((c) => c.status === "creating" || c.status === "running").length;
}

/**
 * 同步预占一个并发槽位与序号。
 * 必须在任何 await 之前调用：并行工具调用时「先读 activeCount 再 await 创建」会被同时穿透，
 * 实测 5 个并行 team_spawn 能突破 4 个的并发上限。
 * 返回 null 表示已达并发上限。
 */
export function reserveChildSlot(
  state: TeamMasterState,
  params: { groupNo: number; seq: number; title: string; role: string },
  maxConcurrent = DEFAULT_MAX_CONCURRENT_CHILDREN,
): TeamChildRecord | null {
  if (countActiveChildren(state) >= maxConcurrent) return null;

  const now = Date.now();
  const title = sanitizeShortTitle(params.title);
  const record: TeamChildRecord = {
    sessionId: `${PENDING_CHILD_PREFIX}${randomUUID()}`,
    masterSessionId: state.masterSessionId,
    groupNo: params.groupNo,
    seq: params.seq,
    label: `${params.groupNo}-${params.seq}`,
    title,
    sessionName: formatChildSessionName(params.groupNo, params.seq, title),
    role: params.role,
    model: "",
    thinking: "",
    status: "creating",
    dispatchCount: 1,
    lastTaskSummary: "",
    createdAt: now,
    updatedAt: now,
  };
  state.children.push(record);
  state.nextSeq = Math.max(state.nextSeq, params.seq + 1);
  return record;
}

/** 真实子会话创建失败时释放预占槽位（序号保留，避免并行场景下重号）。 */
export function releaseChildSlot(state: TeamMasterState, record: TeamChildRecord): void {
  const index = state.children.indexOf(record);
  if (index >= 0) state.children.splice(index, 1);
}

export function findChildInMaster(state: TeamMasterState, target: string): TeamChildRecord | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  return (
    state.children.find((c) => c.sessionId === trimmed)
    ?? state.children.find((c) => c.label === trimmed)
    ?? state.children.find((c) => c.sessionName === trimmed)
  );
}

export function scanUsedGroupNumbersInSessionDir(sessionDir: string | undefined): Set<number> {
  const used = new Set<number>();
  if (!sessionDir || !existsSync(sessionDir)) return used;

  let files: string[];
  try {
    files = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return used;
  }

  const titlePrefixRe = /^(\d+)-/;
  for (const fileName of files) {
    const filePath = join(sessionDir, fileName);
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (
        !line.includes(TEAM_STATE_ENTRY_TYPE)
        && !line.includes(TEAM_CHILD_ENTRY_TYPE)
        && !line.includes("\"session_info\"")
      ) {
        continue;
      }
      try {
        const entry = JSON.parse(line) as {
          type?: string;
          customType?: string;
          name?: string;
          data?: { groupNo?: unknown };
        };
        if (entry.type === "custom" && (entry.customType === TEAM_STATE_ENTRY_TYPE || entry.customType === TEAM_CHILD_ENTRY_TYPE)) {
          const groupNo = entry.data?.groupNo;
          if (typeof groupNo === "number" && Number.isInteger(groupNo) && groupNo >= 1) {
            used.add(groupNo);
          }
        } else if (entry.type === "session_info" && typeof entry.name === "string") {
          const name = entry.name.trim();
          const match = titlePrefixRe.exec(name);
          // 子会话名 `<组号>-<序号>.<标题>` 不代表组号；主会话名即使含 `.` 也必须计组。
          if (match && !looksLikeChildSessionName(name)) {
            const parsed = Number.parseInt(match[1], 10);
            if (Number.isInteger(parsed) && parsed >= 1) {
              used.add(parsed);
            }
          }
        }
      } catch {
        // Ignore malformed lines
      }
    }
  }

  return used;
}

export function allocateWorkspaceGroupNo(params: {
  cwd: string;
  sessionDir?: string;
  allocatedGroupsByCwd: Map<string, Set<number>>;
  liveGroupNumbers?: Iterable<number>;
}): number {
  const key = normalizeCwdKey(params.cwd);
  let reserved = params.allocatedGroupsByCwd.get(key);
  if (!reserved) {
    reserved = new Set<number>();
    params.allocatedGroupsByCwd.set(key, reserved);
  }

  const fromDisk = scanUsedGroupNumbersInSessionDir(params.sessionDir);
  let maxGroup = 0;
  for (const num of reserved) {
    if (num > maxGroup) maxGroup = num;
  }
  for (const num of fromDisk) {
    if (num > maxGroup) maxGroup = num;
  }
  if (params.liveGroupNumbers) {
    for (const num of params.liveGroupNumbers) {
      if (Number.isInteger(num) && num > maxGroup) maxGroup = num;
    }
  }

  const allocated = maxGroup + 1;
  reserved.add(allocated);
  return allocated;
}

export interface JsonlFinalInspection {
  /** unknown = 尚无足够证据判断（文件未落盘 / 刚创建），绝不等于子会话失败。 */
  kind: "completed" | "failed" | "stopped" | "interrupted_orphan" | "unknown";
  text: string;
  error?: string;
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) {
        parts.push(text);
      }
    }
  }
  return parts.join("\n").trim();
}

function messageHasToolCall(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (!block || typeof block !== "object") return false;
    const type = (block as { type?: string }).type;
    return type === "toolCall" || type === "tool_use";
  });
}

export function inspectChildJsonlFinalState(sessionFile: string | undefined): JsonlFinalInspection {
  if (!sessionFile || !existsSync(sessionFile)) {
    // 关键：文件不存在 ≠ 进程重启孤儿。pi-web 的子会话 .jsonl 是延迟落盘的，
    // 新建后数秒内查不到文件属于正常现象，必须交给调用方按宽限期继续等待。
    return {
      kind: "unknown",
      text: "",
      error: "子会话落盘记录尚未生成",
    };
  }

  let content: string;
  try {
    content = readFileSync(sessionFile, "utf8");
  } catch {
    return {
      kind: "unknown",
      text: "",
      error: "子会话落盘记录暂时无法读取",
    };
  }

  const hasAnyEntry = content.trim().length > 0;

  let lastMessage: {
    role?: string;
    content?: unknown;
    stopReason?: string;
    errorMessage?: string;
  } | null = null;
  let lastAssistantText = "";

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: {
          role?: string;
          content?: unknown;
          stopReason?: string;
          errorMessage?: string;
        };
      };
      if (entry.type === "message" && entry.message && typeof entry.message === "object") {
        lastMessage = entry.message;
        if (entry.message.role === "assistant") {
          const text = extractTextFromMessageContent(entry.message.content);
          if (text) lastAssistantText = text;
        }
      }
    } catch {
      // Ignore malformed JSONL line
    }
  }

  if (!lastMessage) {
    // 只有 session 头部、还没有任何消息：子会话刚创建，结论未知。
    return {
      kind: "unknown",
      text: lastAssistantText,
      error: hasAnyEntry ? "子会话尚无消息记录" : "子会话记录为空",
    };
  }

  if (lastMessage.role !== "assistant") {
    return {
      kind: "interrupted_orphan",
      text: lastAssistantText,
      error: "子会话任务在模型回复前中断",
    };
  }

  const text = extractTextFromMessageContent(lastMessage.content) || lastAssistantText;
  const stopReason = lastMessage.stopReason;

  if (stopReason === "aborted") {
    return {
      kind: "stopped",
      text,
      error: lastMessage.errorMessage || "子会话任务已中止",
    };
  }

  if (stopReason === "error") {
    return {
      kind: "failed",
      text,
      error: lastMessage.errorMessage || "子会话推理出错",
    };
  }

  if (stopReason === "toolUse" || messageHasToolCall(lastMessage.content)) {
    return {
      kind: "interrupted_orphan",
      text,
      error: "宿主进程已重启，子会话在工具调用中途中断",
    };
  }

  return {
    kind: "completed",
    text,
  };
}

export function truncateDeliveredText(text: string, maxChars = MAX_DELIVERED_TEXT_CHARS): {
  text: string;
  truncated: boolean;
} {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false };
  }
  const headBudget = Math.floor(maxChars * 0.25);
  const tailBudget = maxChars - headBudget - 120;
  const head = trimmed.slice(0, headBudget).trimEnd();
  const tail = trimmed.slice(trimmed.length - tailBudget).trimStart();
  const omitted = trimmed.length - head.length - tail.length;
  return {
    text: `${head}\n\n... [已省略中间 ${omitted} 字符，完整记录请查看对应子会话或调用 team_status(includeFullOutput: true)] ...\n\n${tail}`,
    truncated: true,
  };
}

/** 台账里最多展示多少子会话行，避免长会话下每次工具返回都附带巨量历史。 */
export const MAX_LEDGER_CHILD_ROWS = 10;

export function formatLedgerSnapshot(state: TeamMasterState): string {
  const title = state.masterTitle ? `${state.masterTitle}` : `组#${state.groupNo}（未命名）`;
  const runningCount = countActiveChildren(state);
  const completedCount = state.children.filter((c) => c.status === "completed_idle").length;
  const failedCount = state.children.filter((c) => c.status === "failed").length;
  const stoppedCount = state.children.filter((c) => c.status === "stopped").length;

  const lines: string[] = [
    `[当前团队实时台账] 主会话: ${title} (${state.masterSessionId}) | 总计 ${state.children.length} | 运行中 ${runningCount} / 已完成 ${completedCount} / 失败 ${failedCount} / 已中止 ${stoppedCount}`,
  ];

  if (state.children.length === 0) {
    lines.push("- 暂无已派发子会话");
    return lines.join("\n");
  }

  const shown = new Set<number>();
  if (state.children.length > MAX_LEDGER_CHILD_ROWS) {
    // 活跃子会话必展，其余名额从最新往回填
    state.children.forEach((child, index) => {
      if (child.status === "creating" || child.status === "running") shown.add(index);
    });
    for (let i = state.children.length - 1; i >= 0 && shown.size < MAX_LEDGER_CHILD_ROWS; i -= 1) {
      shown.add(i);
    }
  }

  const rows = state.children.length > MAX_LEDGER_CHILD_ROWS
    ? state.children.filter((_, index) => shown.has(index))
    : state.children;

  for (const child of rows) {
    const reuseNote = child.dispatchCount > 1 ? ` · 第${child.dispatchCount}轮` : "";
    const errNote = child.lastError ? ` · 错误: ${child.lastError.slice(0, 80)}` : "";
    const modelNote = child.model ? `${child.model} (${child.thinking})` : "待分配";
    // 预占阶段的占位 sessionId 不是真实会话，不能给模型拿去当 target 用
    const idNote = isReservedChild(child) ? "sessionId=（创建中）" : `sessionId=${child.sessionId}`;
    lines.push(
      `- ${child.sessionName} [${child.status}] | role=${child.role} | model=${modelNote}${reuseNote} | ${idNote}${errNote}`,
    );
  }

  if (rows.length < state.children.length) {
    lines.push(`- … 另有 ${state.children.length - rows.length} 个已结束子会话未展开（完整台账请用 team_status）`);
  }

  return lines.join("\n");
}
