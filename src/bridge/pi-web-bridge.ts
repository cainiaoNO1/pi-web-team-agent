import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../roles/role-registry.ts";
import {
  TEAM_CHILD_ENTRY_TYPE,
  type TeamChildBinding,
} from "../state/session-state.ts";

export interface PiWebAssistantMessageLike {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
}

export interface PiWebInnerSessionLike {
  sessionId?: string;
  sessionFile?: string;
  isStreaming?: boolean;
  sessionManager?: {
    appendCustomEntry?: (customType: string, data?: unknown) => void;
    getSessionFile?: () => string | undefined;
    getSessionName?: () => string | undefined;
  };
  getLastAssistantText?: () => string | undefined;
  agent?: {
    state?: {
      messages?: PiWebAssistantMessageLike[];
    };
  };
}

export interface PiWebSessionLike {
  sessionId: string;
  sessionFile?: string;
  isAlive(): boolean;
  isRunning(): boolean;
  send(command: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
  inner?: PiWebInnerSessionLike;
}

interface PiWebRunRecord {
  pid?: number;
  nextPid?: number;
  port?: number;
  url?: string;
  startedAt?: string;
}

function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getPiSessionsRegistry(): Map<string, PiWebSessionLike> | null {
  const store = globalThis as Record<string, unknown>;
  const map = store.__piSessions;
  return map instanceof Map ? (map as Map<string, PiWebSessionLike>) : null;
}

export function getLivePiWebSession(sessionId: string): PiWebSessionLike | undefined {
  return getPiSessionsRegistry()?.get(sessionId);
}

const liveKeyCache = new Map<string, string>();

/**
 * 在 pi-web 进程内解析某个 sessionId 对应的活会话对象。
 * 除了直接命中 registry，还兼容两种真实情况：
 * 1. 会话以占位 id（`__new__<uuid>`）注册，真 id 只能通过 `__piStartRegisteredIds` 反查；
 * 2. 会话对象的 sessionId 与 Map key 不一致（子会话启动链路）。
 * 需要在另一个 realm 里运行时此函数会返回 undefined，调用方必须再走 HTTP 探测。
 */
export function resolveLivePiWebSession(sessionId: string): PiWebSessionLike | undefined {
  const registry = getPiSessionsRegistry();
  if (!registry) return undefined;

  const direct = registry.get(sessionId);
  if (direct) return direct;

  const cachedKey = liveKeyCache.get(sessionId);
  if (cachedKey) {
    const hit = registry.get(cachedKey);
    if (hit) return hit;
    liveKeyCache.delete(sessionId);
  }

  const startIds = (globalThis as Record<string, unknown>).__piStartRegisteredIds;
  if (startIds instanceof Map) {
    for (const [placeholder, realId] of startIds) {
      if (realId !== sessionId || typeof placeholder !== "string") continue;
      const hit = registry.get(placeholder);
      if (hit) {
        liveKeyCache.set(sessionId, placeholder);
        return hit;
      }
    }
  }

  let scanned = 0;
  for (const [key, session] of registry) {
    if (scanned >= 500) break;
    scanned += 1;
    const candidate = session as unknown as {
      sessionId?: string;
      inner?: { sessionId?: string; sessionManager?: { getSessionId?: () => string } };
    };
    let innerId: string | undefined;
    try {
      innerId = candidate.inner?.sessionManager?.getSessionId?.();
    } catch {
      innerId = undefined;
    }
    if (candidate.sessionId === sessionId || candidate.inner?.sessionId === sessionId || innerId === sessionId) {
      liveKeyCache.set(sessionId, key);
      return session;
    }
  }

  return undefined;
}

export type SessionRunningProbe = boolean | null;

const runningProbeCache = new Map<string, { at: number; value: SessionRunningProbe }>();

/**
 * 跨 realm 的存活探测：GET /api/agent/<id> 返回 `{running:true|false}`。
 * 返回 null 表示探测本身失败（网络/鉴权），调用方不得据此判定子会话已死。
 */
export async function probeSessionRunning(sessionId: string, maxAgeMs = 1200): Promise<SessionRunningProbe> {
  const cached = runningProbeCache.get(sessionId);
  const now = Date.now();
  if (cached && now - cached.at < maxAgeMs) return cached.value;

  let value: SessionRunningProbe = null;
  try {
    const response = await fetch(`${discoverPiWebBaseUrl()}/api/agent/${encodeURIComponent(sessionId)}`, {
      method: "GET",
      headers: buildPiWebHeaders(),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const body = await response.json() as { running?: unknown };
      value = body.running === true;
    }
  } catch {
    value = null;
  }

  runningProbeCache.set(sessionId, { at: now, value });
  return value;
}

export function discoverPiWebBaseUrl(agentDir = getAgentDir()): string {
  const runDir = join(agentDir, "pi-web-run");
  const fallbackPort = process.env.PORT?.trim() || "30141";
  const fallbackUrl = `http://127.0.0.1:${fallbackPort}`;

  if (!existsSync(runDir)) return fallbackUrl;

  let files: string[];
  try {
    files = readdirSync(runDir).filter((name) => name.endsWith(".json"));
  } catch {
    return fallbackUrl;
  }

  const records: Array<PiWebRunRecord & { startedAtMs: number }> = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(runDir, file), "utf8")) as PiWebRunRecord;
      if (!parsed.url && !parsed.port) continue;
      const startedAtMs = parsed.startedAt ? Date.parse(parsed.startedAt) || 0 : 0;
      records.push({ ...parsed, startedAtMs });
    } catch {
      // Ignore malformed run record
    }
  }

  // 1. 优先精确匹配当前 Node 进程 PID
  const exact = records.find(
    (rec) => rec.nextPid === process.pid || rec.pid === process.pid,
  );
  if (exact) {
    return (exact.url || `http://127.0.0.1:${exact.port}`).replace(/\/+$/, "");
  }

  // 2. 次选存活且最新启动的 pi-web 实例
  const alive = records
    .filter((rec) => isProcessAlive(rec.nextPid) || isProcessAlive(rec.pid))
    .sort((a, b) => b.startedAtMs - a.startedAtMs);
  if (alive.length > 0) {
    return (alive[0].url || `http://127.0.0.1:${alive[0].port}`).replace(/\/+$/, "");
  }

  return fallbackUrl;
}

