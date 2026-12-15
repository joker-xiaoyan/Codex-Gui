import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import type {
  GuiConfig,
  ProjectInfo,
  TaskDeltaPatch,
  TaskEvent,
  TaskEventDeltaPatch,
  TaskEventKind,
  TaskEventStatus,
  TaskRecord,
} from "../src/types.js";
import { codexExecutable, readProviderEnvKey } from "./config.js";
import { CodexAppServerSession, type CodexAppServerExitInfo } from "./codexAppServer.js";
import {
  addTask,
  emitTaskDelta,
  getRuntimeApiKey,
  getTask,
  mutateTask,
  mutateTaskStreaming,
} from "./store.js";

interface RuntimeState {
  session: CodexAppServerSession | null;
  threadId: string | null;
  activeTurnId: string | null;
  running: boolean;
  cancelRequested: boolean;
  envSignature: string;
  idleTimer: NodeJS.Timeout | null;
  interruptTimer: NodeJS.Timeout | null;
}

interface AppServerItem {
  type?: string;
  id?: string;
  text?: string;
  summary?: unknown;
  content?: unknown;
  command?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  status?: string;
  changes?: unknown;
  server?: string;
  tool?: string;
  namespace?: string;
  query?: string;
  error?: unknown;
  result?: unknown;
  arguments?: unknown;
  contentItems?: unknown;
  success?: boolean | null;
  [key: string]: unknown;
}

const runtimes = new Map<string, RuntimeState>();
const pendingEventDeltas = new Map<string, Map<string, string>>();
const pendingDeltaTimers = new Map<string, NodeJS.Timeout>();
const IDLE_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

const fatalCodexErrorPattern =
  /(insufficient[_\s]quota|exceeded your current quota|invalid[_\s]api[_\s]key|incorrect api key|unauthorized|authentication failed|\b401\b|\b403\b)/i;
const reconnectNoticePattern = /^Reconnecting\.\.\.\s*(\d+)\/(\d+)\s*\((.*)\)\s*$/i;
const transientCodexErrorPattern =
  /(stream disconnected before completion|concurrency limit exceeded|please retry later|connection reset|econnreset|etimedout|timed out|network is unreachable)/i;
const ignoredItemTypes = new Set([
  "userMessage",
  "functionCallOutput",
  "hookPrompt",
  "contextCompaction",
  "enteredReviewMode",
  "exitedReviewMode",
]);

function nowIso() {
  return new Date().toISOString();
}

function isFatalCodexError(message: string) {
  return fatalCodexErrorPattern.test(message);
}

function parseReconnectNotice(message: string) {
  const compact = message.replace(/\s+/g, " ").trim();
  const match = reconnectNoticePattern.exec(compact);
  if (match) {
    return { attempt: Number(match[1]), total: Number(match[2]), detail: match[3] };
  }
  if (!isFatalCodexError(compact) && transientCodexErrorPattern.test(compact)) {
    return { attempt: null, total: null, detail: compact };
  }
  return null;
}

function formatRetryNotice(notice: { attempt: number | null; total: number | null; detail: string }) {
  const plural = /concurrency limit exceeded/i.test(notice.detail);
  const attemptText = notice.attempt && notice.total ? `（第 ${notice.attempt}/${notice.total} 次）` : "";
  return {
    title: plural ? "账户并发受限，正在自动重试" : "连接波动，正在自动重试",
    text: plural
      ? `当前账号同时运行的任务过多，Codex 正在自动重试${attemptText}，恢复后会继续显示回复。`
      : `连接中断，Codex 正在自动重试${attemptText}，恢复后会继续显示回复。`,
    detail: notice.detail,
  };
}

function runtimeErrorEventId(task: TaskRecord) {
  return `runtime-error:${task.runCount}`;
}

function compactStringify(value: unknown, limit = 2_000) {
  if (value === undefined || value === null) {
    return "";
  }
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}

