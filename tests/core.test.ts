import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildMasterStaticOrchestratorSection,
  checkToolCallGuard,
  filterSelectedToolsForSession,
  TEAM_TOOL_NAMES,
} from "../src/policy/guard.ts";
import {
  buildRoleToolPolicy,
  discoverRoles,
  parseMarkdownFrontmatter,
  resolveRoleModelAndThinking,
  splitModelSpec,
} from "../src/roles/role-registry.ts";
import { isAgentBusyError } from "../src/bridge/pi-web-bridge.ts";
import {
  allocateWorkspaceGroupNo,
  countActiveChildren,
  createInitialMasterState,
  formatChildSessionName,
  formatLedgerSnapshot,
  formatMasterSessionName,
  inspectChildJsonlFinalState,
  looksLikeChildSessionName,
  reconstructStateFromBranch,
  releaseChildSlot,
  reserveChildSlot,
  sanitizeShortTitle,
  TEAM_CHILD_ENTRY_TYPE,
  TEAM_STATE_ENTRY_TYPE,
  type TeamChildBinding,
} from "../src/state/session-state.ts";

test("splitModelSpec 正确按首个斜杠拆分多斜杠模型名", () => {
  assert.deepEqual(splitModelSpec("huawei-252/workbuddy/deepseek-v4.1-flash"), {
    provider: "huawei-252",
    modelId: "workbuddy/deepseek-v4.1-flash",
  });
  assert.deepEqual(splitModelSpec("cpa/gemini-4-neon-xhigh"), {
    provider: "cpa",
    modelId: "gemini-4-neon-xhigh",
  });
  assert.equal(splitModelSpec("no-slash"), null);
  assert.equal(splitModelSpec("/leading"), null);
});

test("parseMarkdownFrontmatter 与 buildRoleToolPolicy 兼容 excludeTools / disallowed_tools / mcp / codemode", () => {
  const md = `---
name: reviewer
description: 只读代码审查专家
tools: read, grep, find, ls, watchdog_diff
disallowed_tools: write, edit, ext:danger-ext
excludeTools: bash
mcp: off
codemode: off
load_extensions: false
thinking: high
---

请只读审查代码。`;

  const { data, body } = parseMarkdownFrontmatter(md);
  assert.equal(data.name, "reviewer");
  assert.equal(body, "请只读审查代码。");

  const policy = buildRoleToolPolicy(data);
  assert.equal(policy.allowAllBuiltins, false);
  assert.deepEqual(policy.allowedBuiltins, ["read", "grep", "find", "ls", "watchdog_diff"]);
  assert.ok(policy.deniedTools.includes("write"));
  assert.ok(policy.deniedTools.includes("edit"));
  assert.ok(policy.deniedTools.includes("bash"));
  assert.deepEqual(policy.deniedExtensionSelectors, ["danger-ext"]);
  assert.equal(policy.mcpEnabled, false);
  assert.equal(policy.codemodeMode, "off");
  assert.equal(policy.loadExtensions, false);
});

