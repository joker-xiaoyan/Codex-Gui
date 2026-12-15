export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface GuiConfig {
  model: string;
  reasoningEffort: string;
  sandboxMode: SandboxMode;
  networkAccess: boolean;
  webSearch: boolean;
  persistSession: boolean;
}

export interface ReasoningLevel {
  effort: string;
  description: string;
}

export interface ModelOption {
  slug: string;
  displayName: string;
  description: string;
  defaultReasoningLevel: string | null;
  reasoningLevels: ReasoningLevel[];
}

export interface ProjectInfo {
  path: string;
  name: string;
  exists: boolean;
  isGit: boolean;
  branch: string | null;
  dirtyFiles: number;
  lastCommit: string | null;
  lastCommitAt: string | null;
  stack: string[];
  topLevelEntries: string[];
}

export type TaskStatus = "running" | "completed" | "failed" | "cancelled";
export type TaskPhase = "queued" | "thinking" | "executing" | "summarizing" | "complete" | "failed" | "cancelled";

export type TaskEventKind = "user" | "assistant" | "command" | "file" | "tool" | "search" | "plan" | "system" | "error";
export type TaskEventStatus = "running" | "completed" | "failed";

export interface TaskEvent {
  id: string;
  kind: TaskEventKind;
  title: string;
  text: string;
  status: TaskEventStatus;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface TaskCounters {
  commands: number;
  completedCommands: number;
  filesChanged: number;
  toolCalls: number;
  reasoningSteps: number;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface TaskEventDeltaPatch {
  eventId: string;
  textAppend?: string;
  title?: string;
  status?: TaskEventStatus;
  metadata?: Record<string, unknown>;
}

export interface TaskDeltaPatch {
  taskId: string;
  updatedAt: string;
  events: TaskEventDeltaPatch[];
}

export interface TaskRecord {
  id: string;
  title: string;
  prompt: string;
  projectPath: string;
  projectName: string;
  status: TaskStatus;
  phase: TaskPhase;
  progress: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  threadId: string | null;
  exitCode: number | null;
  error: string | null;
  config: GuiConfig;
  events: TaskEvent[];
  counters: TaskCounters;
  usage: TokenUsage | null;
  runCount: number;
}

export interface CliConfigField {
  label: string;
  value: string;
}

export interface CliPermissionSummary {
  approvalPolicy: string | null;
  sandboxMode: string | null;
  trustedProjects: Array<{ path: string; trustLevel: string | null }>;
  toolGroups: string[];
  featureFlags: string[];
}

export interface CliConfigPatch {
  provider?: {
    id?: string | null;
    name?: string | null;
    baseUrl?: string | null;
    envKey?: string | null;
  };
  approvalPolicy?: string | null;
  sandboxMode?: string | null;
  trustedProjects?: Array<{ path: string; trustLevel: string | null }>;
}

export interface ProviderTestRequest {
  baseUrl: string;
  apiKey: string;
  envKey?: string | null;
}

export interface ProviderModelOption {
  id: string;
  ownedBy: string | null;
}

export interface ProviderModelsResult {
  endpoint: string;
  count: number;
  models: ProviderModelOption[];
}

export interface ProviderConnectionResult {
  ok: boolean;
  endpoint: string;
  model: string;
  latencyMs: number;
  reply: string | null;
}

export interface CliConfigSummary {
  path: string;
  exists: boolean;
  readable: boolean;
  error: string | null;
  updatedAt: string | null;
  size: number;
  sections: string[];
  fields: CliConfigField[];
  projectCount: number;
  provider: {
    id: string | null;
    name: string | null;
    baseUrl: string | null;
    envKey: string | null;
    envConfigured: boolean | null;
  };
  permissions: CliPermissionSummary;
}

export interface CodexRuntime {
  executable: string;
  version: string;
  available: boolean;
  dataDirectory: string;
}

export interface RuntimeKeyStatus {
  configured: boolean;
  envKey: string | null;
}

export interface BootstrapResponse {
  runtime: CodexRuntime;
  project: ProjectInfo | null;
  projects: ProjectInfo[];
  tasks: TaskRecord[];
  config: GuiConfig;
  models: ModelOption[];
  cliConfig: CliConfigSummary;
  runtimeKey: RuntimeKeyStatus;
}
