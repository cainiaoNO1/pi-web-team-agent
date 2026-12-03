import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ensureSessionAlive,
  locateChildSessionFile,
  probeSessionRunning,
  readChildLastAssistantOutcome,
  resolveLivePiWebSession,
  type PiWebSessionLike,
} from "../bridge/pi-web-bridge.ts";
import { existsSync, readFileSync } from "node:fs";
import {
  allocateWorkspaceGroupNo,
  CHILD_MISS_THRESHOLD,
  CHILD_START_GRACE_MS,
  CHILD_UNKNOWN_MAX_MS,
  countActiveChildren,
  DEFAULT_DEBOUNCE_WINDOW_MS,
  DEFAULT_POLL_INTERVAL_MS,
  formatLedgerSnapshot,
  HOST_BOOT_ID,
  inspectChildJsonlFinalState,
  isReservedChild,
  makeDispatchId,
  normalizeCwdKey,
  RECONCILE_MIN_CHILD_AGE_MS,
  TEAM_WAKE_MESSAGE_TYPE,
  truncateDeliveredText,
  type ChildStatus,
  type TeamChildBinding,
  type TeamChildRecord,
  type TeamMasterState,
} from "../state/session-state.ts";

const COORDINATOR_SYMBOL = Symbol.for("pi-web-team-agent:coordinator/v1");
const CHILD_BINDINGS_SYMBOL = Symbol.for("pi-web-team-agent:child-bindings/v1");
const SESSION_LIVENESS_SYMBOL = Symbol.for("@agegr/pi-web/session-liveness/v1");

interface SessionLivenessRegistryLike {
  version: number;
  register(provider: {
    name: string;
    sessionId: string;
    sessionFile?: string;
    isActive(): boolean;
  }): () => void;
}

export interface CompletionItem {
  deliveryId: string;
  childSessionId: string;
  label: string;
  sessionName: string;
  role: string;
  model: string;
  thinking: string;
  dispatchCount: number;
  status: Exclude<ChildStatus, "creating" | "running">;
  summaryText: string;
  truncated: boolean;
  error?: string;
  completedAt: number;
}

export interface MasterRuntimeBinding {
  masterSessionId: string;
  cwd: string;
  sessionDir?: string;
  sessionFile?: string;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  getState: () => TeamMasterState | null;
  saveState: (next: TeamMasterState) => void;
  refreshUI: (ctx: ExtensionContext, state: TeamMasterState | null) => void;
}

interface MasterSlot {
  runtime?: MasterRuntimeBinding;
  lastKnownState?: TeamMasterState;
  pendingBatch: CompletionItem[];
  debounceTimer?: ReturnType<typeof setTimeout>;
  livenessDispose?: () => void;
  flushing: boolean;
  wakeAttempt?: WakeDeliveryAttempt;
  /** 因主会话持续繁忙而开始暂缓投递的时间点。 */
  wakeHoldSince?: number;
}

interface ChildWatcher {
  childSessionId: string;
  masterSessionId: string;
  dispatchId: string;
  unsubscribe?: () => void;
  livenessDispose?: () => void;
  pendingError?: string;
  errorFallbackTimer?: ReturnType<typeof setTimeout>;
  /** 连续“既无活对象也无落盘终态”的探测次数，达到阈值才判死。 */
  missCount: number;
  firstMissAt?: number;
}

interface WakeDeliveryAttempt {
  deliveryIds: string[];
  sentAt: number;
}

const WAKE_ACK_TIMEOUT_MS = 20000;
/** 主会话持续忙碌时最多暂缓多久，超时后仍送达（避免回执被永久饿死）。 */
const WAKE_HOLD_MAX_MS = 120000;

function registerLiveness(params: {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive: () => boolean;
}): () => void {
  const store = globalThis as Record<PropertyKey, unknown>;
  const registry = store[SESSION_LIVENESS_SYMBOL] as SessionLivenessRegistryLike | undefined;
  if (!registry || typeof registry.register !== "function") {
    return () => {};
  }
  try {
    return registry.register({
      name: params.name,
      sessionId: params.sessionId,
      ...(params.sessionFile ? { sessionFile: params.sessionFile } : {}),
      isActive: params.isActive,
    });
  } catch {
    return () => {};
  }
}

export function getChildBindingsRegistry(): Map<string, TeamChildBinding> {
  const store = globalThis as Record<PropertyKey, unknown>;
  let map = store[CHILD_BINDINGS_SYMBOL] as Map<string, TeamChildBinding> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, TeamChildBinding>();
    store[CHILD_BINDINGS_SYMBOL] = map;
  }
  return map;
}