test("三态工具路由矩阵：normal / team_master / team_child 含严格防嵌套与只读裁剪", () => {
  const allCandidate = [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "mcp__qzrj_db__query",
    "codemode",
    "subagent",
    "subagents_enable",
    "bg_wait",
    "Agent",
    "get_subagent_result",
    "steer_subagent",
    ...TEAM_TOOL_NAMES,
  ];

  // normal 隐藏 team_*，保留原生工具
  const normalTools = filterSelectedToolsForSession({
    roleKind: "normal",
    selectedTools: allCandidate,
  });
  assert.ok(!normalTools.includes("team_spawn"));
  assert.ok(normalTools.includes("subagent"));

  // team_master 独占 team_*，屏蔽 subagent / Agent 等递归工具
  const masterTools = filterSelectedToolsForSession({
    roleKind: "team_master",
    selectedTools: allCandidate,
  });
  assert.ok(masterTools.includes("team_spawn"));
  assert.ok(!masterTools.includes("subagent"));
  assert.ok(!masterTools.includes("Agent"));
  assert.ok(!masterTools.includes("bg_wait"));

  const blockedInMaster = checkToolCallGuard({
    roleKind: "team_master",
    toolName: "subagent",
  });
  assert.equal(blockedInMaster?.block, true);

  // team_child 只读角色 reviewer：禁止写文件、禁止 mcp、禁止 codemode、严格禁止任何嵌套工具
  const reviewerBinding: TeamChildBinding = {
    version: 1,
    masterSessionId: "m-1",
    childSessionId: "c-1",
    groupNo: 1,
    seq: 1,
    label: "1-1",
    title: "审查改动",
    sessionName: "1-1.审查改动",
    role: "reviewer",
    roleSystemPrompt: "只读审查",
    toolPolicy: buildRoleToolPolicy({
      tools: "read, grep, find, ls",
      mcp: "off",
      codemode: "off",
      load_extensions: false,
    }),
    strictNoNesting: true,
    createdAt: Date.now(),
  };

  const childTools = filterSelectedToolsForSession({
    roleKind: "team_child",
    selectedTools: allCandidate,
    childBinding: reviewerBinding,
  });
  assert.deepEqual(childTools, ["read", "grep"]);
  assert.equal(
    checkToolCallGuard({ roleKind: "team_child", toolName: "write", childBinding: reviewerBinding })?.block,
    true,
  );
  assert.equal(
    checkToolCallGuard({ roleKind: "team_child", toolName: "codemode", childBinding: reviewerBinding })?.block,
    true,
  );
  assert.equal(
    checkToolCallGuard({ roleKind: "team_child", toolName: "mcp__qzrj_db__query", childBinding: reviewerBinding })?.block,
    true,
  );
  assert.equal(
    checkToolCallGuard({ roleKind: "team_child", toolName: "team_spawn", childBinding: reviewerBinding })?.block,
    true,
  );
  assert.equal(
    checkToolCallGuard({ roleKind: "team_child", toolName: "subagent", childBinding: reviewerBinding })?.block,
    true,
  );

  // backend 角色开启 mcp=on、关闭 codemode=off
  const backendBinding: TeamChildBinding = {
    ...reviewerBinding,
    role: "backend",
    toolPolicy: buildRoleToolPolicy({
      tools: "read, bash, edit, write, grep, find, ls",
      mcp: "on",
      codemode: "off",
      load_extensions: true,
    }),
  };
  const backendTools = filterSelectedToolsForSession({
    roleKind: "team_child",
    selectedTools: allCandidate,
    childBinding: backendBinding,
  });
  assert.ok(backendTools.includes("write"));
  assert.ok(backendTools.includes("mcp__qzrj_db__query"));
  assert.ok(!backendTools.includes("codemode"));
  assert.ok(!backendTools.includes("team_spawn"));
  assert.ok(!backendTools.includes("subagent"));
  assert.ok(!backendTools.includes("Agent"));
});

