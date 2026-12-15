import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "smol-toml";
import type {
  CliConfigField,
  CliConfigPatch,
  CliConfigSummary,
  GuiConfig,
  ModelOption,
  ProviderConnectionResult,
  ProviderModelsResult,
  ProviderTestRequest,
  ReasoningLevel,
} from "../src/types.js";
import { getRuntimeApiKey } from "./store.js";

const execFileAsync = promisify(execFile);

export const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex");
export const cliConfigPath = path.join(codexHome, "config.toml");
export const codexExecutable = process.env.CODEX_BIN || "codex";

interface ParsedToml {
  model?: unknown;
  model_provider?: unknown;
  model_reasoning_effort?: unknown;
  approval_policy?: unknown;
  sandbox_mode?: unknown;
  tools?: unknown;
  features?: unknown;
  projects?: unknown;
  profiles?: unknown;
  model_providers?: unknown;
  [key: string]: unknown;
}

const fallbackReasoningLevels: ReasoningLevel[] = [
  { effort: "low", description: "更快，适合明确的小任务" },
  { effort: "medium", description: "平衡速度与推理深度" },
  { effort: "high", description: "更深入分析复杂代码" },
  { effort: "xhigh", description: "高复杂度任务" },
  { effort: "max", description: "最大推理深度" },
];

let parsedConfig: ParsedToml | null = null;
let cliConfigError: string | null = null;
let modelCache: { expiresAt: number; models: ModelOption[] } | null = null;

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function readProviderEnvKey(): string | null {
  try {
    const config = parse(readFileSync(cliConfigPath, "utf8")) as ParsedToml;
    const providerId = stringValue(config.model_provider);
    if (!providerId) return null;
    const providers = (config.model_providers ?? {}) as Record<string, unknown>;
    const provider = providers[providerId];
    if (!provider || typeof provider !== "object") return null;
    return stringValue((provider as Record<string, unknown>).env_key);
  } catch {
    return null;
  }
}

export class ConfigWriteError extends Error {
  status = 400;
}

export class ProviderTestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function editedString(value: unknown, field: string, maxLength: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new ConfigWriteError(`${field} 必须是字符串。`);
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ConfigWriteError(`${field} 超过长度限制。`);
  }
  return trimmed;
}

function setField(target: Record<string, unknown>, key: string, value: string | null | undefined) {
  if (value === undefined) return;
  if (value === null) delete target[key];
  else target[key] = value;
}

export async function loadCliConfigSummary(): Promise<CliConfigSummary> {
  let fileStat: Awaited<ReturnType<typeof stat>> | null = null;
  let raw = "";

  try {
    fileStat = await stat(cliConfigPath);
    raw = await readFile(cliConfigPath, "utf8");
    parsedConfig = parse(raw) as ParsedToml;
    cliConfigError = null;
  } catch (error) {
    parsedConfig = null;
    cliConfigError = error instanceof Error ? error.message : String(error);
  }

  const config = parsedConfig ?? {};
  const providerId = stringValue(config.model_provider);
  const providers = (config.model_providers ?? {}) as Record<string, unknown>;
  const provider = providerId && typeof providers[providerId] === "object" && providers[providerId]
    ? (providers[providerId] as Record<string, unknown>)
    : {};
  const envKey = stringValue(provider.env_key);
  const projectMap = (config.projects ?? {}) as Record<string, unknown>;
  const objectKeys = (value: unknown): string[] =>
    value && typeof value === "object" ? Object.keys(value as Record<string, unknown>) : [];
  const trustedProjects = Object.entries(projectMap).map(([projectPath, value]) => ({
    path: projectPath,
    trustLevel: value && typeof value === "object" ? stringValue((value as Record<string, unknown>).trust_level) : null,
  }));

  const fields: CliConfigField[] = [
    { label: "默认模型", value: stringValue(config.model) ?? "由 CLI 决定" },
    { label: "模型供应商", value: providerId ?? "由 CLI 决定" },
    { label: "配置档案", value: objectKeys(config.profiles).join(", ") || "无" },
  ];

  return {
    path: cliConfigPath,
    exists: Boolean(fileStat),
    readable: Boolean(parsedConfig),
    error: cliConfigError,
    updatedAt: fileStat?.mtime.toISOString() ?? null,
    size: fileStat?.size ?? 0,
    sections: Object.keys(config).sort(),
    fields,
    projectCount: Object.keys(projectMap).length,
    provider: {
      id: providerId,
      name: stringValue(provider.name),
      baseUrl: stringValue(provider.base_url),
      envKey,
      envConfigured: envKey
        ? Boolean(process.env[envKey] || getRuntimeApiKey())
        : Boolean(getRuntimeApiKey()),
    },
    permissions: {
      approvalPolicy: stringValue(config.approval_policy),
      sandboxMode: stringValue(config.sandbox_mode),
      trustedProjects,
      toolGroups: objectKeys(config.tools),
      featureFlags: objectKeys(config.features),
    },
  };
}

