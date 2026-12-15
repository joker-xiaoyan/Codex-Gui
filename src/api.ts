import type {
  BootstrapResponse,
  CliConfigPatch,
  CliConfigSummary,
  GuiConfig,
  ProjectInfo,
  ProviderConnectionResult,
  ProviderModelsResult,
  ProviderTestRequest,
  RuntimeKeyStatus,
  TaskRecord,
} from "./types";

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options?.body ? { "Content-Type": "application/json" } : {}),
      ...options?.headers,
    },
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const payload = (await response.json().catch(() => null)) as { error?: string } | T | null;
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
      ? payload.error
      : `请求失败 (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return payload as T;
}

export const api = {
  bootstrap(projectPath?: string | null) {
    const query = projectPath ? `?project=${encodeURIComponent(projectPath)}` : "";
    return request<BootstrapResponse>(`/api/bootstrap${query}`);
  },

  selectProject(projectPath: string) {
    return request<ProjectInfo>("/api/projects/select", {
      method: "POST",
      body: JSON.stringify({ path: projectPath }),
    });
  },

  browseProject() {
    return request<ProjectInfo | undefined>("/api/projects/browse", { method: "POST" });
  },

  saveConfig(config: GuiConfig) {
    return request<{ config: GuiConfig }>("/api/config", {
      method: "PATCH",
      body: JSON.stringify(config),
    });
  },

  getRuntimeKey() {
    return request<{ runtimeKey: RuntimeKeyStatus; envConfigured: boolean | null }>("/api/config/runtime-key");
  },

  saveRuntimeKey(apiKey: string | null) {
    return request<{ runtimeKey: RuntimeKeyStatus; envConfigured: boolean | null }>("/api/config/runtime-key", {
      method: "PATCH",
      body: JSON.stringify({ apiKey }),
    });
  },

  saveCliConfig(patch: CliConfigPatch) {
    return request<{ cliConfig: CliConfigSummary }>("/api/config/cli", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  testProviderModels(payload: ProviderTestRequest) {
    return request<{ result: ProviderModelsResult }>("/api/config/cli/test-models", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  testProviderConnection(payload: ProviderTestRequest & { model: string }) {
    return request<{ result: ProviderConnectionResult }>("/api/config/cli/test-connection", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  listTasks() {
    return request<TaskRecord[]>("/api/tasks");
  },

  getTask(taskId: string) {
    return request<TaskRecord>(`/api/tasks/${encodeURIComponent(taskId)}`);
  },

  createTask(projectPath: string, prompt: string) {
    return request<TaskRecord>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({ projectPath, prompt }),
    });
  },

  appendMessage(taskId: string, prompt: string) {
    return request<TaskRecord>(`/api/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ prompt }),
    });
  },

  cancelTask(taskId: string) {
    return request<{ ok: true }>(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" });
  },

  deleteTask(taskId: string) {
    return request<{ ok: true }>(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
  },
};
