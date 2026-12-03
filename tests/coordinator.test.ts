import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveLivePiWebSession, type PiWebSessionLike } from "../src/bridge/pi-web-bridge.ts";
import { TeamCoordinator, formatWakeBatchMessage } from "../src/orchestrator/coordinator.ts";
import {
  createInitialMasterState,
  makeDispatchId,
  TEAM_WAKE_MESSAGE_TYPE,
  type TeamChildRecord,
  type TeamMasterState,
} from "../src/state/session-state.ts";

function makeFakeLiveSession(params: {
  sessionId: string;
  running?: boolean;
  lastText?: string;
  stopReason?: string;
  errorMessage?: string;
}) {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  let alive = true;
  let running = params.running ?? true;

  const session: PiWebSessionLike & {
    emit(event: Record<string, unknown>): void;
    setRunning(next: boolean): void;
    setAlive(next: boolean): void;
  } = {
    sessionId: params.sessionId,
    isAlive: () => alive,
    isRunning: () => running,
    async send(cmd: Record<string, unknown>) {
      if (cmd.type === "get_last_assistant_text") {
        return { text: params.lastText ?? "" };
      }
      return null;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    inner: {
      getLastAssistantText: () => params.lastText ?? "",
      agent: {
        state: {
          messages: [
            {
              role: "assistant",
              stopReason: params.stopReason ?? "stop",
              errorMessage: params.errorMessage,
            },
          ],
        },
      },
    },
    emit(event) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    setRunning(next) {
      running = next;
    },
    setAlive(next) {
      alive = next;
    },
  };

  return session;
}

function makeMasterHarness(params: {
  masterSessionId: string;
  cwd: string;
  sessionDir?: string;
  isIdle?: boolean;
  /** 可变的空闲状态引用，供“忙 → 空闲”用例切换。 */
  isIdleRef?: { value: boolean };
  children: TeamChildRecord[];
}) {
  let state: TeamMasterState = createInitialMasterState({
    masterSessionId: params.masterSessionId,
    cwd: params.cwd,
    groupNo: 1,
  });
  state.children = params.children;
  state.nextSeq = params.children.length + 1;

  const sentMessages: Array<{
    message: Record<string, unknown>;
    options?: Record<string, unknown>;
  }> = [];

  const pi = {
    sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>) {
      sentMessages.push({ message, options });
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    isIdle: () => (params.isIdleRef ? params.isIdleRef.value : (params.isIdle ?? true)),
    ui: {
      notify() {},
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    sentMessages,
    getState: () => state,
    saveState: (next: TeamMasterState) => {
      state = next;
    },
  };
}

test("Coordinator 400ms 防抖合批：两个子会话 30ms 内先后完成合并为单条唤醒消息且附带实时台账", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const masterSession = makeFakeLiveSession({ sessionId: "master-1", running: false });
  const c1Session = makeFakeLiveSession({ sessionId: "child-1", running: true, lastText: "后端接口已完成" });
  const c2Session = makeFakeLiveSession({ sessionId: "child-2", running: true, lastText: "前端页面已完成" });
  (globalThis as Record<string, unknown>).__piSessions = new Map([
    ["master-1", masterSession],
    ["child-1", c1Session],
    ["child-2", c2Session],
  ]);

  const coordinator = new TeamCoordinator({ debounceWindowMs: 80 });
  try {
    const c1: TeamChildRecord = {
      sessionId: "child-1",
      masterSessionId: "master-1",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "后端接口",
      sessionName: "1-1.后端接口",
      role: "backend",
      model: "cpa/gemini-4-neon-xhigh",
      thinking: "max",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-1", 1),
      lastTaskSummary: "写后端",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const c2: TeamChildRecord = {
      ...c1,
      sessionId: "child-2",
      seq: 2,
      label: "1-2",
      title: "前端页面",
      sessionName: "1-2.前端页面",
      role: "frontend",
      activeDispatchId: makeDispatchId("child-2", 1),
    };

    const harness = makeMasterHarness({
      masterSessionId: "master-1",
      cwd: "F:/code/pi-web-team-agent",
      children: [c1, c2],
    });

    coordinator.registerMasterRuntime({
      masterSessionId: "master-1",
      cwd: "F:/code/pi-web-team-agent",
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });

    coordinator.watchChildDispatch({
      masterSessionId: "master-1",
      childSessionId: "child-1",
      dispatchId: c1.activeDispatchId!,
      liveSession: c1Session,
    });
    coordinator.watchChildDispatch({
      masterSessionId: "master-1",
      childSessionId: "child-2",
      dispatchId: c2.activeDispatchId!,
      liveSession: c2Session,
    });

    c1Session.setRunning(false);
    c1Session.emit({ type: "prompt_done" });

    await new Promise((r) => setTimeout(r, 25));
    c2Session.setRunning(false);
    c2Session.emit({ type: "prompt_done" });

    await new Promise((r) => setTimeout(r, 150));

    assert.equal(harness.sentMessages.length, 1, "应合并为 1 条唤醒消息");
    const delivered = harness.sentMessages[0];
    assert.equal(delivered.message.customType, TEAM_WAKE_MESSAGE_TYPE);
    assert.equal(delivered.options?.triggerTurn, true);
    assert.equal(delivered.options?.deliverAs, "steer");

    const content = String(delivered.message.content);
    assert.ok(content.includes("1-1.后端接口"));
    assert.ok(content.includes("1-2.前端页面"));
    assert.ok(content.includes("[当前团队实时台账]"));
    assert.equal(c1.activeDispatchId, undefined);
    assert.equal(c2.activeDispatchId, undefined);

    // 模拟用户在左侧边栏手动私聊已完成的子会话 child-1：不得再次唤醒主会话！
    c1Session.emit({ type: "prompt_done" });
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(harness.sentMessages.length, 1, "边栏私聊不得误唤醒主会话");
  } finally {
    coordinator.disposeAllTimers();
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("Coordinator 正确关联 prompt_error 后紧跟 prompt_done 判定为 failed", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const masterSession = makeFakeLiveSession({ sessionId: "master-err", running: false });
  const childSession = makeFakeLiveSession({ sessionId: "child-err", running: true, lastText: "" });
  (globalThis as Record<string, unknown>).__piSessions = new Map([
    ["master-err", masterSession],
    ["child-err", childSession],
  ]);

  const coordinator = new TeamCoordinator({ debounceWindowMs: 40 });
  try {
    const child: TeamChildRecord = {
      sessionId: "child-err",
      masterSessionId: "master-err",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "出错任务",
      sessionName: "1-1.出错任务",
      role: "backend",
      model: "cpa/gemini-4-neon-xhigh",
      thinking: "max",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-err", 1),
      lastTaskSummary: "测试错误",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const harness = makeMasterHarness({
      masterSessionId: "master-err",
      cwd: "F:/code/pi-web-team-agent",
      children: [child],
    });
    coordinator.registerMasterRuntime({
      masterSessionId: "master-err",
      cwd: "F:/code/pi-web-team-agent",
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });
    coordinator.watchChildDispatch({
      masterSessionId: "master-err",
      childSessionId: "child-err",
      dispatchId: child.activeDispatchId!,
      liveSession: childSession,
    });

    childSession.emit({ type: "prompt_error", errorMessage: "Model not found: bad/model" });
    childSession.setRunning(false);
    childSession.emit({ type: "prompt_done" });

    await new Promise((r) => setTimeout(r, 100));

    assert.equal(child.status, "failed");
    assert.equal(child.lastError, "Model not found: bad/model");
    assert.equal(harness.sentMessages.length, 1);
    assert.ok(String(harness.sentMessages[0].message.content).includes("Model not found: bad/model"));
  } finally {
    coordinator.disposeAllTimers();
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("reconcileMasterChildrenOnRestore 将重启孤儿 running 子会话修正为 stopped 并释放保活", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const masterSession = makeFakeLiveSession({ sessionId: "master-rst", running: false });
  (globalThis as Record<string, unknown>).__piSessions = new Map([["master-rst", masterSession]]);

  const dir = mkdtempSync(join(tmpdir(), "team-agent-orphan-"));
  const coordinator = new TeamCoordinator({ debounceWindowMs: 40 });
  try {
    // 写入未完成的子会话 .jsonl（最后一条是 user 消息，模拟进程重启中断）
    writeFileSync(
      join(dir, "2026-12-01_child-orphan.jsonl"),
      JSON.stringify({ type: "message", message: { role: "user", content: "do work" } }),
      "utf8",
    );

    const orphanChild: TeamChildRecord = {
      sessionId: "child-orphan",
      masterSessionId: "master-rst",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "重启中断任务",
      sessionName: "1-1.重启中断任务",
      role: "backend",
      model: "cpa/gemini-4-neon-xhigh",
      thinking: "max",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-orphan", 1),
      lastTaskSummary: "do work",
      createdAt: Date.now() - 5000,
      updatedAt: Date.now() - 5000,
    };

    const harness = makeMasterHarness({
      masterSessionId: "master-rst",
      cwd: dir,
      sessionDir: dir,
      children: [orphanChild],
    });
    // 模拟“上一宿主进程”留下的状态：bootId 与当前进程不同，才允许判定孤儿。
    harness.getState().hostBootId = "previous-host-boot";
    coordinator.registerMasterRuntime({
      masterSessionId: "master-rst",
      cwd: dir,
      sessionDir: dir,
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });

    await coordinator.reconcileMasterChildrenOnRestore("master-rst");
    assert.equal(orphanChild.status, "stopped");
    assert.equal(orphanChild.activeDispatchId, undefined);
    assert.ok(orphanChild.lastError?.includes("重启"));

    await new Promise((r) => setTimeout(r, 100));
    assert.equal(harness.sentMessages.length, 1);
    // 冲刷完成后主会话不再被孤儿永久保活
    assert.equal(coordinator.isMasterLivenessActive("master-rst"), false);
  } finally {
    coordinator.disposeAllTimers();
    rmSync(dir, { recursive: true, force: true });
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("reconcile 不再把新鲜子会话当成重启孤儿（同宿主 + 文件未落盘保持 running）", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const masterSession = makeFakeLiveSession({ sessionId: "master-fresh", running: false });
  (globalThis as Record<string, unknown>).__piSessions = new Map([["master-fresh", masterSession]]);

  const dir = mkdtempSync(join(tmpdir(), "team-agent-fresh-"));
  const coordinator = new TeamCoordinator({ debounceWindowMs: 40 });
  try {
    const freshChild: TeamChildRecord = {
      sessionId: "child-fresh",
      masterSessionId: "master-fresh",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "刚派发",
      sessionName: "1-1.刚派发",
      role: "free-chore",
      model: "huawei-252/workbuddy/hy4flash-free",
      thinking: "high",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-fresh", 1),
      lastTaskSummary: "刚派发",
      createdAt: Date.now() - 2000,
      updatedAt: Date.now() - 2000,
    };

    const harness = makeMasterHarness({
      masterSessionId: "master-fresh",
      cwd: dir,
      sessionDir: dir,
      children: [freshChild],
    });
    coordinator.registerMasterRuntime({
      masterSessionId: "master-fresh",
      cwd: dir,
      sessionDir: dir,
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });

    // 同宿主进程（hostBootId 一致）+ 子会话 .jsonl 尚未落盘
    await coordinator.reconcileMasterChildrenOnRestore("master-fresh");
    assert.equal(freshChild.status, "running", "新鲜子会话不得被判死");
    assert.equal(freshChild.activeDispatchId, makeDispatchId("child-fresh", 1));
    assert.equal(freshChild.lastError, undefined);
  } finally {
    coordinator.disposeAllTimers();
    rmSync(dir, { recursive: true, force: true });
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("收割器在落盘文件缺失时不再直接判 stopped（unknown 保持运行）", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  (globalThis as Record<string, unknown>).__piSessions = new Map();

  const dir = mkdtempSync(join(tmpdir(), "team-agent-unknown-"));
  const coordinator = new TeamCoordinator({ debounceWindowMs: 40 });
  try {
    const child: TeamChildRecord = {
      sessionId: "child-unknown",
      masterSessionId: "master-unknown",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "无落盘",
      sessionName: "1-1.无落盘",
      role: "free-chore",
      model: "huawei-252/workbuddy/hy4flash-free",
      thinking: "high",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-unknown", 1),
      lastTaskSummary: "无落盘",
      createdAt: Date.now() - 4000,
      updatedAt: Date.now() - 4000,
    };
    const harness = makeMasterHarness({
      masterSessionId: "master-unknown",
      cwd: dir,
      sessionDir: dir,
      children: [child],
    });
    coordinator.registerMasterRuntime({
      masterSessionId: "master-unknown",
      cwd: dir,
      sessionDir: dir,
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });

    // 直接调用私有收割器，模拟 poll 在文件缺失时触发
    const reap = (coordinator as unknown as {
      reapChildFromLiveOrDisk: (
        watcher: { childSessionId: string; masterSessionId: string; dispatchId: string; missCount: number },
        flags: { aborted: boolean; forcedError?: string },
      ) => Promise<void>;
    }).reapChildFromLiveOrDisk.bind(coordinator);

    await reap(
      { childSessionId: child.sessionId, masterSessionId: child.masterSessionId, dispatchId: child.activeDispatchId!, missCount: 1 },
      { aborted: false },
    );

    assert.equal(child.status, "running", "文件未落盘不能直接判 stopped");
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    coordinator.disposeAllTimers();
    rmSync(dir, { recursive: true, force: true });
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("resolveLivePiWebSession 能通过 __piStartRegisteredIds 反查占位 id 注册的子会话", () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const prevStartIds = (globalThis as Record<string, unknown>).__piStartRegisteredIds;
  const childSession = makeFakeLiveSession({ sessionId: "real-child-1", running: true });
  (globalThis as Record<string, unknown>).__piSessions = new Map([
    ["__new__placeholder-1", childSession],
  ]);
  (globalThis as Record<string, unknown>).__piStartRegisteredIds = new Map([
    ["__new__placeholder-1", "real-child-1"],
  ]);
  try {
    const resolved = resolveLivePiWebSession("real-child-1");
    assert.equal(resolved, childSession, "应能反查到占位 id 下的活会话对象");
    assert.equal(resolveLivePiWebSession("unknown-id"), undefined);
  } finally {
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
    (globalThis as Record<string, unknown>).__piStartRegisteredIds = prevStartIds;
  }
});

test("唤醒投递确认：主会话 .jsonl 中出现 deliveryId 后清除待确认状态", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const masterSession = makeFakeLiveSession({ sessionId: "master-ack", running: false });
  const childSession = makeFakeLiveSession({ sessionId: "child-ack", running: true, lastText: "完成" });
  (globalThis as Record<string, unknown>).__piSessions = new Map([
    ["master-ack", masterSession],
    ["child-ack", childSession],
  ]);

  const dir = mkdtempSync(join(tmpdir(), "team-agent-ack-"));
  const sessionFile = join(dir, "master.jsonl");
  writeFileSync(sessionFile, "", "utf8");

  const coordinator = new TeamCoordinator({ debounceWindowMs: 30 });
  try {
    const child: TeamChildRecord = {
      sessionId: "child-ack",
      masterSessionId: "master-ack",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "确认测试",
      sessionName: "1-1.确认测试",
      role: "free-chore",
      model: "huawei-252/workbuddy/hy4flash-free",
      thinking: "high",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-ack", 1),
      lastTaskSummary: "确认测试",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const harness = makeMasterHarness({
      masterSessionId: "master-ack",
      cwd: dir,
      sessionDir: dir,
      children: [child],
    });
    coordinator.registerMasterRuntime({
      masterSessionId: "master-ack",
      cwd: dir,
      sessionDir: dir,
      sessionFile,
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });
    coordinator.watchChildDispatch({
      masterSessionId: "master-ack",
      childSessionId: "child-ack",
      dispatchId: child.activeDispatchId!,
      sessionFile,
      liveSession: childSession,
    });

    childSession.setRunning(false);
    childSession.emit({ type: "prompt_done" });
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(harness.sentMessages.length, 1, "应已投递一次唤醒");
    const internal = coordinator as unknown as {
      masters: Map<string, { wakeAttempt?: { deliveryIds: string[] } }>;
      checkWakeAcknowledgements: () => void;
    };
    const slot = internal.masters.get("master-ack");
    assert.ok(slot?.wakeAttempt, "投递后应登记待确认");

    // 模拟消息成功落盘
    writeFileSync(sessionFile, `{"type":"message","details":{"deliveryId":"${child.sessionId}:1"}}\n`, "utf8");
    internal.checkWakeAcknowledgements();
    assert.equal(slot?.wakeAttempt, undefined, "确认落盘后应清除待确认状态");
    assert.equal(harness.sentMessages.length, 1, "确认后不得重复投递");
  } finally {
    coordinator.disposeAllTimers();
    rmSync(dir, { recursive: true, force: true });
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("主会话忙碌时暂缓投递，空闲后合并为单条 steer 唤醒（不再每条回执触发一个回合）", async () => {
  const prevRegistry = (globalThis as Record<string, unknown>).__piSessions;
  const masterSession = makeFakeLiveSession({ sessionId: "master-hold", running: true });
  const c1Session = makeFakeLiveSession({ sessionId: "child-hold-1", running: true, lastText: "A 完成" });
  const c2Session = makeFakeLiveSession({ sessionId: "child-hold-2", running: true, lastText: "B 完成" });
  (globalThis as Record<string, unknown>).__piSessions = new Map([
    ["master-hold", masterSession],
    ["child-hold-1", c1Session],
    ["child-hold-2", c2Session],
  ]);

  const idleRef = { value: false };
  const coordinator = new TeamCoordinator({ debounceWindowMs: 30, pollIntervalMs: 40 });
  try {
    const base: TeamChildRecord = {
      sessionId: "child-hold-1",
      masterSessionId: "master-hold",
      groupNo: 1,
      seq: 1,
      label: "1-1",
      title: "会话A",
      sessionName: "1-1.会话A",
      role: "free-chore",
      model: "huawei-252/workbuddy/hy4flash-free",
      thinking: "high",
      status: "running",
      dispatchCount: 1,
      activeDispatchId: makeDispatchId("child-hold-1", 1),
      lastTaskSummary: "A",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const second: TeamChildRecord = {
      ...base,
      sessionId: "child-hold-2",
      seq: 2,
      label: "1-2",
      title: "会话B",
      sessionName: "1-2.会话B",
      activeDispatchId: makeDispatchId("child-hold-2", 1),
    };

    const harness = makeMasterHarness({
      masterSessionId: "master-hold",
      cwd: "/tmp/team-agent-hold",
      isIdleRef: idleRef,
      children: [base, second],
    });
    coordinator.registerMasterRuntime({
      masterSessionId: "master-hold",
      cwd: "/tmp/team-agent-hold",
      pi: harness.pi,
      ctx: harness.ctx,
      getState: harness.getState,
      saveState: harness.saveState,
      refreshUI: () => {},
    });
    coordinator.watchChildDispatch({
      masterSessionId: "master-hold",
      childSessionId: "child-hold-1",
      dispatchId: base.activeDispatchId!,
      liveSession: c1Session,
    });
    coordinator.watchChildDispatch({
      masterSessionId: "master-hold",
      childSessionId: "child-hold-2",
      dispatchId: second.activeDispatchId!,
      liveSession: c2Session,
    });

    c1Session.setRunning(false);
    c1Session.emit({ type: "prompt_done" });
    await new Promise((r) => setTimeout(r, 110));
    c2Session.setRunning(false);
    c2Session.emit({ type: "prompt_done" });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(harness.sentMessages.length, 0, "主会话忙时不得把回执拆成多条投递");
    assert.equal(base.status, "completed_idle");
    assert.equal(second.status, "completed_idle");

    // 主会话回合结束 → poll 循环把两条完成项合成一条唤醒
    idleRef.value = true;
    masterSession.setRunning(false);
    await new Promise((r) => setTimeout(r, 250));

    assert.equal(harness.sentMessages.length, 1, "空闲后应只投递 1 条合并唤醒");
    const delivered = harness.sentMessages[0];
    assert.equal(delivered.options?.deliverAs, "steer", "不得再用 followUp（长回合会无限排队）");
    assert.equal(delivered.options?.triggerTurn, true);
    const content = String(delivered.message.content);
    assert.ok(content.includes("1-1.会话A"));
    assert.ok(content.includes("1-2.会话B"));
    assert.ok(content.includes("台账快照时间"), "唤醒里必须标注快照时间，避免误当实时状态");
  } finally {
    coordinator.disposeAllTimers();
    (globalThis as Record<string, unknown>).__piSessions = prevRegistry;
  }
});

test("宿主重启导致的中断在唤醒里标注为非任务失败（避免主会话盲目重派）", () => {
  const state = createInitialMasterState({ masterSessionId: "m-restart", cwd: "/tmp/team-agent-wake", groupNo: 1 });
  const message = formatWakeBatchMessage(
    [
      {
        deliveryId: "child-x:1",
        childSessionId: "child-x",
        label: "1-1",
        sessionName: "1-1.压测会话",
        role: "free-chore",
        model: "huawei-252/workbuddy/hy4flash-free",
        thinking: "high",
        dispatchCount: 1,
        status: "stopped",
        summaryText: "",
        truncated: false,
        error: "宿主进程已重启，运行中的子会话任务已中断",
        completedAt: Date.now(),
      },
    ],
    state,
  );
  assert.ok(message.includes("不是任务失败"), "必须明确区分宿主重启与任务失败");
  assert.ok(message.includes("向用户确认"));
  assert.ok(message.includes("台账快照时间"));
});