export class TeamCoordinator {
  readonly allocatedGroupsByCwd = new Map<string, Set<number>>();
  private readonly masters = new Map<string, MasterSlot>();
  private readonly childWatchers = new Map<string, ChildWatcher>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private readonly debounceWindowMs: number;
  private readonly pollIntervalMs: number;

  constructor(options?: { debounceWindowMs?: number; pollIntervalMs?: number }) {
    this.debounceWindowMs = options?.debounceWindowMs ?? DEFAULT_DEBOUNCE_WINDOW_MS;
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  getChildBinding(childSessionId: string): TeamChildBinding | undefined {
    return getChildBindingsRegistry().get(childSessionId);
  }

  setChildBinding(binding: TeamChildBinding): void {
    getChildBindingsRegistry().set(binding.childSessionId, binding);
  }

  reserveWorkspaceGroupNo(cwd: string, groupNo: number): void {
    if (!Number.isInteger(groupNo) || groupNo < 1) return;
    const key = normalizeCwdKey(cwd);
    let set = this.allocatedGroupsByCwd.get(key);
    if (!set) {
      set = new Set<number>();
      this.allocatedGroupsByCwd.set(key, set);
    }
    set.add(groupNo);
  }

  allocateGroupNo(cwd: string, sessionDir?: string): number {
    const cwdKey = normalizeCwdKey(cwd);
    const liveNumbers: number[] = [];
    for (const slot of this.masters.values()) {
      const state = slot.runtime?.getState() ?? slot.lastKnownState;
      if (state && normalizeCwdKey(state.cwd) === cwdKey) {
        liveNumbers.push(state.groupNo);
      }
    }
    return allocateWorkspaceGroupNo({
      cwd,
      sessionDir,
      allocatedGroupsByCwd: this.allocatedGroupsByCwd,
      liveGroupNumbers: liveNumbers,
    });
  }

  registerMasterRuntime(binding: MasterRuntimeBinding): void {
    const slot = this.getOrCreateMasterSlot(binding.masterSessionId);
    slot.livenessDispose?.();
    slot.runtime = binding;

    const currentState = binding.getState();
    if (currentState) {
      slot.lastKnownState = currentState;
      this.reserveWorkspaceGroupNo(currentState.cwd, currentState.groupNo);
    }

    slot.livenessDispose = registerLiveness({
      name: "pi-web-team-agent:master",
      sessionId: binding.masterSessionId,
      sessionFile: binding.sessionFile,
      isActive: () => this.isMasterLivenessActive(binding.masterSessionId),
    });

    this.ensurePollLoop();

    // 若之前因主会话离线/回收有待冲刷批次，立刻尝试投递
    if (slot.pendingBatch.length > 0 && !slot.debounceTimer && !slot.flushing) {
      void this.flushMasterCompletions(binding.masterSessionId);
    }
  }

  unregisterMasterRuntime(masterSessionId: string, piRef?: ExtensionAPI): void {
    const slot = this.masters.get(masterSessionId);
    if (!slot) return;
    if (piRef && slot.runtime && slot.runtime.pi !== piRef) {
      // 已被较新的重载实例覆盖，不误删新实例
      return;
    }
    slot.livenessDispose?.();
    slot.livenessDispose = undefined;
    slot.runtime = undefined;
  }

  updateMasterStateSnapshot(state: TeamMasterState): void {
    const slot = this.getOrCreateMasterSlot(state.masterSessionId);
    slot.lastKnownState = state;
    this.reserveWorkspaceGroupNo(state.cwd, state.groupNo);
  }

  isMasterLivenessActive(masterSessionId: string): boolean {
    const slot = this.masters.get(masterSessionId);
    if (!slot) return false;
    const state = slot.runtime?.getState() ?? slot.lastKnownState;
    if (!state || !state.active) return false;
    return countActiveChildren(state) > 0 || slot.pendingBatch.length > 0;
  }

  /**
   * 为某次明确派发挂载事件监听（绑定 activeDispatchId 门控，彻底隔离后续边栏私聊）。
   */
  watchChildDispatch(params: {
    masterSessionId: string;
    childSessionId: string;
    dispatchId: string;
    sessionFile?: string;
    liveSession?: PiWebSessionLike;
  }): void {
    this.unwatchChild(params.childSessionId);

    const live = params.liveSession ?? resolveLivePiWebSession(params.childSessionId);
    const watcher: ChildWatcher = {
      childSessionId: params.childSessionId,
      masterSessionId: params.masterSessionId,
      dispatchId: params.dispatchId,
      missCount: 0,
    };

    watcher.livenessDispose = registerLiveness({
      name: "pi-web-team-agent:child",
      sessionId: params.childSessionId,
      sessionFile: params.sessionFile ?? live?.sessionFile,
      isActive: () => {
        const record = this.getActiveChildRecord(params.masterSessionId, params.childSessionId);
        return Boolean(
          record
          && (record.status === "creating" || record.status === "running")
          && record.activeDispatchId === params.dispatchId,
        );
      },
    });

    if (live?.isAlive() && typeof live.onEvent === "function") {
      watcher.unsubscribe = live.onEvent((event) => {
        void this.handleChildEvent(watcher, event);
      });
    }

    this.childWatchers.set(params.childSessionId, watcher);
    this.ensurePollLoop();
  }

  unwatchChild(childSessionId: string): void {
    const existing = this.childWatchers.get(childSessionId);
    if (!existing) return;
    if (existing.errorFallbackTimer) clearTimeout(existing.errorFallbackTimer);
    try {
      existing.unsubscribe?.();
    } catch {
      // Ignore cleanup error
    }
    try {
      existing.livenessDispose?.();
    } catch {
      // Ignore cleanup error
    }
    this.childWatchers.delete(childSessionId);
  }

  /**
   * 在 session_start 恢复 team_master 时执行离线补收割。
   * 关键约束：只有“宿主进程真的重启过”（hostBootId 变化）才允许把查不到证据的
   * running 子会话判为 stopped；页面刷新 / 会话重新加载不得误杀正在运行的子会话。
   */
  async reconcileMasterChildrenOnRestore(masterSessionId: string): Promise<void> {
    const slot = this.masters.get(masterSessionId);
    const state = slot?.runtime?.getState() ?? slot?.lastKnownState;
    if (!slot || !state || !state.active) return;

    const sessionDir = slot.runtime?.sessionDir;
    const hostRestarted = Boolean(state.hostBootId) && state.hostBootId !== HOST_BOOT_ID;
    const now = Date.now();

    // 同步预占的占位子会话（spawn 并发抢锁用）不可能跨重载存活，直接释回槽位，避免幽灵占位。
    if (state.children.some((child) => isReservedChild(child))) {
      state.children = state.children.filter((child) => !isReservedChild(child));
      this.persistAndRefreshMaster(slot, state);
    }

    for (const child of state.children) {
      if (child.status !== "creating" && child.status !== "running") continue;

      const dispatchId = child.activeDispatchId || makeDispatchId(child.sessionId, child.dispatchCount);
      child.activeDispatchId = dispatchId;
      const childAge = now - (child.updatedAt || child.createdAt || 0);

      const live = resolveLivePiWebSession(child.sessionId);
      if (live?.isAlive() && live.isRunning()) {
        // 仍在内存正常运行：补挂监听继续等
        this.watchChildDispatch({
          masterSessionId,
          childSessionId: child.sessionId,
          dispatchId,
          sessionFile: live.sessionFile,
          liveSession: live,
        });
        continue;
      }

      if (live?.isAlive() && !live.isRunning()) {
        // 内存存活但已经空闲（重载/断线期间刚跑完）
        const outcome = await readChildLastAssistantOutcome(child.sessionId);
        const status: Exclude<ChildStatus, "creating" | "running"> =
          outcome.stopReason === "aborted"
            ? "stopped"
            : outcome.stopReason === "error"
              ? "failed"
              : "completed_idle";
        await this.finalizeChildDispatch({
          masterSessionId,
          childSessionId: child.sessionId,
          dispatchId,
          status,
          rawText: outcome.text,
          error: outcome.errorMessage,
        });
        continue;
      }

      // 内存里没有活对象：先跨 realm 探测，仍在运行就直接补挂监听。
      const running = await probeSessionRunning(child.sessionId);
      if (running === true) {
        this.watchChildDispatch({ masterSessionId, childSessionId: child.sessionId, dispatchId });
        continue;
      }

      // 刚派发不久：无论是文件未落盘还是探测失败，一律先按“仍在启动”处理。
      if (!hostRestarted && childAge < RECONCILE_MIN_CHILD_AGE_MS) {
        this.watchChildDispatch({ masterSessionId, childSessionId: child.sessionId, dispatchId });
        continue;
      }

      const sessionFile = locateChildSessionFile(sessionDir, child.sessionId);
      const inspection = inspectChildJsonlFinalState(sessionFile);
      if (inspection.kind === "completed") {
        await this.finalizeChildDispatch({
          masterSessionId,
          childSessionId: child.sessionId,
          dispatchId,
          status: "completed_idle",
          rawText: inspection.text,
        });
      } else if (inspection.kind === "failed") {
        await this.finalizeChildDispatch({
          masterSessionId,
          childSessionId: child.sessionId,
          dispatchId,
          status: "failed",
          rawText: inspection.text,
          error: inspection.error,
        });
      } else if (inspection.kind === "unknown") {
        // 证据不足：宿主未重启时保持 running 并继续等待，绝不当成孤儿。
        if (hostRestarted) {
          await this.finalizeChildDispatch({
            masterSessionId,
            childSessionId: child.sessionId,
            dispatchId,
            status: "stopped",
            rawText: inspection.text,
            error: `宿主进程已重启，子会话未留下落盘记录（${inspection.error ?? "unknown"}）`,
          });
        } else {
          this.watchChildDispatch({ masterSessionId, childSessionId: child.sessionId, dispatchId });
        }
      } else {
        // interrupted_orphan / stopped：宿主重启过才认为是重启打断；否则可能是收尾阶段。
        if (hostRestarted || childAge >= CHILD_UNKNOWN_MAX_MS) {
          await this.finalizeChildDispatch({
            masterSessionId,
            childSessionId: child.sessionId,
            dispatchId,
            status: "stopped",
            rawText: inspection.text,
            error: hostRestarted
              ? `宿主进程已重启，运行中的子会话任务已中断（${inspection.error ?? "interrupted"}）`
              : inspection.error ?? "子会话长时间无终态输出",
          });
        } else {
          this.watchChildDispatch({ masterSessionId, childSessionId: child.sessionId, dispatchId });
        }
      }
    }
  }

  /**
   * 外部显式中止子会话后立即同步状态、清空 activeDispatchId 并解绑。
   */
  markChildManuallyAborted(params: {
    masterSessionId: string;
    childSessionId: string;
    reason?: string;
  }): void {
    const slot = this.masters.get(params.masterSessionId);
    const state = slot?.runtime?.getState() ?? slot?.lastKnownState;
    if (!slot || !state) return;

    const child = state.children.find((c) => c.sessionId === params.childSessionId);
    if (!child) return;

    const dispatchId = child.activeDispatchId || makeDispatchId(child.sessionId, child.dispatchCount);
    this.unwatchChild(params.childSessionId);
    child.status = "stopped";
    child.activeDispatchId = undefined;
    child.lastError = params.reason || "主会话已手动中止该子会话";
    child.updatedAt = Date.now();
    if (!state.deliveredIds.includes(dispatchId)) {
      state.deliveredIds.push(dispatchId);
    }

    this.persistAndRefreshMaster(slot, state);
  }

  /**
   * 用于事件通道与测试直接触发一次子会话收割。
   */
  async finalizeChildDispatch(params: {
    masterSessionId: string;
    childSessionId: string;
    dispatchId: string;
    status: Exclude<ChildStatus, "creating" | "running">;
    rawText: string;
    error?: string;
  }): Promise<boolean> {
    const slot = this.masters.get(params.masterSessionId);
    const state = slot?.runtime?.getState() ?? slot?.lastKnownState;
    if (!slot || !state) return false;

    const child = state.children.find((c) => c.sessionId === params.childSessionId);
    if (!child) return false;

    // 严格门控：仅收割当前仍处于活跃态且 dispatchId 匹配的派发轮次，防止边栏私聊误触发
    if (
      (child.status !== "running" && child.status !== "creating")
      || child.activeDispatchId !== params.dispatchId
    ) {
      return false;
    }

    this.unwatchChild(params.childSessionId);

    const { text: clipped, truncated } = truncateDeliveredText(params.rawText || "");
    child.status = params.status;
    child.activeDispatchId = undefined;
    child.lastResultSummary = clipped || undefined;
    child.lastError = params.error;
    child.updatedAt = Date.now();

    this.persistAndRefreshMaster(slot, state);

    // 幂等去重：已投递过的不重复入队
    if (state.deliveredIds.includes(params.dispatchId)) {
      return true;
    }

    const item: CompletionItem = {
      deliveryId: params.dispatchId,
      childSessionId: child.sessionId,
      label: child.label,
      sessionName: child.sessionName,
      role: child.role,
      model: child.model,
      thinking: child.thinking,
      dispatchCount: child.dispatchCount,
      status: params.status,
      summaryText: clipped,
      truncated,
      error: params.error,
      completedAt: child.updatedAt,
    };

    this.enqueueCompletion(params.masterSessionId, item);
    return true;
  }

  /**
   * 供单元测试或关闭时清理全部定时器。
   */
  disposeAllTimers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    for (const slot of this.masters.values()) {
      if (slot.debounceTimer) {
        clearTimeout(slot.debounceTimer);
        slot.debounceTimer = undefined;
      }
      slot.livenessDispose?.();
      slot.livenessDispose = undefined;
    }
    for (const childId of [...this.childWatchers.keys()]) {
      this.unwatchChild(childId);
    }
  }

