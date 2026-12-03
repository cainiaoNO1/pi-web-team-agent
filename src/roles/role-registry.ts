import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import type { RoleToolPolicy, StaticRoleCatalogItem } from "../state/session-state.ts";

export const SDK_BUILTIN_TOOLS = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;

export const DEFAULT_BUILTIN_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;

const BUILTIN_TOOL_SET = new Set<string>(SDK_BUILTIN_TOOLS);

export type RoleScope = "builtin" | "user" | "project";

export interface RoleDefinition {
  name: string;
  displayName: string;
  description: string;
  systemPrompt: string;
  scope: RoleScope;
  filePath?: string;
  enabled: boolean;
  configuredModel?: string;
  configuredThinking?: string;
  toolPolicy: RoleToolPolicy;
}

export interface ResolvedModelTarget {
  provider: string;
  modelId: string;
  spec: string;
  thinking: string;
  source: "override" | "role" | "default" | "master" | "fallback";
  warning?: string;
}

export interface ResolvedRoleInfo extends RoleDefinition {
  resolvedModel: ResolvedModelTarget;
}

export interface SubagentOverrideSettings {
  model?: string;
  thinking?: string;
  tools?: string[] | string;
  excludeTools?: string[] | string | false;
}

export interface SubagentsSettingsSection {
  defaultModel?: string;
  defaultThinking?: string;
  agentOverrides?: Record<string, SubagentOverrideSettings>;
}

export interface ModelRegistryLike {
  find?: (provider: string, modelId: string) => unknown;
  getAll?: () => Array<{ provider: string; id: string }>;
  getAvailable?: () => Array<{ provider: string; id: string }>;
}

export function getAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
  return fromEnv || join(homedir(), ".pi", "agent");
}

/**
 * 必须按第一个 `/` 切分多斜杠模型名，如：
 * `huawei-252/workbuddy/deepseek-v4.1-flash` ->
 *   provider = `huawei-252`
 *   modelId  = `workbuddy/deepseek-v4.1-flash`
 */
export function splitModelSpec(spec: string): { provider: string; modelId: string } | null {
  const trimmed = spec.trim();
  const firstSlash = trimmed.indexOf("/");
  if (firstSlash <= 0 || firstSlash >= trimmed.length - 1) return null;
  const provider = trimmed.slice(0, firstSlash).trim();
  const modelId = trimmed.slice(firstSlash + 1).trim();
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseScalarValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => stripQuotes(item)).filter(Boolean);
  }
  return stripQuotes(trimmed);
}

/**
 * 零外部依赖的轻量 YAML Frontmatter 解析器：
 * 支持单行键值、引号字符串、布尔/数字、行内数组 `[a, b]`、多行 `- item` 列表及跳过嵌套对象块。
 */
