import { EventEmitter } from "node:events";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { GuiConfig, TaskDeltaPatch, TaskEvent, TaskRecord } from "../src/types.js";

interface StoreSettings {
  version: 1;
  config: GuiConfig;
  recentProjects: string[];
  lastProjectPath: string | null;
  runtimeApiKey: string | null;
}

interface PersistedState {
  settings: StoreSettings;
  tasks: TaskRecord[];
}

const dataDirectory = process.env.CODEX_GUI_DATA_DIR
  ? path.resolve(process.env.CODEX_GUI_DATA_DIR)
  : path.join(os.homedir(), ".codex-gui");

const settingsPath = path.join(dataDirectory, "settings.json");
const tasksPath = path.join(dataDirectory, "tasks.json");

export const taskChanges = new EventEmitter();
taskChanges.setMaxListeners(0);

let settings: StoreSettings = {
  version: 1,
  config: {
    model: "",
    reasoningEffort: "",
    sandboxMode: "workspace-write",
    networkAccess: false,
    webSearch: false,
    persistSession: true,
  },
  recentProjects: [],
  lastProjectPath: null,
  runtimeApiKey: null,
};

const tasks = new Map<string, TaskRecord>();
let persistTimer: NodeJS.Timeout | null = null;
let writeChain: Promise<void> = Promise.resolve();

function nowIso() {
  return new Date().toISOString();
}

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath: string, value: unknown) {
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, filePath);
}

function persistNow() {
  const snapshot: PersistedState = {
    settings,
    tasks: [...tasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };

  writeChain = writeChain
    .catch(() => undefined)
    .then(() => writeJsonAtomic(settingsPath, snapshot.settings))
    .then(() => writeJsonAtomic(tasksPath, snapshot.tasks));

  return writeChain;
}

function schedulePersist() {
  if (persistTimer) {
    return;
  }

  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistNow();
  }, 120);
}

function errorEvent(message: string): TaskEvent {
  const timestamp = nowIso();
  return {
    id: randomUUID(),
    kind: "error",
    title: "任务已中断",
    text: message,
    status: "failed",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export async function initializeStore(defaultConfig: GuiConfig) {
  await mkdir(dataDirectory, { recursive: true });

  const savedSettings = await readJson<StoreSettings>(settingsPath);
  if (savedSettings?.version === 1) {
    settings = {
      ...settings,
      ...savedSettings,
      config: { ...defaultConfig, ...savedSettings.config },
      recentProjects: Array.isArray(savedSettings.recentProjects) ? savedSettings.recentProjects : [],
      runtimeApiKey: typeof savedSettings.runtimeApiKey === "string" && savedSettings.runtimeApiKey ? savedSettings.runtimeApiKey : null,
    };
  } else {
    settings.config = defaultConfig;
  }

  const savedTasks = await readJson<TaskRecord[]>(tasksPath);
  if (Array.isArray(savedTasks)) {
    for (const savedTask of savedTasks.slice(0, 80)) {
      const wasRunning = savedTask.status === "running";
      const task: TaskRecord = {
        ...savedTask,
        events: Array.isArray(savedTask.events) ? savedTask.events : [],
        counters: savedTask.counters ?? {
          commands: 0,
          completedCommands: 0,
          filesChanged: 0,
          toolCalls: 0,
          reasoningSteps: 0,
        },
        runCount: savedTask.runCount ?? 1,
      };

      if (wasRunning) {
        task.status = "failed";
        task.phase = "failed";
        task.error = "GUI 服务重启，任务进程已中断。";
        task.completedAt = nowIso();
        task.events.push(errorEvent(task.error));
      }

      tasks.set(task.id, task);
    }
  }

  await persistNow();
}

export function getGuiConfig(): GuiConfig {
  return { ...settings.config };
}

export function saveGuiConfig(config: GuiConfig) {
  settings.config = { ...config };
  schedulePersist();
  return getGuiConfig();
}

export function getLastProjectPath(): string | null {
  return settings.lastProjectPath;
}

export function getRecentProjectPaths(): string[] {
  return [...settings.recentProjects];
}

export function recordProject(projectPath: string) {
  settings.lastProjectPath = projectPath;
  settings.recentProjects = [projectPath, ...settings.recentProjects.filter((item) => item !== projectPath)].slice(0, 10);
  schedulePersist();
}

export function getDataDirectory() {
  return dataDirectory;
}

export function getRuntimeApiKey(): string | null {
  return settings.runtimeApiKey;
}

export function saveRuntimeApiKey(apiKey: string | null) {
  settings.runtimeApiKey = apiKey?.trim() || null;
  schedulePersist();
  return settings.runtimeApiKey;
}

export function listTasks(projectPath?: string) {
  return [...tasks.values()]
    .filter((task) => !projectPath || task.projectPath === projectPath)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getTask(taskId: string) {
  return tasks.get(taskId) ?? null;
}

export function deleteTask(taskId: string): boolean {
  if (!tasks.has(taskId)) {
    return false;
  }
  tasks.delete(taskId);
  schedulePersist();
  taskChanges.emit("deleted", taskId);
  return true;
}

export function addTask(task: TaskRecord) {
  tasks.set(task.id, task);
  schedulePersist();
  taskChanges.emit("changed", task);
  return task;
}

export function mutateTask(taskId: string, mutate: (task: TaskRecord) => void) {
  const task = tasks.get(taskId);
  if (!task) {
    return null;
  }

  mutate(task);
  task.updatedAt = nowIso();
  schedulePersist();
  taskChanges.emit("changed", task);
  return task;
}

export function mutateTaskStreaming(taskId: string, mutate: (task: TaskRecord) => void) {
  const task = tasks.get(taskId);
  if (!task) {
    return null;
  }

  mutate(task);
  task.updatedAt = nowIso();
  schedulePersist();
  return task;
}

export function emitTaskDelta(patch: TaskDeltaPatch) {
  if (!tasks.has(patch.taskId)) {
    return;
  }
  taskChanges.emit("delta", patch);
}

export function isProjectRunning(projectPath: string) {
  return [...tasks.values()].some((task) => task.projectPath === projectPath && task.status === "running");
}

export async function flushStore() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  await persistNow();
}