  private getOrCreateMasterSlot(masterSessionId: string): MasterSlot {
    let slot = this.masters.get(masterSessionId);
    if (!slot) {
      slot = {
        pendingBatch: [],
        flushing: false,
      };
      this.masters.set(masterSessionId, slot);
    }
    return slot;
  }

  private getActiveChildRecord(masterSessionId: string, childSessionId: string): TeamChildRecord | undefined {
    const slot = this.masters.get(masterSessionId);
    const state = slot?.runtime?.getState() ?? slot?.lastKnownState;
    return state?.children.find((c) => c.sessionId === childSessionId);
  }

  private persistAndRefreshMaster(slot: MasterSlot, state: TeamMasterState): void {
    slot.lastKnownState = state;
    if (slot.runtime) {
      slot.runtime.saveState(state);
      slot.runtime.refreshUI(slot.runtime.ctx, state);
    }
  }

  private async handleChildEvent(watcher: ChildWatcher, event: Record<string, unknown>): Promise<void> {
    const record = this.getActiveChildRecord(watcher.masterSessionId, watcher.childSessionId);
    if (
      !record
      || (record.status !== "running" && record.status !== "creating")
      || record.activeDispatchId !== watcher.dispatchId
    ) {
      return;
    }

    const type = typeof event.type === "string" ? event.type : "";

    if (type === "prompt_error") {
      const errMsg = typeof event.errorMessage === "string" && event.errorMessage.trim()
        ? event.errorMessage.trim()
        : "子会话执行出错";
      watcher.pendingError = errMsg;

      // 防止某些极端错误路径只发 prompt_error 未紧跟 prompt_done
      if (watcher.errorFallbackTimer) clearTimeout(watcher.errorFallbackTimer);
      watcher.errorFallbackTimer = setTimeout(() => {
        const live = resolveLivePiWebSession(watcher.childSessionId);
        if (!live || !live.isRunning()) {
          void this.reapChildFromLiveOrDisk(watcher, {
            aborted: false,
            forcedError: watcher.pendingError,
          });
        }
      }, 1500);
      return;
    }

    if (type === "prompt_done") {
      if (watcher.errorFallbackTimer) {
        clearTimeout(watcher.errorFallbackTimer);
        watcher.errorFallbackTimer = undefined;
      }
      const aborted = event.aborted === true;
      await this.reapChildFromLiveOrDisk(watcher, {
        aborted,
        forcedError: watcher.pendingError,
      });
      return;
    }

    if (type === "session_ended") {
      if (watcher.errorFallbackTimer) {
        clearTimeout(watcher.errorFallbackTimer);
        watcher.errorFallbackTimer = undefined;
      }
      await this.reapChildFromLiveOrDisk(watcher, {
        aborted: true,
        forcedError: watcher.pendingError || "子会话运行期间被关闭",
      });
    }
  }