export function parseMarkdownFrontmatter(source: string): {
  data: Record<string, unknown>;
  body: string;
} {
  const clean = source.replace(/^\uFEFF/, "");
  const openMatch = /^---[ \t]*\r?\n/.exec(clean);
  if (!openMatch) {
    return { data: {}, body: clean.trim() };
  }

  const restAfterOpen = clean.slice(openMatch[0].length);
  const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(restAfterOpen);
  if (!closeMatch) {
    return { data: {}, body: clean.trim() };
  }

  const yamlText = restAfterOpen.slice(0, closeMatch.index);
  const body = restAfterOpen.slice(closeMatch.index + closeMatch[0].length).trim();

  const data: Record<string, unknown> = {};
  const lines = yamlText.split(/\r?\n/);
  let currentKey: string | null = null;
  let currentList: string[] | null = null;

  const commitList = () => {
    if (currentKey && currentList) {
      data[currentKey] = currentList;
    }
    currentKey = null;
    currentList = null;
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;

    // 缩进续行：数组项或嵌套对象字段
    if (/^[ \t]+/.test(rawLine)) {
      const listMatch = /^[ \t]+-[ \t]+(.+)$/.exec(rawLine);
      if (listMatch && currentKey) {
        if (!currentList) currentList = [];
        currentList.push(stripQuotes(listMatch[1]));
      }
      continue;
    }

    commitList();
    const kvMatch = /^([A-Za-z0-9_.-]+)[ \t]*:(.*)$/.exec(rawLine);
    if (!kvMatch) continue;

    const key = kvMatch[1].trim();
    const rawVal = kvMatch[2].trim();
    if (rawVal === "") {
      currentKey = key;
      currentList = null;
    } else {
      data[key] = parseScalarValue(rawVal);
    }
  }
  commitList();

  return { data, body };
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeExtensionSelector(selector: string): string {
  const body = selector.slice(4).trim().replace(/\/+$/, "");
  return body.endsWith("/*") ? body.slice(0, -2) : body;
}

function parseCodemode(value: unknown): "inherit" | "on" | "off" {
  if (value === "on" || value === true) return "on";
  if (value === "inherit") return "inherit";
  return "off";
}

function parseLoadExtensions(loadExtensionsField: unknown, extensionsField: unknown, hasExtSelectors: boolean): boolean {
  const candidate = loadExtensionsField !== undefined ? loadExtensionsField : extensionsField;
  if (candidate === undefined) return hasExtSelectors;
  if (typeof candidate === "boolean") return candidate;
  if (typeof candidate === "string") {
    const lower = candidate.trim().toLowerCase();
    if (lower === "false" || lower === "none" || lower === "off") return false;
    return true;
  }
  if (Array.isArray(candidate)) return candidate.length > 0;
  return Boolean(candidate);
}

export function buildRoleToolPolicy(
  data: Record<string, unknown>,
  override?: SubagentOverrideSettings,
): RoleToolPolicy {
  const rawToolsValue = override?.tools !== undefined ? override.tools : data.tools;
  const rawTools = toStringList(rawToolsValue);

  const hasExplicitTools = rawToolsValue !== undefined && rawTools.length > 0;
  const isNone = rawTools.some((t) => t.toLowerCase() === "none");
  const isAll = rawTools.some((t) => t.toLowerCase() === "all" || t === "*");

  const allowedExtensionSelectors = rawTools
    .filter((t) => t.toLowerCase().startsWith("ext:"))
    .map(normalizeExtensionSelector);

  let allowAllBuiltins = !hasExplicitTools || isAll;
  let allowedBuiltins: string[] = [];
  if (isNone) {
    allowAllBuiltins = false;
    allowedBuiltins = [];
  } else if (isAll || !hasExplicitTools) {
    allowAllBuiltins = true;
    allowedBuiltins = [...DEFAULT_BUILTIN_TOOLS];
  } else {
    allowAllBuiltins = false;
    allowedBuiltins = [...new Set(rawTools.filter((t) => !t.toLowerCase().startsWith("ext:")))];
  }

  // 同时兼容 excludeTools / disallowed_tools / disallowedTools
  const deniedRaw: string[] = [
    ...toStringList(data.excludeTools),
    ...toStringList(data.disallowed_tools),
    ...toStringList(data.disallowedTools),
  ];

  if (override?.excludeTools === false) {
    deniedRaw.length = 0;
  } else if (override?.excludeTools !== undefined) {
    deniedRaw.push(...toStringList(override.excludeTools));
  }

  const deniedExtensionSelectors = [
    ...new Set(
      deniedRaw
        .filter((t) => t.toLowerCase().startsWith("ext:"))
        .map(normalizeExtensionSelector),
    ),
  ];

  const deniedTools = [
    ...new Set(deniedRaw.filter((t) => !t.toLowerCase().startsWith("ext:"))),
  ];

  // 从白名单里提前排除已被明确禁止的工具
  const deniedSet = new Set(deniedTools);
  allowedBuiltins = allowedBuiltins.filter((t) => !deniedSet.has(t));

  const toolsMentionMcp = rawTools.some((t) => t.startsWith("mcp__") || t === "mcp");
  const mcpEnabled = data.mcp === "on" || data.mcp === true || toolsMentionMcp;

  const codemodeMode = parseCodemode(data.codemode);
  const loadExtensions = parseLoadExtensions(
    data.load_extensions,
    data.extensions,
    allowedExtensionSelectors.length > 0,
  );

  return {
    allowAllBuiltins,
    allowedBuiltins,
    deniedTools,
    mcpEnabled,
    codemodeMode,
    loadExtensions,
    allowedExtensionSelectors: [...new Set(allowedExtensionSelectors)],
    deniedExtensionSelectors,
  };
}

function parseRoleFile(filePath: string, scope: RoleScope): RoleDefinition | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const { data, body } = parseMarkdownFrontmatter(raw);

    // 跳过外部 CLI runner 角色（如 claude-code / codex-exec），它们不是 pi-web 原生会话角色
    if (raw.includes("\nrunner:") || raw.startsWith("runner:")) {
      return null;
    }

    const name = typeof data.name === "string" && data.name.trim()
      ? data.name.trim()
      : basename(filePath, ".md");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;

    const displayName = typeof data.display_name === "string" && data.display_name.trim()
      ? data.display_name.trim()
      : name;
    const description = typeof data.description === "string" && data.description.trim()
      ? data.description.trim()
      : name;
    const enabled = data.enabled === undefined ? true : Boolean(data.enabled);
    const configuredModel = typeof data.model === "string" && data.model.trim()
      ? data.model.trim()
      : undefined;
    const configuredThinking = typeof data.thinking === "string" && data.thinking.trim()
      ? data.thinking.trim()
      : undefined;

    return {
      name,
      displayName,
      description,
      systemPrompt: body,
      scope,
      filePath,
      enabled,
      configuredModel,
      configuredThinking,
      toolPolicy: buildRoleToolPolicy(data),
    };
  } catch {
    return null;
  }
}