export function getCliProjectPaths(): string[] {
  if (!parsedConfig?.projects || typeof parsedConfig.projects !== "object") {
    return [];
  }
  return Object.keys(parsedConfig.projects as Record<string, unknown>);
}

export function getDefaultGuiConfig(): GuiConfig {
  const config = parsedConfig ?? {};
  const approvalMode = stringValue(config.approval_policy);
  void approvalMode;

  return {
    model: stringValue(config.model) ?? "",
    reasoningEffort: stringValue(config.model_reasoning_effort) ?? "",
    sandboxMode: "workspace-write",
    networkAccess: false,
    webSearch: false,
    persistSession: true,
  };
}

export async function getCodexVersion() {
  try {
    const { stdout } = await execFileAsync(codexExecutable, ["--version"], { timeout: 8_000 });
    return stdout.trim().replace(/^codex-cli\s+/i, "");
  } catch {
    return "unavailable";
  }
}

export async function getModels(fallbackModel: string): Promise<ModelOption[]> {
  if (modelCache && modelCache.expiresAt > Date.now()) {
    return modelCache.models;
  }

  try {
    const { stdout } = await execFileAsync(codexExecutable, ["debug", "models"], {
      timeout: 20_000,
      maxBuffer: 24 * 1024 * 1024,
    });
    const payload = JSON.parse(stdout) as { models?: Array<Record<string, unknown>> };
    const models = (payload.models ?? [])
      .filter((model) => model.visibility !== "hide" && typeof model.slug === "string")
      .map((model) => ({
        slug: String(model.slug),
        displayName: stringValue(model.display_name) ?? String(model.slug),
        description: stringValue(model.description) ?? "Codex 可用模型",
        defaultReasoningLevel: stringValue(model.default_reasoning_level),
        reasoningLevels: Array.isArray(model.supported_reasoning_levels) && model.supported_reasoning_levels.length > 0
          ? (model.supported_reasoning_levels as Array<Record<string, unknown>>)
              .map((level) => ({
                effort: stringValue(level.effort) ?? "",
                description: stringValue(level.description) ?? "",
              }))
              .filter((level) => level.effort)
          : fallbackReasoningLevels,
      }));

    modelCache = { expiresAt: Date.now() + 60_000, models };
    return models;
  } catch {
    const models: ModelOption[] = fallbackModel
      ? [
          {
            slug: fallbackModel,
            displayName: fallbackModel,
            description: "来自 Codex CLI 当前默认配置",
            defaultReasoningLevel: "high",
            reasoningLevels: fallbackReasoningLevels,
          },
        ]
      : [];
    modelCache = { expiresAt: Date.now() + 15_000, models };
    return models;
  }
}