  private async reapChildFromLiveOrDisk(
    watcher: ChildWatcher,
    flags: { aborted: boolean; forcedError?: string },
  ): Promise<void> {
    const slot = this.masters.get(watcher.masterSessionId);
    const record = this.getActiveChildRecord(watcher.masterSessionId, watcher.childSessionId);
    const live = resolveLivePiWebSession(watcher.childSessionId);

    let text = "";
    let status: Exclude<ChildStatus, "creating" | "running"> = "completed_idle";
    let error = flags.forcedError;

    if (live?.isAlive()) {
      const outcome = await readChildLastAssistantOutcome(watcher.childSessionId);
      text = outcome.text;
      if (flags.forcedError) {
        status = "failed";
      } else if (flags.aborted || outcome.stopReason === "aborted") {
        status = "stopped";
        error = outcome.errorMessage || "子会话已被中止";
      } else if (outcome.stopReason === "error") {
        status = "failed";
        error = outcome.errorMessage || "子会话推理失败";
      } else {
        status = "completed_idle";
      }
    } else {
      // 没有内存活对象：先跨 realm 探测，仍在运行时绝不收割。
      const running = await probeSessionRunning(watcher.childSessionId);
      if (running === true) return;

      const file = locateChildSessionFile(slot?.runtime?.sessionDir, watcher.childSessionId);
      const inspection = inspectChildJsonlFinalState(file);
      text = inspection.text;
      const age = Date.now() - (record?.updatedAt ?? record?.createdAt ?? 0);

      if (flags.forcedError) {
        status = "failed";
        error = flags.forcedError;
      } else if (inspection.kind === "completed") {
        status = "completed_idle";
      } else if (inspection.kind === "failed") {
        status = "failed";
        error = inspection.error;
      } else if (inspection.kind === "unknown") {
        // 证据不足（文件未落盘/刚创建）：宽限期内保持 running，超时后才判 stopped。
        if (age < CHILD_UNKNOWN_MAX_MS) {
          watcher.missCount = 0;
          return;
        }
        status = "stopped";
        error = inspection.error || "子会话长时间无落盘记录且未在运行";
      } else {
        status = "stopped";
        error = inspection.error || "子会话已中断";
      }
    }

    await this.finalizeChildDispatch({
      masterSessionId: watcher.masterSessionId,
      childSessionId: watcher.childSessionId,
      dispatchId: watcher.dispatchId,
      status,
      rawText: text,
      error,
    });
  }