test("allocateWorkspaceGroupNo 内存占位锁防同工作区并发重号 + 识别磁盘已有组号", () => {
  const dir = mkdtempSync(join(tmpdir(), "team-agent-groups-"));
  try {
    writeFileSync(
      join(dir, "existing.jsonl"),
      `${JSON.stringify({ type: "custom", customType: TEAM_STATE_ENTRY_TYPE, data: { groupNo: 2 } })}\n`,
      "utf8",
    );

    const reserved = new Map<string, Set<number>>();
    const g1 = allocateWorkspaceGroupNo({ cwd: dir, sessionDir: dir, allocatedGroupsByCwd: reserved });
    const g2 = allocateWorkspaceGroupNo({ cwd: dir, sessionDir: dir, allocatedGroupsByCwd: reserved });
    assert.equal(g1, 3);
    assert.equal(g2, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectChildJsonlFinalState 准确区分正常完结、工具悬空孤儿、用户末条孤儿与错误中止", () => {
  const dir = mkdtempSync(join(tmpdir(), "team-agent-jsonl-"));
  try {
    const completedFile = join(dir, "completed.jsonl");
    writeFileSync(
      completedFile,
      [
        JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "全部完成" }] },
        }),
      ].join("\n"),
      "utf8",
    );
    assert.deepEqual(inspectChildJsonlFinalState(completedFile), {
      kind: "completed",
      text: "全部完成",
    });

    const toolOrphanFile = join(dir, "tool-orphan.jsonl");
    writeFileSync(
      toolOrphanFile,
      [
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc1", name: "bash" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );
    assert.equal(inspectChildJsonlFinalState(toolOrphanFile).kind, "interrupted_orphan");

    const userTailFile = join(dir, "user-tail.jsonl");
    writeFileSync(
      userTailFile,
      JSON.stringify({ type: "message", message: { role: "user", content: "start" } }),
      "utf8",
    );
    assert.equal(inspectChildJsonlFinalState(userTailFile).kind, "interrupted_orphan");

    assert.equal(
      inspectChildJsonlFinalState(join(dir, "not-yet-flushed.jsonl")).kind,
      "unknown",
      "文件未落盘必须返回 unknown 而不是孤儿",
    );
    assert.equal(inspectChildJsonlFinalState(undefined).kind, "unknown");

    const errFile = join(dir, "err.jsonl");
    writeFileSync(
      errFile,
      JSON.stringify({
        type: "message",
        message: { role: "assistant", stopReason: "error", errorMessage: "rate limit", content: [] },
      }),
      "utf8",
    );
    const errRes = inspectChildJsonlFinalState(errFile);
    assert.equal(errRes.kind, "failed");
    assert.equal(errRes.error, "rate limit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconstructStateFromBranch 正确恢复 team_child 与 team_master", () => {
  const childMeta: TeamChildBinding = {
    version: 1,
    masterSessionId: "master-1",
    childSessionId: "child-1",
    groupNo: 1,
    seq: 1,
    label: "1-1",
    title: "测试",
    sessionName: "1-1.测试",
    role: "backend",
    roleSystemPrompt: "",
    toolPolicy: buildRoleToolPolicy({}),
    strictNoNesting: true,
    createdAt: 1,
  };
  const restoredChild = reconstructStateFromBranch([
    { type: "custom", customType: TEAM_CHILD_ENTRY_TYPE, data: childMeta },
  ]);
  assert.equal(restoredChild.kind, "team_child");
  assert.equal(restoredChild.childBinding?.masterSessionId, "master-1");
});

test("Prompt Cache 静态系统区段稳定且不含动态台账", () => {
  const snapshot = [
    { name: "backend", description: "后端专家" },
    { name: "frontend", description: "前端专家" },
  ];
  const s1 = buildMasterStaticOrchestratorSection({ groupNo: 1, staticRolesSnapshot: snapshot });
  const s2 = buildMasterStaticOrchestratorSection({ groupNo: 1, staticRolesSnapshot: snapshot });
  assert.equal(s1, s2);
  assert.ok(!s1.includes("completed_idle"));
  assert.ok(!s1.includes("cpa/gemini"));
});

test("resolveRoleModelAndThinking 优先级与不可用模型降级", () => {
  const res = resolveRoleModelAndThinking({
    role: {
      name: "backend",
      displayName: "backend",
      description: "后端",
      systemPrompt: "",
      scope: "user",
      enabled: true,
      configuredModel: "cpa/missing-model",
      configuredThinking: "max",
      toolPolicy: buildRoleToolPolicy({}),
    },
    settings: {
      defaultModel: "huawei-252/workbuddy/hy4flash-free",
      defaultThinking: "high",
    },
    modelRegistry: {
      find: (provider, id) => provider === "huawei-252" && id === "workbuddy/hy4flash-free",
    },
  });
  assert.equal(res.provider, "huawei-252");
  assert.equal(res.modelId, "workbuddy/hy4flash-free");
  assert.equal(res.thinking, "max");
  assert.equal(res.source, "fallback");
  assert.ok(res.warning?.includes("cpa/missing-model"));
});

test("discoverRoles 能读取本机真实用户级与内置角色配置", () => {
  const roles = discoverRoles({ cwd: "F:/code/pi-web-team-agent" });
  const names = roles.map((r) => r.name);
  assert.ok(names.includes("backend"), `expected backend in ${names.join(",")}`);
  assert.ok(names.includes("frontend"), `expected frontend in ${names.join(",")}`);
  const backend = roles.find((r) => r.name === "backend");
  // 不断言具体模型：角色模型来自用户级 agents/*.md，会随本地配置变化
  assert.ok(backend?.resolvedModel.provider, "backend 应解析出 provider");
  assert.ok(backend?.resolvedModel.modelId, "backend 应解析出 modelId");
  const frontend = roles.find((r) => r.name === "frontend");
  assert.ok(frontend?.resolvedModel.provider, "frontend 应解析出 provider");
  assert.ok(frontend?.resolvedModel.modelId, "frontend 应解析出 modelId");
});

test("主/子会话命名不撞车：数字前缀被剥离，主标题永远不像子会话编号", () => {
  assert.equal(sanitizeShortTitle("5会话递进插件压测"), "会话递进插件压测");
  assert.equal(sanitizeShortTitle("2-5会话递进插件压测"), "会话递进插件压测");
  assert.equal(sanitizeShortTitle("2-5.会话递进"), "会话递进");
  assert.equal(sanitizeShortTitle("5xx 错误页"), "5xx 错误页", "拉丁字母开头不应被误剥");
  assert.equal(formatChildSessionName(2, 5, "会话5步长3000"), "2-5.会话5步长3000");
  assert.equal(formatMasterSessionName(2, "5会话递进插件压测"), "2-会话递进插件压测");

  // 回归：主会话曾被命名成 `2-5会话递进插件压测`，和子会话 `2-5.会话5步长3000` 撞车
  for (const raw of ["5会话递进插件压测", "2-5会话递进插件压测", "2. 接口重构", "1-1.重复", "  3 - 混合  "]) {
    const master = formatMasterSessionName(2, raw);
    assert.ok(!looksLikeChildSessionName(master), `主会话名 ${master} 不应命中子会话编号规则`);
    assert.notEqual(master, formatChildSessionName(2, 5, raw));
  }
});

test("reserveChildSlot 同步预占并发槽位：并行 spawn 不会突破并发上限", () => {
  const state = createInitialMasterState({ masterSessionId: "m-1", cwd: "/tmp/team-agent-cap", groupNo: 1 });
  const attempted = [];
  for (let i = 0; i < 5; i += 1) {
    attempted.push(
      reserveChildSlot(state, { groupNo: 1, seq: state.nextSeq, title: `任务${i + 1}`, role: "free-chore" }),
    );
  }
  const admitted = attempted.filter((item) => item !== null);
  assert.equal(admitted.length, 4, "并发上限 4 必须被严格守住");
  assert.equal(attempted[4], null, "第 5 个并行 spawn 必须被拦截");
  assert.equal(state.children.length, 4);

  releaseChildSlot(state, admitted[0]!);
  assert.equal(countActiveChildren(state), 3);
  const nextAttempt = reserveChildSlot(state, { groupNo: 1, seq: state.nextSeq, title: "补位", role: "free-chore" });
  assert.ok(nextAttempt, "释放槽位后应能继续预占");
  assert.equal(nextAttempt?.seq, 5, "序号不回收，避免并行场景重号");
  assert.equal(new Set(state.children.map((c) => c.label)).size, state.children.length);
});

test("组号扫描：主会话标题含点仍计组，子会话编号不计组", () => {
  const dir = mkdtempSync(join(tmpdir(), "team-agent-groups2-"));
  try {
    writeFileSync(
      join(dir, "master.jsonl"),
      `${JSON.stringify({ type: "session_info", name: "2-接口.重构" })}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "child.jsonl"),
      `${JSON.stringify({ type: "session_info", name: "2-1.接口" })}\n`,
      "utf8",
    );
    const reserved = new Map<string, Set<number>>();
    const groupNo = allocateWorkspaceGroupNo({ cwd: dir, sessionDir: dir, allocatedGroupsByCwd: reserved });
    assert.equal(groupNo, 3, "含点的主会话名 2-接口.重构 必须占用组号 2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("台账隐藏占位 sessionId，并对历史子会话折叠展示", () => {
  const state = createInitialMasterState({ masterSessionId: "m-1", cwd: "/tmp/team-agent-ledger", groupNo: 1 });
  const reserved = reserveChildSlot(state, { groupNo: 1, seq: 1, title: "占位任务", role: "free-chore" });
  assert.ok(reserved);
  const ledger = formatLedgerSnapshot(state);
  assert.ok(!ledger.includes("__pending__"), "内部占位 id 不得暴露给模型");
  assert.ok(ledger.includes("sessionId=（创建中）"));

  // 15 个已完成 + 1 个正在预占 → 最多展示 10 行，其余折叠
  state.children = [];
  for (let i = 1; i <= 15; i += 1) {
    state.children.push({
      sessionId: `child-${i}`,
      masterSessionId: "m-1",
      groupNo: 1,
      seq: i,
      label: `1-${i}`,
      title: `任务${i}`,
      sessionName: `1-${i}.任务${i}`,
      role: "free-chore",
      model: "huawei-252/workbuddy/hy4flash-free",
      thinking: "high",
      status: "completed_idle",
      dispatchCount: 1,
      lastTaskSummary: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }
  const active = reserveChildSlot(state, { groupNo: 1, seq: 16, title: "运行中任务", role: "free-chore" });
  assert.ok(active);
  const capped = formatLedgerSnapshot(state);
  const rows = capped.split("\n").filter((line) => line.startsWith("- ") && !line.startsWith("- …"));
  assert.equal(rows.length, 10, "台账最多展开 10 行");
  assert.ok(capped.includes("另有 6 个已结束子会话未展开"));
  assert.ok(rows.some((line) => line.includes("1-16.运行中任务")), "活跃子会话必须出现在台账里");
});

test("pi-web prompt_rejected 判定：运行中发送 prompt 必须识别为可重试而不是失败", () => {
  assert.ok(isAgentBusyError(
    "pi-web 请求 /api/agent/x 失败: Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
  ));
  assert.ok(isAgentBusyError("prompt_rejected"));
  assert.ok(!isAgentBusyError("Model not found: bad/model"));
  assert.ok(!isAgentBusyError("HTTP 500: internal error"));
});