function extractErrorMessage(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["message", "error", "detail"]) {
      if (typeof record[key] === "string") {
        return record[key] as string;
      }
    }
  }
  return compactStringify(value) || "Codex CLI 返回了未知错误。";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function truncate(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function upsertRuntimeErrorEvent(task: TaskRecord, message: string, status: TaskEventStatus) {
  const timestamp = nowIso();
  const id = runtimeErrorEventId(task);
  const title = status === "failed" ? "执行失败" : "Codex 连接异常";
  const existing = task.events.find((event) => event.id === id);
  if (existing) {
    existing.kind = "error";
    existing.title = title;
    existing.text = message;
    existing.status = status;
    existing.updatedAt = timestamp;
    existing.metadata = { ...(existing.metadata ?? {}), transient: false };
    return;
  }
  task.events.push({
    id,
    kind: "error",
    title,
    text: message,
    status,
    createdAt: timestamp,
    updatedAt: timestamp,
    metadata: { transient: false },
  });
}

function upsertRetryEvent(task: TaskRecord, notice: ReturnType<typeof formatRetryNotice>) {
  const timestamp = nowIso();
  const id = runtimeErrorEventId(task);
  const existing = task.events.find((event) => event.id === id);
  if (existing) {
    existing.kind = "error";
    existing.title = notice.title;
    existing.text = notice.text;
    existing.status = "running";
    existing.updatedAt = timestamp;
    existing.metadata = { ...(existing.metadata ?? {}), transient: true, detail: notice.detail };
    return;
  }
  task.events.push({
    id,
    kind: "error",
    title: notice.title,
    text: notice.text,
    status: "running",
    createdAt: timestamp,
    updatedAt: timestamp,
    metadata: { transient: true, detail: notice.detail },
  });
}

function settleRuntimeRetryEvent(task: TaskRecord) {
  const runtimeError = task.events.find((event) => event.id === runtimeErrorEventId(task));
  if (runtimeError && runtimeError.status === "running") {
    runtimeError.status = "completed";
    runtimeError.title = "连接已恢复";
    runtimeError.text = "已自动恢复连接，继续处理请求。";
    runtimeError.updatedAt = nowIso();
  }
  if (task.error && parseReconnectNotice(task.error)) {
    task.error = null;
  }
}

function clearLiveProgressEvents(task: TaskRecord) {
  for (const event of task.events) {
    if (event.kind === "system" && event.metadata?.live === true) {
      event.metadata = { ...event.metadata, live: false };
    }
  }
}

function applyTaskFailure(task: TaskRecord, message: string) {
  if (task.status === "cancelled" || task.status === "completed") {
    return;
  }
  clearLiveProgressEvents(task);
  task.status = "failed";
  task.phase = "failed";
  task.error = message;
  task.completedAt = nowIso();
  upsertRuntimeErrorEvent(task, message, "failed");
}

function finalizeCancelledTask(task: TaskRecord) {
  if (task.status === "cancelled") {
    return;
  }
  const timestamp = nowIso();
  task.events = task.events.filter(
    (event) => !(event.kind === "assistant" && event.status === "running" && !event.text.trim()),
  );
  for (const event of task.events) {
    if (event.status === "running") {
      event.status = "failed";
      event.updatedAt = timestamp;
    }
  }
  clearLiveProgressEvents(task);
  task.status = "cancelled";
  task.phase = "cancelled";
  task.completedAt = timestamp;
  const runtimeError = task.events.find(
    (event) => event.id === runtimeErrorEventId(task) && event.status === "failed",
  );
  if (runtimeError) {
    runtimeError.status = "completed";
    runtimeError.title = "任务已停止";
    runtimeError.updatedAt = timestamp;
  }
  const stopEventId = `stopped:${task.runCount}`;
  if (!task.events.some((event) => event.id === stopEventId)) {
    task.events.push({
      id: stopEventId,
      kind: "system",
      title: "任务已停止",
      text: "Codex 会话已由用户中断。",
      status: "completed",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }
}

function makeTaskTitle(prompt: string) {
  const compact = prompt.replace(/\s+/g, " ").trim();
  if (compact.length <= 54) {
    return compact;
  }
  return `${compact.slice(0, 53)}…`;
}

function updateProgress(task: TaskRecord, progress: number, phase?: TaskRecord["phase"]) {
  task.progress = Math.max(task.progress, Math.min(100, progress));
  if (phase) {
    task.phase = phase;
  }
}

function mutateTaskStructured(taskId: string, mutate: (task: TaskRecord) => void) {
  flushTaskDeltas(taskId);
  return mutateTask(taskId, mutate);
}

function queueEventDelta(taskId: string, eventId: string, delta: string) {
  if (!delta) {
    return;
  }
  let events = pendingEventDeltas.get(taskId);
  if (!events) {
    events = new Map();
    pendingEventDeltas.set(taskId, events);
  }
  events.set(eventId, `${events.get(eventId) ?? ""}${delta}`);
  if (!pendingDeltaTimers.has(taskId)) {
    const timer = setTimeout(() => {
      pendingDeltaTimers.delete(taskId);
      flushTaskDeltas(taskId);
    }, 32);
    timer.unref?.();
    pendingDeltaTimers.set(taskId, timer);
  }
}

function flushTaskDeltas(taskId: string) {
  const timer = pendingDeltaTimers.get(taskId);
  if (timer) {
    clearTimeout(timer);
    pendingDeltaTimers.delete(taskId);
  }
  const pending = pendingEventDeltas.get(taskId);
  if (!pending || pending.size === 0) {
    return;
  }
  pendingEventDeltas.delete(taskId);
  const patches: TaskEventDeltaPatch[] = [];
  const stamp = nowIso();
  mutateTaskStreaming(taskId, (task) => {
    for (const [eventId, append] of pending) {
      const event = task.events.find((candidate) => candidate.id === eventId);
      if (!event) {
        continue;
      }
      event.text += append;
      event.updatedAt = stamp;
      patches.push({ eventId, textAppend: append });
    }
  });
  if (patches.length === 0) {
    return;
  }
  const patch: TaskDeltaPatch = {
    taskId,
    updatedAt: stamp,
    events: patches,
  };
  emitTaskDelta(patch);
}

function clearPendingDeltas(taskId: string) {
  const timer = pendingDeltaTimers.get(taskId);
  if (timer) {
    clearTimeout(timer);
    pendingDeltaTimers.delete(taskId);
  }
  pendingEventDeltas.delete(taskId);
}

function buildSessionArgs(config: GuiConfig) {
  const args: string[] = [];
  if (config.model) {
    args.push("-c", `model=${JSON.stringify(config.model)}`);
  }
  if (config.reasoningEffort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(config.reasoningEffort)}`);
  }
  args.push("-c", 'approval_policy="never"');
  args.push("-c", `sandbox_mode=${JSON.stringify(config.sandboxMode)}`);
  if (config.networkAccess) {
    args.push("-c", "sandbox_workspace_write.network_access=true");
  }
  if (config.webSearch) {
    args.push("-c", 'web_search="live"');
  }
  return args;
}

function buildChildEnv() {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    TERM: "dumb",
    CODEX_GUI: "1",
  };
  const runtimeApiKey = getRuntimeApiKey();
  const providerEnvKey = readProviderEnvKey();
  if (runtimeApiKey && providerEnvKey) {
    childEnv[providerEnvKey] = runtimeApiKey;
  }
  return { childEnv, signature: `${providerEnvKey ?? ""}:${runtimeApiKey ?? ""}` };
}

function buildThreadStartParams(task: TaskRecord) {
  return {
    cwd: task.projectPath,
    model: task.config.model || null,
    approvalPolicy: "never",
    sandbox: task.config.sandboxMode,
    ephemeral: !task.config.persistSession,
  };
}

function buildThreadResumeParams(task: TaskRecord, threadId: string) {
  return {
    threadId,
    cwd: task.projectPath,
    model: task.config.model || null,
    approvalPolicy: "never",
    sandbox: task.config.sandboxMode,
  };
}

function buildTurnStartParams(task: TaskRecord, threadId: string, prompt: string) {
  return {
    threadId,
    input: [{ type: "text", text: prompt, text_elements: [] }],
    model: task.config.model || null,
    effort: task.config.reasoningEffort || null,
  };
}

function handleServerRequest(method: string, _params: Record<string, unknown>) {
  if (
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval" ||
    method === "applyPatchApproval" ||
    method === "execCommandApproval"
  ) {
    return { decision: "decline" };
  }
  if (method === "item/tool/requestUserInput") {
    return { answers: {} };
  }
  throw new Error(`Codex GUI 不支持交互式请求：${method}`);
}

function itemRawStatus(item: AppServerItem) {
  return typeof item.status === "string" ? item.status : "";
}

function upsertAppItem(task: TaskRecord, item: AppServerItem, phase: "started" | "completed") {
  const type = typeof item.type === "string" ? item.type : "";
  if (!type || ignoredItemTypes.has(type)) {
    return;
  }
  const itemId = typeof item.id === "string" && item.id ? item.id : `item-${randomUUID()}`;
  const eventId = `${task.runCount}:${itemId}`;
  const timestamp = nowIso();
  const index = task.events.findIndex((event) => event.id === eventId);
  const existing = index >= 0 ? task.events[index] : null;

  const apply = (
    event: TaskEvent,
    template: Omit<TaskEvent, "id" | "createdAt" | "updatedAt">,
  ) => {
    event.kind = template.kind;
    event.title = template.title;
    event.text = template.text;
    event.status = template.status;
    event.updatedAt = timestamp;
    event.metadata = { ...(event.metadata ?? {}), ...(template.metadata ?? {}) };
  };

  if (type === "agentMessage") {
    const fullText = typeof item.text === "string" ? item.text : "";
    const template: Omit<TaskEvent, "id" | "createdAt" | "updatedAt"> = {
      kind: "assistant",
      title: "Codex",
      text: phase === "completed" ? fullText : "",
      status: phase === "completed" ? "completed" : "running",
      metadata: { progressActivity: "answer" },
    };
    if (existing) {
      if (phase === "completed") {
        existing.text = fullText || existing.text;
        existing.status = "completed";
        existing.updatedAt = timestamp;
        existing.metadata = { ...(existing.metadata ?? {}), progressActivity: "answer" };
      } else {
        existing.title = "Codex";
        existing.status = "running";
        existing.updatedAt = timestamp;
      }
    } else if (phase === "started" || fullText) {
      const created: TaskEvent = {
        id: eventId,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...template,
      };
      task.events.push(created);
    }
    updateProgress(task, phase === "completed" ? 91 : 84, "summarizing");
    return;
  }

  if (type === "reasoning") {
    const fullText = stringList(item.summary).join("\n") || stringList(item.content).join("\n");
    if (!existing) {
      const ordinal = task.counters.reasoningSteps + 1;
      task.counters.reasoningSteps = ordinal;
      const created: TaskEvent = {
        id: eventId,
        kind: "system",
        title: `分析步骤 ${ordinal}`,
        text: phase === "completed" ? fullText || "已完成一步分析，继续推进执行。" : "",
        status: phase === "completed" ? "completed" : "running",
        createdAt: timestamp,
        updatedAt: timestamp,
        metadata: { progressActivity: "reasoning", live: true },
      };
      task.events.push(created);
      updateProgress(task, 42, "thinking");
    } else if (phase === "completed") {
      existing.text = fullText || existing.text || "已完成一步分析，继续推进执行。";
      existing.status = "completed";
      existing.metadata = { ...(existing.metadata ?? {}), live: false };
      existing.updatedAt = timestamp;
      updateProgress(task, 46, "thinking");
    } else {
      existing.status = "running";
      existing.updatedAt = timestamp;
    }
    return;
  }

  if (type === "commandExecution") {
    const command = typeof item.command === "string" ? item.command : "";
    const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
    const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
    const rawStatus = itemRawStatus(item);
    const failed =
      rawStatus === "failed" ||
      rawStatus === "declined" ||
      (rawStatus === "completed" && exitCode !== null && exitCode !== 0);
    const status: TaskEventStatus = phase === "completed" ? (failed ? "failed" : "completed") : "running";
    if (!existing) {
      task.counters.commands += 1;
      const created: TaskEvent = {
        id: eventId,
        kind: "command",
        title: truncate(command || "执行命令", 80),
        text: phase === "completed" ? output : "",
        status,
        createdAt: timestamp,
        updatedAt: timestamp,
        metadata: { command, exitCode, progressActivity: "command" },
      };
      task.events.push(created);
      updateProgress(task, 60, "executing");
    } else {
      if (command) {
        existing.title = truncate(command, 80);
      }
      if (phase === "completed") {
        if (output) {
          existing.text = output;
        }
        existing.status = status;
        updateProgress(task, 72, "executing");
      }
      existing.updatedAt = timestamp;
      existing.metadata = {
        ...(existing.metadata ?? {}),
        ...(command ? { command } : {}),
        exitCode,
      };
    }
    if (phase === "completed") {
      const event = task.events.find((candidate) => candidate.id === eventId);
      if (event && !event.metadata?.completedCounted) {
        event.metadata = { ...(event.metadata ?? {}), completedCounted: true };
        task.counters.completedCommands += 1;
      }
    }
    return;
  }

  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
    const paths = changes
      .map((change) => String(change.path ?? change.file ?? ""))
      .filter(Boolean);
    const rawStatus = itemRawStatus(item);
    const failed = rawStatus === "failed" || rawStatus === "declined";
    const status: TaskEventStatus = phase === "completed" ? (failed ? "failed" : "completed") : "running";
    const text = paths.length > 0 ? paths.join("\n") : compactStringify(changes);
    if (!existing) {
      const created: TaskEvent = {
        id: eventId,
        kind: "file",
        title: paths.length > 0 ? `更新 ${paths.length} 个文件` : "文件变更",
        text,
        status,
        createdAt: timestamp,
        updatedAt: timestamp,
        metadata: { changes: changes.slice(0, 40), progressActivity: "file" },
      };
      task.events.push(created);
      updateProgress(task, 74, "executing");
    } else {
      if (paths.length > 0) {
        existing.title = `更新 ${paths.length} 个文件`;
        existing.text = text;
      }
      if (phase === "completed") {
        existing.status = status;
      }
      existing.updatedAt = timestamp;
      existing.metadata = { ...(existing.metadata ?? {}), changes: changes.slice(0, 40) };
    }
    if (phase === "completed") {
      const event = task.events.find((candidate) => candidate.id === eventId);
      if (event && !event.metadata?.completedCounted) {
        event.metadata = { ...(event.metadata ?? {}), completedCounted: true };
        task.counters.filesChanged += Math.max(1, changes.length);
      }
      updateProgress(task, 78, "executing");
    }
    return;
  }

  if (type === "plan") {
    const text = typeof item.text === "string" ? item.text : "";
    if (!existing) {
      const created: TaskEvent = {
        id: eventId,
        kind: "plan",
        title: "执行计划",
        text,
        status: phase === "completed" ? "completed" : "running",
        createdAt: timestamp,
        updatedAt: timestamp,
        metadata: { progressActivity: "plan" },
      };
      task.events.push(created);
    } else {
      if (phase === "completed" && text) {
        existing.text = text;
      }
      existing.status = phase === "completed" ? "completed" : "running";
      existing.updatedAt = timestamp;
    }
    updateProgress(task, 36, "thinking");
    return;
  }

  if (type === "webSearch") {
    const query = typeof item.query === "string" ? item.query : compactStringify(item.action ?? item);
    const status: TaskEventStatus = phase === "completed" ? "completed" : "running";
    if (!existing) {
      const created: TaskEvent = {
        id: eventId,
        kind: "search",
        title: "Web 检索",
        text: phase === "completed" ? query : query || "正在检索…",
        status,
        createdAt: timestamp,
        updatedAt: timestamp,
        metadata: { query, progressActivity: "search" },
      };
      task.events.push(created);
      updateProgress(task, 58, "executing");
    } else {
      existing.status = status;
      existing.updatedAt = timestamp;
    }
    return;
  }

  const isToolItem =
    type === "mcpToolCall" ||
    type === "dynamicToolCall" ||
    type === "collabAgentToolCall" ||
    type === "subAgentActivity";
  if (!existing) {
    task.counters.toolCalls += 1;
  }
  const rawStatus = itemRawStatus(item);
  const failed = rawStatus === "failed" || rawStatus === "declined" || item.error !== undefined && item.error !== null;
  const status: TaskEventStatus = phase === "completed" ? (failed ? "failed" : "completed") : "running";
  const server = typeof item.server === "string" ? item.server : "";
  const toolName = [server, typeof item.tool === "string" ? item.tool : "", typeof item.namespace === "string" ? item.namespace : ""]
    .filter(Boolean)
    .join(" / ");
  const title = isToolItem ? toolName || type : type || "工具调用";
  const completedText = compactStringify(
    item.result ?? item.error ?? item.content ?? item.contentItems ?? item.arguments ?? item,
  );
  if (!existing) {
    const kind: TaskEventKind = isToolItem ? "tool" : "tool";
    const created: TaskEvent = {
      id: eventId,
      kind,
      title,
      text: phase === "completed" ? completedText : "工具调用进行中。",
      status,
      createdAt: timestamp,
      updatedAt: timestamp,
      metadata: { tool: title, progressActivity: "tool" },
    };
    task.events.push(created);
    updateProgress(task, 62, "executing");
  } else {
    if (phase === "completed") {
      existing.text = completedText || existing.text;
      existing.status = status;
    }
    existing.updatedAt = timestamp;
  }
}

function handleTextDelta(
  taskId: string,
  state: RuntimeState,
  method: string,
  itemId: string,
  delta: string,
) {
  if (!state.running || !delta) {
    return;
  }
  const itemType =
    method === "item/agentMessage/delta"
      ? "agentMessage"
      : method === "item/plan/delta"
        ? "plan"
        : method === "item/commandExecution/outputDelta"
          ? "commandExecution"
          : method === "item/reasoning/summaryTextDelta"
            ? "reasoning"
            : "";
  if (!itemType) {
    return;
  }
  const task = getTask(taskId);
  if (!task || task.status !== "running") {
    return;
  }
  const eventId = `${task.runCount}:${itemId}`;
  if (!task.events.some((event) => event.id === eventId)) {
    mutateTaskStructured(taskId, (current) => {
      if (current.status !== "running") {
        return;
      }
      settleRuntimeRetryEvent(current);
      upsertAppItem(current, { id: itemId, type: itemType }, "started");
    });
  }
  queueEventDelta(taskId, eventId, delta);
}

function handleSessionExit(
  taskId: string,
  state: RuntimeState,
  session: CodexAppServerSession,
  info: CodexAppServerExitInfo,
) {
  if (state.session !== session) {
    return;
  }
  state.session = null;
  state.threadId = null;
  state.activeTurnId = null;
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  if (!state.running) {
    if (runtimes.get(taskId) === state) {
      runtimes.delete(taskId);
    }
    return;
  }
  state.running = false;
  const stderrLine = info.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  const message = state.cancelRequested
    ? ""
    : stderrLine
      ? `Codex 会话已退出：${stderrLine}`
      : `Codex 会话意外退出（退出码 ${info.code ?? info.signal ?? "unknown"}）。`;
  const wasCancelled = state.cancelRequested;
  state.cancelRequested = false;
  if (state.interruptTimer) {
    clearTimeout(state.interruptTimer);
    state.interruptTimer = null;
  }
  mutateTaskStructured(taskId, (task) => {
    if (wasCancelled) {
      finalizeCancelledTask(task);
    } else {
      task.error = message;
      applyTaskFailure(task, message);
    }
  });
  if (runtimes.get(taskId) === state) {
    runtimes.delete(taskId);
  }
}

function processNotification(
  taskId: string,
  state: RuntimeState,
  method: string,
  params: Record<string, unknown>,
) {
  if (runtimes.get(taskId) !== state) {
    return;
  }
  const threadId = typeof params.threadId === "string" ? params.threadId : "";
  if (threadId && state.threadId && threadId !== state.threadId) {
    return;
  }

  if (method === "turn/started") {
    const turn = (params.turn && typeof params.turn === "object" ? params.turn : {}) as Record<string, unknown>;
    if (typeof turn.id === "string") {
      state.activeTurnId = turn.id;
    }
    mutateTaskStructured(taskId, (task) => {
      if (task.status !== "running") {
        return;
      }
      updateProgress(task, Math.max(task.progress, 24), "thinking");
      settleRuntimeRetryEvent(task);
    });
    return;
  }

  if (method === "turn/completed") {
    const turn = (params.turn && typeof params.turn === "object" ? params.turn : {}) as Record<string, unknown>;
    finalizeTurn(taskId, state, turn);
    return;
  }

  if (method === "error") {
    handleErrorNotification(taskId, state, params);
    return;
  }

  if (method === "item/started" || method === "item/completed") {
    const item = (params.item && typeof params.item === "object" ? params.item : {}) as AppServerItem;
    if (typeof item.type !== "string") {
      return;
    }
    if (ignoredItemTypes.has(item.type)) {
      return;
    }
    mutateTaskStructured(taskId, (task) => {
      if (task.status !== "running") {
        return;
      }
      settleRuntimeRetryEvent(task);
      upsertAppItem(task, item, method === "item/started" ? "started" : "completed");
    });
    return;
  }

  if (
    method === "item/agentMessage/delta" ||
    method === "item/plan/delta" ||
    method === "item/commandExecution/outputDelta" ||
    method === "item/reasoning/summaryTextDelta"
  ) {
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (itemId && delta) {
      handleTextDelta(taskId, state, method, itemId, delta);
    }
    return;
  }

  if (method === "item/reasoning/summaryPartAdded") {
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    if (itemId) {
      const task = getTask(taskId);
      const eventId = task ? `${task.runCount}:${itemId}` : "";
      const existing = task?.events.find((event) => event.id === eventId);
      if (existing && existing.text && !existing.text.endsWith("\n")) {
        queueEventDelta(taskId, eventId, "\n");
      }
    }
  }
}

function handleErrorNotification(taskId: string, state: RuntimeState, params: Record<string, unknown>) {
  const message = extractErrorMessage(params.error ?? params.message ?? params);
  const willRetry = params.willRetry === true;
  const reconnect = parseReconnectNotice(message);
  const fatal = isFatalCodexError(message);
  mutateTaskStructured(taskId, (task) => {
    if (task.status !== "running") {
      return;
    }
    if (willRetry || (reconnect && !fatal)) {
      upsertRetryEvent(task, formatRetryNotice(reconnect ?? { attempt: null, total: null, detail: message }));
      return;
    }
    task.error = message;
    if (fatal) {
      applyTaskFailure(task, message);
    } else {
      upsertRuntimeErrorEvent(task, message, "running");
    }
  });
  if (fatal) {
    state.running = false;
    state.activeTurnId = null;
    state.cancelRequested = false;
    clearRuntimeTimers(state);
    closeRuntimeSession(taskId, state);
  }
}

function finalizeTurn(taskId: string, state: RuntimeState, turn: Record<string, unknown>) {
  const wasCancelRequested = state.cancelRequested;
  state.activeTurnId = null;
  state.running = false;
  state.cancelRequested = false;
  clearRuntimeTimers(state);
  scheduleIdleClose(taskId, state);
  const status = typeof turn.status === "string" ? turn.status : "failed";
  mutateTaskStructured(taskId, (task) => {
    if (wasCancelRequested || status === "interrupted" || task.status === "cancelled") {
      finalizeCancelledTask(task);
      return;
    }
    if (status === "completed") {
      settleRuntimeRetryEvent(task);
      clearLiveProgressEvents(task);
      task.status = "completed";
      task.phase = "complete";
      task.progress = 100;
      task.exitCode = 0;
      task.error = null;
      task.completedAt = nowIso();
      return;
    }
    const errorValue = turn.error ?? task.error ?? "Codex CLI 执行失败。";
    const message = extractErrorMessage(errorValue);
    task.error = message;
    applyTaskFailure(task, message);
  });
}

function clearRuntimeTimers(state: RuntimeState) {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  if (state.interruptTimer) {
    clearTimeout(state.interruptTimer);
    state.interruptTimer = null;
  }
}

function scheduleIdleClose(taskId: string, state: RuntimeState) {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
  }
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    if (state.running || runtimes.get(taskId) !== state) {
      return;
    }
    runtimes.delete(taskId);
    const session = state.session;
    state.session = null;
    state.threadId = null;
    session?.close();
  }, IDLE_SESSION_TIMEOUT_MS);
  state.idleTimer.unref?.();
}

function closeRuntimeSession(taskId: string, state: RuntimeState) {
  clearRuntimeTimers(state);
  if (runtimes.get(taskId) === state) {
    runtimes.delete(taskId);
  }
  const session = state.session;
  state.session = null;
  state.threadId = null;
  session?.close();
}

async function ensureSession(taskId: string, state: RuntimeState) {
  const task = getTask(taskId);
  if (!task) {
    throw new Error("任务不存在。");
  }
  const { childEnv, signature } = buildChildEnv();
  if (state.session && !state.session.isClosed && state.envSignature !== signature) {
    const old = state.session;
    state.session = null;
    state.threadId = null;
    old.close();
  }
  if (state.session && !state.session.isClosed) {
    return state.session;
  }
  state.session = null;
  state.threadId = null;
  state.activeTurnId = null;
  state.envSignature = signature;
  let session!: CodexAppServerSession;
  session = new CodexAppServerSession({
    executable: codexExecutable,
    args: buildSessionArgs(task.config),
    cwd: task.projectPath,
    env: childEnv,
    handlers: {
      onNotification: (method, params) => processNotification(taskId, state, method, params),
      onServerRequest: (method, params) => handleServerRequest(method, params),
      onExit: (info) => handleSessionExit(taskId, state, session, info),
    },
  });
  state.session = session;
  try {
    await session.ready;
  } catch (error) {
    if (state.session === session) {
      state.session = null;
    }
    session.close();
    throw error;
  }
  if (session.isClosed) {
    state.session = null;
    throw new Error("Codex app-server 启动后立即退出。");
  }
  return session;
}

function finishCancelledBeforeTurn(taskId: string, state: RuntimeState) {
  state.running = false;
  state.activeTurnId = null;
  state.cancelRequested = false;
  clearRuntimeTimers(state);
  mutateTaskStructured(taskId, (task) => finalizeCancelledTask(task));
  if (state.session && !state.session.isClosed && state.threadId) {
    scheduleIdleClose(taskId, state);
  } else {
    closeRuntimeSession(taskId, state);
  }
}

async function startRun(taskId: string, state: RuntimeState, prompt: string, followup: boolean) {
  try {
    const task = getTask(taskId);
    if (!task || task.status !== "running") {
      finishCancelledBeforeTurn(taskId, state);
      return;
    }
    await access(task.projectPath).catch(() => {
      throw new Error(`项目目录不存在：${task.projectPath}`);
    });
    if (state.cancelRequested) {
      finishCancelledBeforeTurn(taskId, state);
      return;
    }
    const session = await ensureSession(taskId, state);
    if (state.cancelRequested) {
      finishCancelledBeforeTurn(taskId, state);
      return;
    }
    let threadId = state.threadId;
    if (!threadId) {
      const current = getTask(taskId);
      if (!current) {
        return;
      }
      if (followup && current.threadId) {
        const resumed = await session.request<Record<string, unknown>>(
          "thread/resume",
          buildThreadResumeParams(current, current.threadId),
        );
        const thread = (resumed.thread && typeof resumed.thread === "object" ? resumed.thread : {}) as Record<string, unknown>;
        threadId = typeof thread.id === "string" && thread.id ? thread.id : current.threadId;
      } else {
        const started = await session.request<Record<string, unknown>>(
          "thread/start",
          buildThreadStartParams(current),
        );
        const thread = (started.thread && typeof started.thread === "object" ? started.thread : {}) as Record<string, unknown>;
        if (typeof thread.id !== "string" || !thread.id) {
          throw new Error("Codex 会话未返回 thread id。");
        }
        threadId = thread.id;
      }
      state.threadId = threadId;
      mutateTaskStructured(taskId, (record) => {
        record.threadId = threadId;
      });
    }
    if (state.cancelRequested) {
      finishCancelledBeforeTurn(taskId, state);
      return;
    }
    const current = getTask(taskId);
    if (!current || current.status !== "running") {
      finishCancelledBeforeTurn(taskId, state);
      return;
    }
    const startedTurn = await session.request<Record<string, unknown>>(
      "turn/start",
      buildTurnStartParams(current, threadId, prompt),
      60_000,
    );
    const turn = (startedTurn.turn && typeof startedTurn.turn === "object" ? startedTurn.turn : {}) as Record<string, unknown>;
    if (typeof turn.id === "string") {
      state.activeTurnId = turn.id;
    }
    if (state.cancelRequested && state.activeTurnId) {
      void session.request("turn/interrupt", { threadId, turnId: state.activeTurnId }, 5_000).catch(() => undefined);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const taskNow = getTask(taskId);
    if (!taskNow || runtimes.get(taskId) !== state) {
      return;
    }
    if (state.cancelRequested || taskNow.status === "cancelled") {
      finishCancelledBeforeTurn(taskId, state);
      return;
    }
    if (taskNow.status !== "running") {
      return;
    }
    state.running = false;
    state.activeTurnId = null;
    state.cancelRequested = false;
    clearRuntimeTimers(state);
    const session = state.session;
    const transportFailed = !session || session.isClosed;
    mutateTaskStructured(taskId, (task) => {
      task.error = message;
      applyTaskFailure(task, message);
    });
    if (transportFailed) {
      closeRuntimeSession(taskId, state);
    } else {
      scheduleIdleClose(taskId, state);
    }
  }
}

function beginRun(taskId: string, prompt: string, followup: boolean) {
  const existing = runtimes.get(taskId);
  if (existing?.running) {
    throw new Error("当前任务仍在运行。");
  }
  let state: RuntimeState;
  if (existing) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    state = existing;
    state.running = true;
    state.cancelRequested = false;
    state.activeTurnId = null;
  } else {
    state = {
      session: null,
      threadId: null,
      activeTurnId: null,
      running: true,
      cancelRequested: false,
      envSignature: "",
      idleTimer: null,
      interruptTimer: null,
    };
    runtimes.set(taskId, state);
  }
  void startRun(taskId, state, prompt, followup);
}

function requestInterrupt(taskId: string, state: RuntimeState) {
  const session = state.session;
  const threadId = state.threadId ?? getTask(taskId)?.threadId;
  const turnId = state.activeTurnId;
  if (!session || session.isClosed || !threadId || !turnId) {
    return;
  }
  void session.request("turn/interrupt", { threadId, turnId }, 5_000).catch(() => undefined);
}

export function createTask(input: { project: ProjectInfo; prompt: string; config: GuiConfig }) {
  const timestamp = nowIso();
  const task: TaskRecord = {
    id: randomUUID(),
    title: makeTaskTitle(input.prompt),
    prompt: input.prompt,
    projectPath: input.project.path,
    projectName: input.project.name,
    status: "running",
    phase: "queued",
    progress: 8,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    threadId: null,
    exitCode: null,
    error: null,
    config: { ...input.config },
    events: [
      {
        id: randomUUID(),
        kind: "user",
        title: "你的任务",
        text: input.prompt,
        status: "completed",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    counters: {
      commands: 0,
      completedCommands: 0,
      filesChanged: 0,
      toolCalls: 0,
      reasoningSteps: 0,
    },
    usage: null,
    runCount: 1,
  };

  addTask(task);
  return startNewTask(task.id);
}

export function startNewTask(taskId: string) {
  const task = getTask(taskId);
  if (!task) {
    throw new Error("任务不存在。");
  }
  beginRun(taskId, task.prompt, false);
  return task;
}

export function startFollowup(taskId: string, prompt: string) {
  const task = getTask(taskId);
  if (!task) {
    throw new Error("任务不存在。");
  }
  if (runtimes.get(taskId)?.running) {
    throw new Error("当前任务仍在运行，等待完成后再追加消息。");
  }
  if (!task.threadId || !task.config.persistSession) {
    throw new Error("该任务未保存 Codex 会话，无法继续追加消息；请创建一个新任务。");
  }

  mutateTaskStructured(taskId, (current) => {
    const timestamp = nowIso();
    current.status = "running";
    current.phase = "queued";
    current.progress = 12;
    current.completedAt = null;
    current.exitCode = null;
    current.error = null;
    current.runCount += 1;
    current.events.push({
      id: randomUUID(),
      kind: "user",
      title: "追加消息",
      text: prompt,
      status: "completed",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });

  beginRun(taskId, prompt, true);
  return getTask(taskId);
}

export function cancelTaskRun(taskId: string) {
  const state = runtimes.get(taskId);
  if (!state || !state.running) {
    return false;
  }
  state.cancelRequested = true;
  mutateTaskStructured(taskId, (task) => {
    if (task.status !== "running") {
      return;
    }
    const timestamp = nowIso();
    task.events.push({
      id: randomUUID(),
      kind: "system",
      title: "正在停止",
      text: "正在向 Codex 会话发送中断请求。",
      status: "completed",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });
  requestInterrupt(taskId, state);
  if (state.interruptTimer) {
    clearTimeout(state.interruptTimer);
  }
  state.interruptTimer = setTimeout(() => {
    state.interruptTimer = null;
    if (!state.running) {
      return;
    }
    state.running = false;
    state.activeTurnId = null;
    state.cancelRequested = false;
    mutateTaskStructured(taskId, (task) => finalizeCancelledTask(task));
    closeRuntimeSession(taskId, state);
  }, 3_500);
  state.interruptTimer.unref?.();
  return true;
}

export function isTaskProcessActive(taskId: string) {
  return runtimes.get(taskId)?.running ?? false;
}

export function disposeTaskSession(taskId: string) {
  clearPendingDeltas(taskId);
  const state = runtimes.get(taskId);
  if (!state) {
    return;
  }
  if (state.running) {
    state.cancelRequested = true;
  }
  closeRuntimeSession(taskId, state);
}

export function shutdownRunner() {
  for (const timer of pendingDeltaTimers.values()) {
    clearTimeout(timer);
  }
  pendingDeltaTimers.clear();
  pendingEventDeltas.clear();
  for (const [taskId, state] of [...runtimes.entries()]) {
    state.running = false;
    clearRuntimeTimers(state);
    const session = state.session;
    state.session = null;
    state.threadId = null;
    runtimes.delete(taskId);
    session?.close();
  }
}

process.once("exit", () => {
  for (const state of runtimes.values()) {
    state.session?.close();
  }
});