  private enqueueCompletion(masterSessionId: string, item: CompletionItem): void {
    const slot = this.getOrCreateMasterSlot(masterSessionId);
    if (!slot.pendingBatch.some((existing) => existing.deliveryId === item.deliveryId)) {
      slot.pendingBatch.push(item);
    }

    if (slot.debounceTimer) {
      clearTimeout(slot.debounceTimer);
    }
    slot.debounceTimer = setTimeout(() => {
      slot.debounceTimer = undefined;
      void this.flushMasterCompletions(masterSessionId);
    }, this.debounceWindowMs);

    // 需要轮询来确认唤醒是否真的落盘（以及驱动升级重投）
    this.ensurePollLoop();
  }

  private async flushMasterCompletions(masterSessionId: string): Promise<void> {
    const slot = this.masters.get(masterSessionId);
    if (!slot || slot.flushing || slot.pendingBatch.length === 0) return;

    slot.flushing = true;
    const batch = slot.pendingBatch.splice(0, slot.pendingBatch.length);
    /** 主动暂缓的批次交给 poll 循环重试，不要用 400ms 防抖空转。 */
    let holdForRetry = false;

    try {
      let state = slot.runtime?.getState() ?? slot.lastKnownState;
      if (!state) {
        slot.pendingBatch.unshift(...batch);
        holdForRetry = true;
        return;
      }

      // 过滤掉可能已投递过的项
      const freshBatch = batch.filter((item) => !state!.deliveredIds.includes(item.deliveryId));
      if (freshBatch.length === 0) return;

      // 如果主会话处于普通模式（用户主动关闭了 /team-agent），只更新台账与轻提示，不唤醒 LLM
      if (!state.active) {
        for (const item of freshBatch) {
          state.deliveredIds.push(item.deliveryId);
        }
        this.persistAndRefreshMaster(slot, state);
        const labels = freshBatch.map((i) => `${i.sessionName} (${i.status})`).join("、");
        slot.runtime?.ctx.ui.notify(
          `Team Agent 子会话已结束：${labels}（当前为普通模式，未自动唤醒；可输入 /team-agent 恢复调度）`,
          "info",
        );
        return;
      }

      // 合批门槛 1：上一批唤醒还没落地时先攒着，避免同一波结果被拆成多个独立回合。
      if (slot.wakeAttempt && Date.now() - slot.wakeAttempt.sentAt < WAKE_ACK_TIMEOUT_MS) {
        slot.pendingBatch.unshift(...freshBatch);
        holdForRetry = true;
        return;
      }

      // 若主会话因空闲被回收，先通过探测/唤醒装载并等待新 runtime 注册
      if (!slot.runtime || !resolveLivePiWebSession(masterSessionId)?.isAlive()) {
        try {
          await ensureSessionAlive(masterSessionId);
          await this.waitForMasterRuntime(masterSessionId, 5000);
        } catch (error) {
          // 唤醒失败：放回队列以便后续重试
          slot.pendingBatch.unshift(...freshBatch);
          holdForRetry = true;
          console.error(
            `[pi-web-team-agent] 唤醒主会话 ${masterSessionId} 失败:`,
            error instanceof Error ? error.message : String(error),
          );
          return;
        }
      }

      const runtime = slot.runtime;
      if (!runtime) {
        slot.pendingBatch.unshift(...freshBatch);
        holdForRetry = true;
        return;
      }

      // 合批门槛 2：主会话仍在跑（连续工具调用 / 轮询）时不投递，等它空闲后一次性送达。
      // 持续忙碌超过 WAKE_HOLD_MAX_MS 则不再等待，保证回执不会饿死。
      const liveMaster = resolveLivePiWebSession(masterSessionId);
      const isBusy = !runtime.ctx.isIdle() || Boolean(liveMaster?.isRunning());
      if (isBusy) {
        slot.wakeHoldSince ??= Date.now();
        if (Date.now() - slot.wakeHoldSince < WAKE_HOLD_MAX_MS) {
          slot.pendingBatch.unshift(...freshBatch);
          holdForRetry = true;
          return;
        }
      }
      slot.wakeHoldSince = undefined;

      state = runtime.getState() ?? state;
      for (const item of freshBatch) {
        if (!state.deliveredIds.includes(item.deliveryId)) {
          state.deliveredIds.push(item.deliveryId);
        }
      }
      this.persistAndRefreshMaster(slot, state);

      const content = formatWakeBatchMessage(freshBatch, state);

      try {
        runtime.pi.sendMessage(
          {
            customType: TEAM_WAKE_MESSAGE_TYPE,
            content,
            display: true,
            details: {
              masterSessionId,
              groupNo: state.groupNo,
              batchCount: freshBatch.length,
              items: freshBatch.map((i) => ({
                deliveryId: i.deliveryId,
                childSessionId: i.childSessionId,
                label: i.label,
                sessionName: i.sessionName,
                role: i.role,
                status: i.status,
              })),
            },
          },
          {
            triggerTurn: true,
            // 永远用 steer：它在当前 assistant 轮的工具调用之后、下一次 LLM 调用之前送达。
            // followUp 要等“没有更多工具调用”，实测主会话长回合时会无限排队（回执延迟数分钟）。
            deliverAs: "steer" as const,
          },
        );
      } catch (error) {
        // 投递失败：撤销已记账的 deliveredIds，放回队列下一轮重试
        state.deliveredIds = state.deliveredIds.filter(
          (id) => !freshBatch.some((item) => item.deliveryId === id),
        );
        this.persistAndRefreshMaster(slot, state);
        slot.pendingBatch.unshift(...freshBatch);
        holdForRetry = true;
        console.error(
          `[pi-web-team-agent] 向主会话 ${masterSessionId} 投递唤醒消息失败:`,
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      // 登记待确认投递：消息可能因会话重载而静默丢失，由 poll 循环兜底重投。
      slot.wakeAttempt = {
        deliveryIds: freshBatch.map((item) => item.deliveryId),
        sentAt: Date.now(),
      };
    } finally {
      slot.flushing = false;
      // 主动暂缓的批次由 poll 循环重试；只有 flush 期间新到达的完成项才走 400ms 防抖
      if (!holdForRetry && slot.pendingBatch.length > 0 && !slot.debounceTimer) {
        slot.debounceTimer = setTimeout(() => {
          slot.debounceTimer = undefined;
          void this.flushMasterCompletions(masterSessionId);
        }, this.debounceWindowMs);
      }
    }
  }

  /** 由 poll 循环驱动：主会话空闲后把暂缓的完成项一次性送达。 */
  private retryPendingFlushes(): void {
    for (const [masterSessionId, slot] of this.masters) {
      if (slot.pendingBatch.length === 0 || slot.flushing || slot.debounceTimer) continue;
      if (slot.wakeAttempt && Date.now() - slot.wakeAttempt.sentAt < WAKE_ACK_TIMEOUT_MS) continue;
      void this.flushMasterCompletions(masterSessionId);
    }
  }

  private async waitForMasterRuntime(masterSessionId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.masters.get(masterSessionId)?.runtime) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private ensurePollLoop(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      this.checkWakeAcknowledgements();
      this.retryPendingFlushes();
      void this.pollRunningChildren();
    }, this.pollIntervalMs);
    if (typeof this.pollTimer.unref === "function") {
      this.pollTimer.unref();
    }
  }