export async function isCodexAvailable() {
  try {
    await access(codexExecutable);
    return true;
  } catch {
    try {
      await execFileAsync(codexExecutable, ["--version"], { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  }
}

export async function updateCliConfig(patch: CliConfigPatch): Promise<CliConfigSummary> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new ConfigWriteError("请求内容无效。");
  }

  let raw: string;
  try {
    raw = await readFile(cliConfigPath, "utf8");
  } catch {
    throw new ConfigWriteError("配置文件不存在或无法读取，无法保存修改。");
  }

  let current: ParsedToml;
  try {
    current = parse(raw) as ParsedToml;
  } catch {
    throw new ConfigWriteError("配置文件无法解析，请先修复 config.toml 后再编辑。");
  }

  const next: Record<string, unknown> = { ...current };

  if (patch.provider) {
    const providerId = editedString(patch.provider.id, "供应商 ID", 120);
    setField(next, "model_provider", providerId);
    const currentId = stringValue(next.model_provider);
    const providerFields = (
      ["name", "baseUrl", "envKey"] as const
    ).filter((key) => patch.provider?.[key] !== undefined);

    if (providerFields.length > 0 && !currentId) {
      throw new ConfigWriteError("请先填写供应商 ID，再保存供应商配置。");
    }

    if (currentId) {
      const providers = { ...((next.model_providers ?? {}) as Record<string, unknown>) };
      const previous = providers[currentId];
      const provider: Record<string, unknown> = previous && typeof previous === "object"
        ? { ...(previous as Record<string, unknown>) }
        : {};

      const name = editedString(patch.provider.name, "供应商名称", 120);
      const baseUrl = editedString(patch.provider.baseUrl, "接口地址", 2_000);
      const envKey = editedString(patch.provider.envKey, "密钥环境变量", 120);

      if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
        throw new ConfigWriteError("接口地址必须以 http:// 或 https:// 开头。");
      }
      if (envKey && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
        throw new ConfigWriteError("密钥环境变量名格式不正确。");
      }

      setField(provider, "name", name);
      setField(provider, "base_url", baseUrl);
      setField(provider, "env_key", envKey);
      providers[currentId] = provider;
      next.model_providers = providers;
    }
  }

  const approvalPolicy = editedString(patch.approvalPolicy, "审批策略", 40);
  if (approvalPolicy !== undefined) {
    if (approvalPolicy && !/^[a-zA-Z0-9_-]+$/.test(approvalPolicy)) {
      throw new ConfigWriteError("审批策略只能包含字母、数字、下划线和连字符。");
    }
    setField(next, "approval_policy", approvalPolicy);
  }

  const sandboxMode = editedString(patch.sandboxMode, "沙箱模式", 40);
  if (sandboxMode !== undefined) {
    if (sandboxMode && !["read-only", "workspace-write", "danger-full-access"].includes(sandboxMode)) {
      throw new ConfigWriteError("无效的沙箱模式。");
    }
    setField(next, "sandbox_mode", sandboxMode);
  }

  if (patch.trustedProjects !== undefined) {
    if (!Array.isArray(patch.trustedProjects) || patch.trustedProjects.length > 100) {
      throw new ConfigWriteError("信任项目列表无效。");
    }
    const projects: Record<string, unknown> = {};
    for (const item of patch.trustedProjects) {
      if (!item || typeof item.path !== "string") {
        throw new ConfigWriteError("信任项目路径无效。");
      }
      const projectPath = item.path.trim();
      if (!projectPath.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(projectPath)) {
        throw new ConfigWriteError(`项目路径必须是绝对路径：${projectPath}`);
      }
      if (projectPath.length > 2_000) {
        throw new ConfigWriteError("项目路径超过长度限制。");
      }
      const trustLevel = editedString(item.trustLevel, "信任级别", 40);
      const entry: Record<string, unknown> = {};
      if (trustLevel) entry.trust_level = trustLevel;
      projects[projectPath] = entry;
    }
    next.projects = projects;
  }

  await mkdir(codexHome, { recursive: true });
  await writeFile(`${cliConfigPath}.bak`, raw, "utf8");
  const temporaryPath = `${cliConfigPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${stringify(next)}\n`, "utf8");
  await rename(temporaryPath, cliConfigPath);
  parsedConfig = next as ParsedToml;
  cliConfigError = null;
  return loadCliConfigSummary();
}

function resolveProviderTestInput(input: ProviderTestRequest) {
  const baseUrl = typeof input?.baseUrl === "string" ? input.baseUrl.trim().replace(/\/+$/, "") : "";
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    throw new ProviderTestError(400, "请先填写有效的接口地址。");
  }
  const suppliedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const envKey = typeof input.envKey === "string" && input.envKey.trim() ? input.envKey.trim() : null;
  const key = suppliedKey || (envKey ? process.env[envKey]?.trim() || "" : "") || getRuntimeApiKey() || "";
  if (!key) {
    throw new ProviderTestError(
      400,
      envKey
        ? `请填写 API Key、设置环境变量 ${envKey}，或在运行配置里保存运行时 Key。`
        : "请填写 API Key，或在运行配置里保存运行时 Key。",
    );
  }
  return { baseUrl, key };
}

function modelEndpoints(baseUrl: string): string[] {
  if (/\/models$/i.test(baseUrl)) return [baseUrl];
  if (/\/v\d+$/i.test(baseUrl)) return [`${baseUrl}/models`];
  return [`${baseUrl}/models`, `${baseUrl}/v1/models`];
}

function chatEndpoints(baseUrl: string): string[] {
  if (/(\/chat\/completions|\/responses)$/i.test(baseUrl)) return [baseUrl];
  if (/\/v\d+$/i.test(baseUrl)) {
    return [`${baseUrl}/chat/completions`, `${baseUrl}/responses`];
  }
  return [`${baseUrl}/v1/chat/completions`, `${baseUrl}/v1/responses`, `${baseUrl}/chat/completions`];
}