export function readSubagentsSettings(agentDir = getAgentDir()): SubagentsSettingsSection {
  const settingsPath = join(agentDir, "settings.json");
  if (!existsSync(settingsPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      subagents?: SubagentsSettingsSection;
    };
    if (!parsed.subagents || typeof parsed.subagents !== "object") return {};
    return parsed.subagents;
  } catch {
    return {};
  }
}

function resolveBuiltinSubagentsDir(agentDir: string): string | null {
  const candidates: string[] = [
    join(agentDir, "npm", "node_modules", "pi-subagents", "agents"),
  ];

  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("pi-subagents/package.json");
    candidates.unshift(join(dirname(pkgPath), "agents"));
  } catch {
    // Package not resolvable from local node_modules; rely on agentDir candidate
  }

  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

function loadRolesFromDir(dir: string | null, scope: RoleScope): RoleDefinition[] {
  if (!dir || !existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }

  const roles: RoleDefinition[] = [];
  for (const fileName of entries) {
    const parsed = parseRoleFile(join(dir, fileName), scope);
    if (parsed) roles.push(parsed);
  }
  return roles;
}

function checkModelAvailable(
  registry: ModelRegistryLike | undefined,
  provider: string,
  modelId: string,
): boolean {
  if (!registry) return true;
  if (typeof registry.find === "function") {
    return Boolean(registry.find(provider, modelId));
  }
  const list = typeof registry.getAvailable === "function"
    ? registry.getAvailable()
    : typeof registry.getAll === "function"
      ? registry.getAll()
      : null;
  if (!list) return true;
  return list.some((m) => m.provider === provider && m.id === modelId);
}

export function resolveRoleModelAndThinking(params: {
  role: RoleDefinition;
  settings: SubagentsSettingsSection;
  masterModel?: { provider: string; id: string };
  masterThinking?: string;
  modelRegistry?: ModelRegistryLike;
}): ResolvedModelTarget {
  const override = params.settings.agentOverrides?.[params.role.name];

  const modelCandidates: Array<{
    spec?: string;
    source: ResolvedModelTarget["source"];
  }> = [
    { spec: override?.model, source: "override" },
    { spec: params.role.configuredModel, source: "role" },
    { spec: params.settings.defaultModel, source: "default" },
    {
      spec: params.masterModel ? `${params.masterModel.provider}/${params.masterModel.id}` : undefined,
      source: "master",
    },
  ];

  const thinking =
    override?.thinking?.trim()
    || params.role.configuredThinking?.trim()
    || params.settings.defaultThinking?.trim()
    || params.masterThinking?.trim()
    || "high";

  let firstWarning: string | undefined;

  for (const candidate of modelCandidates) {
    if (!candidate.spec) continue;
    const parsed = splitModelSpec(candidate.spec);
    if (!parsed) {
      if (!firstWarning) firstWarning = `角色 ${params.role.name} 模型格式无效: ${candidate.spec}`;
      continue;
    }

    if (checkModelAvailable(params.modelRegistry, parsed.provider, parsed.modelId)) {
      return {
        provider: parsed.provider,
        modelId: parsed.modelId,
        spec: `${parsed.provider}/${parsed.modelId}`,
        thinking,
        source: firstWarning ? "fallback" : candidate.source,
        ...(firstWarning ? { warning: `${firstWarning}，已降级使用 ${parsed.provider}/${parsed.modelId}` } : {}),
      };
    }

    if (!firstWarning) {
      firstWarning = `配置模型 ${parsed.provider}/${parsed.modelId} 当前不可用`;
    }
  }

  // 极端兜底：取第一个可解析的 candidate
  for (const candidate of modelCandidates) {
    if (!candidate.spec) continue;
    const parsed = splitModelSpec(candidate.spec);
    if (parsed) {
      return {
        provider: parsed.provider,
        modelId: parsed.modelId,
        spec: `${parsed.provider}/${parsed.modelId}`,
        thinking,
        source: "fallback",
        warning: firstWarning || `未找到已注册模型，按配置原样尝试 ${parsed.provider}/${parsed.modelId}`,
      };
    }
  }

  return {
    provider: "",
    modelId: "",
    spec: "inherit",
    thinking,
    source: "master",
    warning: firstWarning,
  };
}