  /**
   * 唤醒投递确认：消息在会话重载时可能被静默丢弃。
   * 在主会话 .jsonl 中查找本次投递的 deliveryId：已落盘 → 解除暂缓；超时仍未落盘 → 清空并交给下一轮重投。
   * 由于统一使用 steer 投递，这里不再需要 followUp → steer 的升级路径。
   */
  private checkWakeAcknowledgements(): void {
    for (const [masterSessionId, slot] of this.masters) {
      const attempt = slot.wakeAttempt;
      if (!attempt) continue;

      const sessionFile = slot.runtime?.sessionFile;
      if (sessionFile && existsSync(sessionFile)) {
        try {
          const content = readFileSync(sessionFile, "utf8");
          const acknowledged = attempt.deliveryIds.every((id) => content.includes(id));
          if (acknowledged) {
            slot.wakeAttempt = undefined;
            slot.wakeHoldSince = undefined;
            continue;
          }
        } catch {
          // 读取失败按“未确认”处理
        }
      }

      const age = Date.now() - attempt.sentAt;
      if (age < WAKE_ACK_TIMEOUT_MS) continue;

      if (sessionFile) {
        console.error(
          `[pi-web-team-agent] 主会话 ${masterSessionId} 的唤醒消息 ${age}ms 内仍未落盘：`
          + attempt.deliveryIds.join(","),
        );
      }
      // 解除暂缓：若消息确实丢了，下一批完成项会把结果重新带出来。
      slot.wakeAttempt = undefined;
      slot.wakeHoldSince = undefined;
    }
  }