async function requestProviderJson(url: string, key: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
      ...init?.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  let payload: unknown = null;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    // Non-JSON responses are handled below.
  }

  if (!response.ok) {
    let detail = "";
    if (payload && typeof payload === "object") {
      const error = (payload as Record<string, unknown>).error;
      if (typeof error === "string") detail = error;
      else if (error && typeof error === "object") {
        detail = String((error as Record<string, unknown>).message ?? "");
      }
    }
    if (!detail) detail = raw.slice(0, 240).replace(/\s+/g, " ");
    throw new ProviderTestError(502, `目标返回 ${response.status}${detail ? `：${detail}` : ""}`);
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ProviderTestError(502, "目标返回了非 JSON 内容。");
  }
  return payload as Record<string, unknown>;
}

function errorMessage(error: unknown): string {
  if (error instanceof ProviderTestError) return error.message;
  if (error instanceof Error) return error.message;
  return "请求失败。";
}

export async function testProviderModels(input: ProviderTestRequest): Promise<ProviderModelsResult> {
  const { baseUrl, key } = resolveProviderTestInput(input);
  let lastError = "无法获取模型列表。";

  for (const endpoint of modelEndpoints(baseUrl)) {
    try {
      const payload = await requestProviderJson(endpoint, key);
      const rawModels = Array.isArray(payload.data)
        ? payload.data
        : Array.isArray(payload.models)
          ? payload.models
          : [];
      const models = rawModels
        .map((item) => {
          if (typeof item === "string") return { id: item, ownedBy: null };
          if (!item || typeof item !== "object") return null;
          const record = item as Record<string, unknown>;
          const id = typeof record.id === "string" ? record.id : typeof record.name === "string" ? record.name : "";
          const ownedBy = typeof record.owned_by === "string" ? record.owned_by : null;
          return id ? { id, ownedBy } : null;
        })
        .filter((item): item is { id: string; ownedBy: string | null } => Boolean(item));

      if (models.length === 0) {
        throw new ProviderTestError(502, `${endpoint} 没有返回可用模型。`);
      }
      return { endpoint, count: models.length, models };
    } catch (error) {
      lastError = errorMessage(error);
    }
  }

  throw new ProviderTestError(502, lastError);
}

function extractReply(payload: Record<string, unknown>): string | null {
  if (typeof payload.output_text === "string" && payload.output_text.trim()) return payload.output_text.trim();

  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const message = (choice as Record<string, unknown>).message;
    if (message && typeof message === "object") {
      const content = (message as Record<string, unknown>).content;
      if (typeof content === "string" && content.trim()) return content.trim();
      if (Array.isArray(content)) {
        const text = content
          .map((part) => (part && typeof part === "object" ? (part as Record<string, unknown>).text : ""))
          .filter((part) => typeof part === "string" && part.trim())
          .join("\n");
        if (text.trim()) return text.trim();
      }
    }
  }

  const output = Array.isArray(payload.output) ? payload.output : [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) return text.trim();
      }
    }
  }
  return null;
}

export async function testProviderConnection(
  input: ProviderTestRequest,
  model: string,
): Promise<ProviderConnectionResult> {
  const { baseUrl, key } = resolveProviderTestInput(input);
  const selectedModel = typeof model === "string" ? model.trim() : "";
  if (!selectedModel) {
    throw new ProviderTestError(400, "请先选择要测试的模型。");
  }
  if (selectedModel.length > 200) {
    throw new ProviderTestError(400, "模型名称过长。");
  }

  const startedAt = Date.now();
  let lastError = "联通性测试失败。";

  for (const endpoint of chatEndpoints(baseUrl)) {
    const isChat = /chat\/completions$/i.test(endpoint);
    const body = isChat
      ? {
          model: selectedModel,
          messages: [{ role: "user", content: "请只回复 ok 两个字母。" }],
          max_tokens: 16,
          temperature: 0,
        }
      : {
          model: selectedModel,
          input: "请只回复 ok 两个字母。",
          max_output_tokens: 16,
          store: false,
        };

    try {
      const payload = await requestProviderJson(endpoint, key, { method: "POST", body: JSON.stringify(body) });
      return {
        ok: true,
        endpoint,
        model: selectedModel,
        latencyMs: Date.now() - startedAt,
        reply: extractReply(payload)?.slice(0, 300) ?? null,
      };
    } catch (error) {
      lastError = errorMessage(error);
    }
  }

  throw new ProviderTestError(502, lastError);
}
