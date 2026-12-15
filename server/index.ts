import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import type { BootstrapResponse, GuiConfig, ModelOption, SandboxMode, TaskDeltaPatch } from "../src/types.js";
import {
  ConfigWriteError,
  ProviderTestError,
  cliConfigPath,
  codexExecutable,
  getCliProjectPaths,
  getCodexVersion,
  getDefaultGuiConfig,
  getModels,
  isCodexAvailable,
  loadCliConfigSummary,
  readProviderEnvKey,
  testProviderConnection,
  testProviderModels,
  updateCliConfig,
} from "./config.js";
import { chooseProjectDirectory, inspectProject, inspectProjects } from "./project.js";
import { cancelTaskRun, createTask, disposeTaskSession, isTaskProcessActive, shutdownRunner, startFollowup } from "./runner.js";
import {
  deleteTask,
  flushStore,
  getDataDirectory,
  getGuiConfig,
  getLastProjectPath,
  getRecentProjectPaths,
  getRuntimeApiKey,
  getTask,
  initializeStore,
  isProjectRunning,
  listTasks,
  recordProject,
  saveGuiConfig,
  saveRuntimeApiKey,
  taskChanges,
} from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const port = Number(process.env.PORT || 4310);
const host = process.env.HOST || "127.0.0.1";

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function stringBody(value: unknown, field: string, maxLength = 100_000) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${field} 不能为空。`);
  }
  if (value.length > maxLength) {
    throw new HttpError(400, `${field} 超过长度限制。`);
  }
  return value.trim();
}

function parseGuiConfig(current: GuiConfig, body: Record<string, unknown>): GuiConfig {
  const sandboxModes: SandboxMode[] = ["read-only", "workspace-write", "danger-full-access"];
  const next: GuiConfig = { ...current };

  if (body.model !== undefined) {
    next.model = stringBody(body.model, "模型", 200);
  }
  if (body.reasoningEffort !== undefined) {
    next.reasoningEffort = stringBody(body.reasoningEffort, "推理强度", 40);
  }
  if (body.sandboxMode !== undefined) {
    if (!sandboxModes.includes(body.sandboxMode as SandboxMode)) {
      throw new HttpError(400, "无效的沙箱模式。");
    }
    next.sandboxMode = body.sandboxMode as SandboxMode;
  }
  for (const key of ["networkAccess", "webSearch", "persistSession"] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== "boolean") {
        throw new HttpError(400, `${key} 必须为布尔值。`);
      }
      next[key] = body[key] as boolean;
    }
  }
  return next;
}

function ensureModel(models: ModelOption[], model: string, fallbackModel: string): ModelOption[] {
  if (models.some((item) => item.slug === model)) {
    return models;
  }
  const usableModel = model || fallbackModel;
  if (!usableModel || models.some((item) => item.slug === usableModel)) {
    return models;
  }
  return [
    ...models,
    {
      slug: usableModel,
      displayName: usableModel,
      description: "来自 Codex CLI 当前配置",
      defaultReasoningLevel: "high",
      reasoningLevels: [
        { effort: "low", description: "更快，适合明确的小任务" },
        { effort: "medium", description: "平衡速度与推理深度" },
        { effort: "high", description: "更深入分析复杂代码" },
        { effort: "max", description: "最大推理深度" },
      ],
    },
  ];
}

async function main() {
  const [cliConfig, version, available] = await Promise.all([
    loadCliConfigSummary(),
    getCodexVersion(),
    isCodexAvailable(),
  ]);
  const cliDefaults = getDefaultGuiConfig();
  let models = await getModels(cliDefaults.model);
  const initialModel = cliDefaults.model || models[0]?.slug || "";
  const selectedModel = models.find((model) => model.slug === initialModel) ?? models[0];
  const defaultConfig: GuiConfig = {
    ...cliDefaults,
    model: initialModel,
    reasoningEffort: cliDefaults.reasoningEffort || selectedModel?.defaultReasoningLevel || selectedModel?.reasoningLevels[0]?.effort || "high",
  };

  await initializeStore(defaultConfig);
  const storedConfig = getGuiConfig();
  models = ensureModel(models, storedConfig.model, initialModel);

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/bootstrap", async (request, response) => {
    const requestedProject = typeof request.query.project === "string" ? request.query.project : null;
    const projectPaths = [
      requestedProject,
      getLastProjectPath(),
      ...getRecentProjectPaths(),
      ...getCliProjectPaths(),
      process.cwd(),
    ].filter((value): value is string => Boolean(value));

    const projects = await inspectProjects(projectPaths, requestedProject ?? getLastProjectPath());
    const selectedPath = projects.find((project) => project.path === requestedProject)?.path
      ?? projects.find((project) => project.path === getLastProjectPath())?.path
      ?? projects[0]?.path
      ?? process.cwd();
    const selectedProject = projects.find((project) => project.path === selectedPath) ?? await inspectProject(selectedPath);

    const payload: BootstrapResponse = {
      runtime: {
        executable: codexExecutable,
        version,
        available,
        dataDirectory: getDataDirectory(),
      },
      project: selectedProject,
      projects,
      tasks: listTasks(),
      config: getGuiConfig(),
      models,
      cliConfig: await loadCliConfigSummary(),
      runtimeKey: {
        configured: Boolean(getRuntimeApiKey()),
        envKey: readProviderEnvKey(),
      },
    };
    response.json(payload);
  });

  app.post("/api/projects/select", async (request, response) => {
    const projectPath = stringBody(request.body?.path, "项目路径", 2_000);
    const project = await inspectProject(projectPath);
    if (!project.exists) {
      throw new HttpError(404, "目录不存在或无法读取。");
    }
    recordProject(project.path);
    response.json(project);
  });

  app.post("/api/projects/browse", async (_request, response) => {
    const selectedPath = await chooseProjectDirectory();
    if (!selectedPath) {
      response.status(204).end();
      return;
    }
    const project = await inspectProject(selectedPath);
    if (!project.exists) {
      throw new HttpError(404, "所选目录无法读取。");
    }
    recordProject(project.path);
    response.json(project);
  });

  app.get("/api/config", async (_request, response) => {
    response.json({ config: getGuiConfig(), models, cliConfig: await loadCliConfigSummary() });
  });

  app.patch("/api/config", (request, response) => {
    const nextConfig = parseGuiConfig(getGuiConfig(), request.body ?? {});
    saveGuiConfig(nextConfig);
    response.json({ config: nextConfig });
  });

  app.get("/api/config/runtime-key", async (_request, response) => {
    const cliConfig = await loadCliConfigSummary();
    response.json({
      runtimeKey: {
        configured: Boolean(getRuntimeApiKey()),
        envKey: readProviderEnvKey(),
      },
      envConfigured: cliConfig.provider.envConfigured,
    });
  });

  app.patch("/api/config/runtime-key", async (request, response) => {
    const value = request.body?.apiKey;
    if (value !== null && typeof value !== "string") {
      throw new HttpError(400, "API Key 必须是字符串。");
    }
    saveRuntimeApiKey(value?.trim() || null);
    const cliConfig = await loadCliConfigSummary();
    response.json({
      runtimeKey: {
        configured: Boolean(getRuntimeApiKey()),
        envKey: readProviderEnvKey(),
      },
      envConfigured: cliConfig.provider.envConfigured,
    });
  });

  app.patch("/api/config/cli", async (request, response) => {
    try {
      const cliConfig = await updateCliConfig(request.body ?? {});
      response.json({ cliConfig });
    } catch (error) {
      if (error instanceof ConfigWriteError) {
        throw new HttpError(error.status, error.message);
      }
      throw error;
    }
  });

  app.post("/api/config/cli/test-models", async (request, response) => {
    try {
      const result = await testProviderModels(request.body ?? {});
      response.json({ result });
    } catch (error) {
      if (error instanceof ProviderTestError) {
        throw new HttpError(error.status, error.message);
      }
      throw error;
    }
  });

  app.post("/api/config/cli/test-connection", async (request, response) => {
    try {
      const result = await testProviderConnection(request.body ?? {}, request.body?.model ?? "");
      response.json({ result });
    } catch (error) {
      if (error instanceof ProviderTestError) {
        throw new HttpError(error.status, error.message);
      }
      throw error;
    }
  });

  app.get("/api/tasks", (request, response) => {
    const projectPath = typeof request.query.project === "string" ? request.query.project : undefined;
    response.json(listTasks(projectPath));
  });

  app.get("/api/tasks/:taskId", (request, response) => {
    const task = getTask(request.params.taskId);
    if (!task) {
      throw new HttpError(404, "任务不存在。");
    }
    response.json(task);
  });

  app.post("/api/tasks", async (request, response) => {
    const projectPath = stringBody(request.body?.projectPath, "项目路径", 2_000);
    const prompt = stringBody(request.body?.prompt, "任务内容");
    const project = await inspectProject(projectPath);
    if (!project.exists) {
      throw new HttpError(404, "项目目录不存在。");
    }
    if (isProjectRunning(project.path)) {
      throw new HttpError(409, "该项目已有任务正在执行，请先等待完成或停止当前任务。");
    }

    recordProject(project.path);
    const task = createTask({ project, prompt, config: getGuiConfig() });
    response.status(201).json(task);
  });

  app.post("/api/tasks/:taskId/messages", (request, response) => {
    const prompt = stringBody(request.body?.prompt, "追加消息");
    const task = getTask(request.params.taskId);
    if (!task) {
      throw new HttpError(404, "任务不存在。");
    }
    if (task.status === "running" || isTaskProcessActive(task.id)) {
      throw new HttpError(409, "当前任务仍在运行。");
    }
    if (!task.threadId || !task.config.persistSession) {
      throw new HttpError(409, "该任务没有可继续的 Codex 会话。");
    }
    response.status(202).json(startFollowup(task.id, prompt));
  });

  app.post("/api/tasks/:taskId/cancel", (request, response) => {
    const task = getTask(request.params.taskId);
    if (!task) {
      throw new HttpError(404, "任务不存在。");
    }
    const cancelled = cancelTaskRun(task.id);
    if (!cancelled) {
      throw new HttpError(409, "任务当前没有运行中的进程。");
    }
    response.status(202).json({ ok: true });
  });

  app.delete("/api/tasks/:taskId", (request, response) => {
    const task = getTask(request.params.taskId);
    if (!task) {
      throw new HttpError(404, "任务不存在。");
    }
    if (task.status === "running" || isTaskProcessActive(task.id)) {
      throw new HttpError(409, "任务正在执行，请先停止后再删除。");
    }
    deleteTask(task.id);
    disposeTaskSession(task.id);
    response.json({ ok: true });
  });

  app.get("/api/tasks/:taskId/stream", (request, response) => {
    const task = getTask(request.params.taskId);
    if (!task) {
      response.status(404).end();
      return;
    }

    response.setHeader("Content-Type", "text/event-stream");
    response.setHeader("Cache-Control", "no-cache, no-transform");
    response.setHeader("Connection", "keep-alive");
    response.flushHeaders();

    const sendTask = (changedTask: typeof task) => {
      if (changedTask.id !== task.id) return;
      response.write(`event: task\ndata: ${JSON.stringify(changedTask)}\n\n`);
    };
    const sendDelta = (patch: TaskDeltaPatch) => {
      if (patch.taskId !== task.id) return;
      response.write(`event: delta\ndata: ${JSON.stringify(patch)}\n\n`);
    };
    const sendDeleted = (deletedId: string) => {
      if (deletedId !== task.id) return;
      response.write(`event: deleted\ndata: ${JSON.stringify(deletedId)}\n\n`);
    };

    taskChanges.on("changed", sendTask);
    taskChanges.on("delta", sendDelta);
    taskChanges.on("deleted", sendDeleted);
    response.write(`event: task\ndata: ${JSON.stringify(task)}\n\n`);
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);

    request.on("close", () => {
      clearInterval(heartbeat);
      taskChanges.off("changed", sendTask);
      taskChanges.off("delta", sendDelta);
      taskChanges.off("deleted", sendDeleted);
    });
  });

  app.get("/api/health", (_request, response) => {
    response.json({ ok: true, version, available, configPath: cliConfigPath });
  });

  if (process.env.NODE_ENV === "production") {
    const distDirectory = path.join(projectRoot, "dist");
    try {
      await access(distDirectory);
      app.use(express.static(distDirectory));
      app.get(/.*/, (_request, response) => response.sendFile(path.join(distDirectory, "index.html")));
    } catch {
      // Build output is optional while developing.
    }
  }

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : "服务器发生未知错误。";
    if (status >= 500) {
      console.error(error);
    }
    response.status(status).json({ error: message });
  });

  const server = app.listen(port, host, () => {
    console.log(`Codex Control API listening on http://${host}:${port}`);
  });

  const shutdown = async () => {
    server.close();
    shutdownRunner();
    await flushStore();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