  private async pollRunningChildren(): Promise<void> {
    if (this.childWatchers.size === 0) return;

    for (const watcher of [...this.childWatchers.values()]) {
      const record = this.getActiveChildRecord(watcher.masterSessionId, watcher.childSessionId);
      if (
        !record
        || (record.status !== "running" && record.status !== "creating")
        || record.activeDispatchId !== watcher.dispatchId
      ) {
        this.unwatchChild(watcher.childSessionId);
        continue;
      }

      // 刚派发的子会话给足启动缓冲，避免在 prompt 真正进入 isRunning 前误收割。
      if (Date.now() - record.updatedAt < CHILD_START_GRACE_MS) continue;

      const live = resolveLivePiWebSession(watcher.childSessionId);
      if (live?.isAlive()) {
        if (live.isRunning()) {
          watcher.missCount = 0;
          watcher.firstMissAt = undefined;
        } else {
          await this.reapChildFromLiveOrDisk(watcher, {
            aborted: false,
            forcedError: watcher.pendingError,
          });
        }
        continue;
      }

      // 跨 realm 存活探测：探测失败(null) 绝不判死；连续多次失败才收割。
      const running = await probeSessionRunning(watcher.childSessionId);
      if (running === true) {
        watcher.missCount = 0;
        watcher.firstMissAt = undefined;
        continue;
      }

      watcher.missCount += 1;
      watcher.firstMissAt ??= Date.now();
      if (running === false || watcher.missCount >= CHILD_MISS_THRESHOLD) {
        await this.reapChildFromLiveOrDisk(watcher, {
          aborted: false,
          forcedError: watcher.pendingError,
        });
      }
    }
  }

}