export function discoverRoles(params: {
  cwd: string;
  agentDir?: string;
  builtinAgentsDir?: string | null;
  includeDisabled?: boolean;
  masterModel?: { provider: string; id: string };
  masterThinking?: string;
  modelRegistry?: ModelRegistryLike;
}): ResolvedRoleInfo[] {
  const agentDir = params.agentDir ?? getAgentDir();
  const settings = readSubagentsSettings(agentDir);
  const builtinDir = params.builtinAgentsDir !== undefined
    ? params.builtinAgentsDir
    : resolveBuiltinSubagentsDir(agentDir);
  const userDir = join(agentDir, "agents");
  const projectDir = join(params.cwd, ".pi", "agents");

  const merged = new Map<string, RoleDefinition>();
  for (const role of loadRolesFromDir(builtinDir, "builtin")) {
    merged.set(role.name, role);
  }
  for (const role of loadRolesFromDir(userDir, "user")) {
    merged.set(role.name, role);
  }
  for (const role of loadRolesFromDir(projectDir, "project")) {
    merged.set(role.name, role);
  }

  const results: ResolvedRoleInfo[] = [];
  for (const baseRole of merged.values()) {
    if (!params.includeDisabled && !baseRole.enabled) continue;

    // 合并 settings.subagents.agentOverrides[role] 的 tools/excludeTools 覆盖
    const override = settings.agentOverrides?.[baseRole.name];
    let effectiveToolPolicy = baseRole.toolPolicy;
    if (override && (override.tools !== undefined || override.excludeTools !== undefined) && baseRole.filePath) {
      try {
        const { data } = parseMarkdownFrontmatter(readFileSync(baseRole.filePath, "utf8"));
        effectiveToolPolicy = buildRoleToolPolicy(data, override);
      } catch {
        // Keep base policy
      }
    }

    const roleWithOverride: RoleDefinition = {
      ...baseRole,
      toolPolicy: effectiveToolPolicy,
    };

    const resolvedModel = resolveRoleModelAndThinking({
      role: roleWithOverride,
      settings,
      masterModel: params.masterModel,
      masterThinking: params.masterThinking,
      modelRegistry: params.modelRegistry,
    });

    results.push({
      ...roleWithOverride,
      resolvedModel,
    });
  }

  // 用户级/项目级角色排在前面，方便主会话优先选用用户定制角色
  const scopeRank: Record<RoleScope, number> = { project: 0, user: 1, builtin: 2 };
  results.sort((a, b) => {
    const rankDiff = scopeRank[a.scope] - scopeRank[b.scope];
    return rankDiff !== 0 ? rankDiff : a.name.localeCompare(b.name);
  });

  return results;
}

export function buildStaticRoleCatalogSnapshot(roles: readonly RoleDefinition[]): StaticRoleCatalogItem[] {
  return roles
    .filter((r) => r.enabled)
    .map((r) => ({
      name: r.name,
      description: r.description,
    }));
}

export function isBuiltinToolName(toolName: string): boolean {
  return BUILTIN_TOOL_SET.has(toolName);
}