export function buildPiWebHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const password = process.env.PI_WEB_PASSWORD?.trim();
  if (password) {
    const encoded = Buffer.from(`pi:${password}`, "utf8").toString("base64");
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

async function postPiWebJson<T = Record<string, unknown>>(
  path: string,
  payload: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<T> {
  const url = `${discoverPiWebBaseUrl()}${path}`;
  const response = await fetch(url, {
    method: "POST",
    headers: buildPiWebHeaders(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    // Keep empty object if body is non-JSON
  }

  if (!response.ok || parsed.success === false) {
    const errMsg = typeof parsed.error === "string"
      ? parsed.error
      : `HTTP ${response.status}: ${rawText.slice(0, 200)}`;
    throw new Error(`pi-web 请求 ${path} 失败: ${errMsg}`);
  }

  return parsed as T;
}

export interface EnsureChildSessionResult {
  sessionId: string;
  model: { provider: string; modelId: string } | null;
  thinkingLevel?: string;
}

/**
 * 步骤 2：调用 POST /api/agent/new 创建真实工作区空白受管会话（不提前传死 toolNames）。
 */
export async function ensureNewChildSession(params: {
  cwd: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}): Promise<EnsureChildSessionResult> {
  const payload: Record<string, unknown> = {
    cwd: params.cwd,
    type: "ensure_session",
  };
  if (params.provider && params.modelId) {
    payload.provider = params.provider;
    payload.modelId = params.modelId;
  }
  if (params.thinkingLevel) {
    payload.thinkingLevel = params.thinkingLevel;
  }

  const resp = await postPiWebJson<{
    sessionId?: string;
    model?: { provider: string; modelId: string } | null;
    thinkingLevel?: string;
  }>("/api/agent/new", payload, 45000);

  if (!resp.sessionId) {
    throw new Error("pi-web /api/agent/new 未返回有效 sessionId");
  }

  return {
    sessionId: resp.sessionId,
    model: resp.model ?? null,
    thinkingLevel: resp.thinkingLevel,
  };
}

/**
 * 步骤 3：将子会话归属与角色元数据持久化写入子会话分支（重启后可恢复防嵌套与角色权限）。
 */
export function persistChildBindingToSession(
  childSessionId: string,
  binding: TeamChildBinding,
): boolean {
  const manager = resolveLivePiWebSession(childSessionId)?.inner?.sessionManager;
  if (manager && typeof manager.appendCustomEntry === "function") {
    try {
      manager.appendCustomEntry(TEAM_CHILD_ENTRY_TYPE, binding);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 带重试的绑定持久化。子会话刚由 /api/agent/new 创建时可能还没进入 registry，
 * 这里短轮询重试；仍失败也不抛错，由子会话自身的 session_start 自愈写入。
 */
export async function persistChildBindingWithRetry(
  childSessionId: string,
  binding: TeamChildBinding,
  timeoutMs = 2400,
  intervalMs = 400,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (persistChildBindingToSession(childSessionId, binding)) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  return persistChildBindingToSession(childSessionId, binding);
}

export async function sendSessionCommand(
  sessionId: string,
  command: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<unknown> {
  const live = resolveLivePiWebSession(sessionId);
  if (live?.isAlive()) {
    return await live.send(command);
  }
  const resp = await postPiWebJson<{ data?: unknown }>(
    `/api/agent/${encodeURIComponent(sessionId)}`,
    command,
    timeoutMs,
  );
  return resp.data;
}

/**
 * 步骤 4：设置子会话显示名称，并对模型与思考强度做二次校准（防止 deferredStartupModel 漂移）。
 */
export async function calibrateChildSession(params: {
  sessionId: string;
  sessionName: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  currentModel?: { provider: string; modelId: string } | null;
  currentThinking?: string;
}): Promise<{
  appliedModel: string;
  appliedThinking: string;
  warnings: string[];
}> {
  const warnings: string[] = [];

  await sendSessionCommand(params.sessionId, {
    type: "set_session_name",
    name: params.sessionName,
  });

  let appliedModel = params.currentModel
    ? `${params.currentModel.provider}/${params.currentModel.modelId}`
    : "";
  let appliedThinking = params.currentThinking || "";

  if (
    params.provider
    && params.modelId
    && (params.currentModel?.provider !== params.provider || params.currentModel?.modelId !== params.modelId)
  ) {
    try {
      const switched = await sendSessionCommand(params.sessionId, {
        type: "set_model",
        provider: params.provider,
        modelId: params.modelId,
      }) as { provider?: string; id?: string } | undefined;
      if (switched?.provider && switched?.id) {
        appliedModel = `${switched.provider}/${switched.id}`;
      } else {
        appliedModel = `${params.provider}/${params.modelId}`;
      }
    } catch (error) {
      warnings.push(
        `切换子会话模型 ${params.provider}/${params.modelId} 失败，保留当前模型：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (params.thinkingLevel && appliedThinking !== params.thinkingLevel) {
    try {
      await sendSessionCommand(params.sessionId, {
        type: "set_thinking_level",
        level: params.thinkingLevel,
      });
      appliedThinking = params.thinkingLevel;
    } catch (error) {
      warnings.push(
        `设置思考强度 ${params.thinkingLevel} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 最终核验一次当前状态
  try {
    const state = await sendSessionCommand(params.sessionId, { type: "get_state" }) as {
      model?: { provider?: string; id?: string };
      thinkingLevel?: string;
    } | undefined;
    if (state?.model?.provider && state.model.id) {
      appliedModel = `${state.model.provider}/${state.model.id}`;
    }
    if (state?.thinkingLevel) {
      appliedThinking = state.thinkingLevel;
    }
  } catch {
    // Best effort verification
  }

  return {
    appliedModel: appliedModel || (params.provider && params.modelId ? `${params.provider}/${params.modelId}` : "unknown"),
    appliedThinking: appliedThinking || params.thinkingLevel || "high",
    warnings,
  };
}

export async function renameMasterSession(
  masterSessionId: string,
  sessionName: string,
  pi: ExtensionAPI,
): Promise<void> {
  // 优先调用 pi-web 的 set_session_name 命令以同步刷新左侧边栏缓存
  try {
    await sendSessionCommand(masterSessionId, {
      type: "set_session_name",
      name: sessionName,
    });
  } catch {
    // 兜底通过 SDK API 重命名
    pi.setSessionName(sessionName);
  }
}

export async function ensureSessionAlive(sessionId: string): Promise<PiWebSessionLike | undefined> {
  const existing = resolveLivePiWebSession(sessionId);
  if (existing?.isAlive()) return existing;

  // 先做只读探测：已在别处运行时绝不重复加载，避免造出第二个 runtime。
  const running = await probeSessionRunning(sessionId, 0);
  if (running === true) return resolveLivePiWebSession(sessionId);

  if (running === false) {
    await postPiWebJson(`/api/agent/${encodeURIComponent(sessionId)}`, { type: "get_state" }, 30000);
  }
  return resolveLivePiWebSession(sessionId);
}

/** 子会话仍在处理上一轮时，HTTP prompt 会被 pi-web 拒绝（prompt_rejected）。 */
export class ChildSessionBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChildSessionBusyError";
  }
}

export function isAgentBusyError(message: string): boolean {
  return /already processing|streamingBehavior|prompt_rejected/i.test(message);
}

export async function sendChildPrompt(sessionId: string, message: string): Promise<void> {
  try {
    await sendSessionCommand(sessionId, { type: "prompt", message }, 45000);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    // 目标仍在运行时 pi-web 返回 prompt_rejected。
    // 不能自动改成 followUp 排队：上一轮的 prompt_done 会提前收割新 dispatchId，导致结果错配。
    // 因此只做“可重试”标记，由调用方回滚状态并提示稍后重试。
    if (isAgentBusyError(text)) {
      throw new ChildSessionBusyError(text);
    }
    throw error;
  }
}

export async function steerChildSession(sessionId: string, message: string): Promise<void> {
  await sendSessionCommand(sessionId, { type: "steer", message }, 30000);
}

export async function abortChildSession(sessionId: string): Promise<void> {
  await sendSessionCommand(sessionId, { type: "abort" }, 30000);
}

export async function readChildLastAssistantOutcome(sessionId: string): Promise<{
  text: string;
  stopReason?: string;
  errorMessage?: string;
}> {
  const live = resolveLivePiWebSession(sessionId);
  let text = "";
  let stopReason: string | undefined;
  let errorMessage: string | undefined;

  if (live?.isAlive()) {
    const messages = live.inner?.agent?.state?.messages;
    if (Array.isArray(messages)) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (msg?.role === "assistant") {
          stopReason = msg.stopReason;
          errorMessage = msg.errorMessage;
          break;
        }
      }
    }
    try {
      const reply = await live.send({ type: "get_last_assistant_text" }) as { text?: string } | undefined;
      if (typeof reply?.text === "string") {
        text = reply.text;
      }
    } catch {
      text = live.inner?.getLastAssistantText?.() ?? "";
    }
    return { text, stopReason, errorMessage };
  }

  try {
    const reply = await sendSessionCommand(sessionId, { type: "get_last_assistant_text" }) as { text?: string } | undefined;
    if (typeof reply?.text === "string") {
      text = reply.text;
    }
  } catch {
    // Caller may fall back to JSONL inspection
  }
  return { text, stopReason, errorMessage };
}

export function locateChildSessionFile(
  sessionDir: string | undefined,
  childSessionId: string,
): string | undefined {
  const live = resolveLivePiWebSession(childSessionId);
  const fromLive = live?.sessionFile || live?.inner?.sessionFile || live?.inner?.sessionManager?.getSessionFile?.();
  if (fromLive && existsSync(fromLive)) return fromLive;

  if (!sessionDir || !existsSync(sessionDir)) return undefined;
  try {
    const files = readdirSync(sessionDir);
    const match = files.find((name) => name.endsWith(`_${childSessionId}.jsonl`) || name === `${childSessionId}.jsonl`);
    if (match) return join(sessionDir, match);
  } catch {
    // Ignore fs scan error
  }
  return undefined;
}