export function formatWakeBatchMessage(
  batch: readonly CompletionItem[],
  state: TeamMasterState,
  snapshotAt = Date.now(),
): string {
  const header = batch.length === 1
    ? `### 子会话任务回执：${batch[0].sessionName} [${batch[0].status}]`
    : `### 子会话合批回执（共 ${batch.length} 个子会话结束本轮）`;

  const sections: string[] = [header];

  for (const item of batch) {
    const lines: string[] = [
      `#### ${item.sessionName}（role=${item.role} | model=${item.model} | thinking=${item.thinking} | 第${item.dispatchCount}轮）`,
      `- **状态**：\`${item.status}\` | **sessionId**：\`${item.childSessionId}\``,
    ];
    if (item.error) {
      lines.push(`- **异常/中止说明**：${item.error}`);
    }
    if (item.summaryText) {
      lines.push(`- **输出摘要**：\n\n${item.summaryText}`);
    } else {
      lines.push(`- **输出摘要**：（该子会话本轮未产出文本回复）`);
    }
    sections.push(lines.join("\n"));
  }

  sections.push("---");
  // 宿主重启导致的中断不是任务失败，必须明确提示，否则主会话会无意义地重派
  const hostRestartedCount = batch.filter((item) => (item.error ?? "").includes("宿主进程已重启")).length;
  if (hostRestartedCount > 0) {
    sections.push(
      `> ⚠️ 其中 ${hostRestartedCount} 个子会话是 **宿主进程重启** 导致中断（不是任务失败）。重跑前请先向用户确认，避免无谓重派。`,
    );
  }
  const snapshotTime = new Date(snapshotAt).toLocaleTimeString("zh-CN", { hour12: false });
  sections.push(
    `> 台账快照时间：${snapshotTime}。消息可能延迟送达（主会话忙时暂缓合批），实时状态请以 \`team_status\` 为准，不要拿本快照当瞬时状态。`,
  );
  sections.push(formatLedgerSnapshot(state));
  sections.push(
    "请结合以上结果与实时台账自主决策：如需修正或继续深化，可用 `team_reuse` 复用原子会话；如需拆分新任务，可用 `team_spawn`；如还有其余 `running` 子会话需等待，请向用户简短同步进度后直接结束本轮等待自动唤醒；如全部子任务已完成，请整合交付最终答复。",
  );

  return sections.join("\n\n");
}

export function getTeamCoordinator(): TeamCoordinator {
  const store = globalThis as Record<PropertyKey, unknown>;
  let instance = store[COORDINATOR_SYMBOL] as TeamCoordinator | undefined;
  if (!instance) {
    instance = new TeamCoordinator();
    store[COORDINATOR_SYMBOL] = instance;
  }
  return instance;
}
