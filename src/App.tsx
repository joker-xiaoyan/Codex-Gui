import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  Clock3,
  Command,
  Copy,
  FileDiff,
  FolderOpen,
  GitBranch,
  Globe2,
  ListChecks,
  LoaderCircle,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Square,
  TerminalSquare,
  Timer,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import { api } from "./api";
import { ProjectPicker } from "./components/ProjectPicker";
import { Sidebar, type AppView } from "./components/Sidebar";
import type {
  BootstrapResponse,
  CliConfigPatch,
  CliConfigSummary,
  CodexRuntime,
  GuiConfig,
  ModelOption,
  ProjectInfo,
  ProviderConnectionResult,
  ProviderModelsResult,
  RuntimeKeyStatus,
  TaskDeltaPatch,
  TaskEvent,
  TaskEventKind,
  TaskRecord,
} from "./types";
import {
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  formatTokens,
  phaseLabels,
  projectDisplayPath,
  statusLabels,
  truncatePath,
} from "./utils";

type IconComponent = typeof TerminalSquare;

const emptyRuntime: CodexRuntime = {
  executable: "codex",
  version: "",
  available: false,
  dataDirectory: "",
};

const sandboxOptions: Array<{ value: GuiConfig["sandboxMode"]; label: string; description: string }> = [
  { value: "read-only", label: "只读", description: "Codex 只能读取文件，不能修改工作区。" },
  { value: "workspace-write", label: "工作区可写", description: "允许修改当前项目文件，网络默认关闭。" },
  { value: "danger-full-access", label: "完全访问", description: "不受沙箱限制，请只在可信环境中启用。" },
];

const fallbackReasoningLevels = [
  { effort: "low", description: "更快，适合明确的小任务" },
  { effort: "medium", description: "平衡速度与推理深度" },
  { effort: "high", description: "更深入分析复杂代码" },
  { effort: "xhigh", description: "高复杂度任务" },
  { effort: "max", description: "最大推理深度" },
];

const eventMeta: Record<TaskEventKind, { icon: IconComponent; label: string; className: string }> = {
  user: { icon: MessageSquare, label: "你的消息", className: "user" },
  assistant: { icon: Bot, label: "Codex 回复", className: "assistant" },
  command: { icon: TerminalSquare, label: "命令", className: "command" },
  file: { icon: FileDiff, label: "文件", className: "file" },
  tool: { icon: Zap, label: "工具", className: "tool" },
  search: { icon: Globe2, label: "检索", className: "search" },
  plan: { icon: ListChecks, label: "计划", className: "plan" },
  system: { icon: Activity, label: "系统", className: "system" },
  error: { icon: CircleAlert, label: "错误", className: "error" },
};

function upsertTask(tasks: TaskRecord[], next: TaskRecord): TaskRecord[] {
  const index = tasks.findIndex((task) => task.id === next.id);
  if (index < 0) {
    return [next, ...tasks];
  }
  const existing = tasks[index];
  if (next.updatedAt < existing.updatedAt) {
    return tasks;
  }
  if (
    next.updatedAt === existing.updatedAt &&
    next.title === existing.title &&
    next.status === existing.status &&
    next.phase === existing.phase &&
    next.progress === existing.progress &&
    next.runCount === existing.runCount &&
    next.completedAt === existing.completedAt &&
    next.error === existing.error &&
    next.events.length === existing.events.length
  ) {
    return tasks;
  }
  const updated = [...tasks];
  updated[index] = next;
  return updated;
}

function mergeTasks(current: TaskRecord[], incoming: TaskRecord[]): TaskRecord[] {
  return incoming.reduce(upsertTask, current);
}

function applyTaskDelta(task: TaskRecord, patch: TaskDeltaPatch): TaskRecord {
  if (patch.taskId !== task.id || patch.events.length === 0) {
    return task;
  }
  const eventPatches = new Map(patch.events.map((entry) => [entry.eventId, entry]));
  let changed = false;
  const events = task.events.map((event) => {
    const eventPatch = eventPatches.get(event.id);
    if (!eventPatch) {
      return event;
    }
    changed = true;
    return {
      ...event,
      text: eventPatch.textAppend ? `${event.text}${eventPatch.textAppend}` : event.text,
      title: eventPatch.title ?? event.title,
      status: eventPatch.status ?? event.status,
      metadata: eventPatch.metadata ? { ...(event.metadata ?? {}), ...eventPatch.metadata } : event.metadata,
      updatedAt: patch.updatedAt,
    };
  });
  if (!changed) {
    return task;
  }
  return {
    ...task,
    events,
    updatedAt: patch.updatedAt > task.updatedAt ? patch.updatedAt : task.updatedAt,
  };
}

function cliEditable(config: CliConfigSummary) {
  return {
    provider: {
      id: config.provider.id,
      name: config.provider.name,
      baseUrl: config.provider.baseUrl,
      envKey: config.provider.envKey,
    },
    approvalPolicy: config.permissions.approvalPolicy,
    sandboxMode: config.permissions.sandboxMode,
    trustedProjects: config.permissions.trustedProjects,
  };
}

function applyCliPatch(current: CliConfigSummary, patch: CliConfigPatch): CliConfigSummary {
  return {
    ...current,
    provider: patch.provider ? { ...current.provider, ...patch.provider } : current.provider,
    permissions: {
      ...current.permissions,
      approvalPolicy: patch.approvalPolicy !== undefined ? patch.approvalPolicy : current.permissions.approvalPolicy,
      sandboxMode: patch.sandboxMode !== undefined ? patch.sandboxMode : current.permissions.sandboxMode,
      trustedProjects: patch.trustedProjects ?? current.permissions.trustedProjects,
    },
  };
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

const ThreadEvent = memo(function ThreadEvent({ event, compact = false }: { event: TaskEvent; compact?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const meta = eventMeta[event.kind];
  const Icon = meta.icon;
  const timestamp = formatRelativeTime(event.createdAt);
  const text = event.text || "暂无输出内容。";
  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(event.text || "");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  if (event.kind === "user") {
    return (
      <div className="thread-row user">
        <div className="user-bubble">
          <div className="markdown-copy"><ReactMarkdown>{event.text}</ReactMarkdown></div>
          <small>{timestamp}</small>
        </div>
      </div>
    );
  }

  if (event.kind === "assistant") {
    const streaming = event.status === "running";
    if (!event.text && streaming) {
      return null;
    }
    return (
      <div className={`thread-row assistant ${streaming ? "streaming" : ""}`}>
        <span className="assistant-avatar"><Bot size={15} /></span>
        <div className="assistant-copy">
          <div className="message-label">
            <strong>Codex</strong>
            <small>{timestamp}</small>
            <button type="button" className="message-copy" onClick={() => void copyMessage()} title="复制回复" aria-label="复制回复">
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? "已复制" : "复制"}
            </button>
          </div>
          <div className="markdown-copy">
            <ReactMarkdown>{event.text}</ReactMarkdown>
            {streaming ? <span className="stream-cursor" aria-hidden="true" /> : null}
          </div>
        </div>
      </div>
    );
  }

  if (event.kind === "system" && !compact) {
    const live = event.metadata?.live === true;
    return (
      <div className={`thread-status ${live ? "live" : ""}`}>
        <span className={event.status === "running" ? "mini-spinner" : undefined}><Icon size={13} /></span>
        <span>{event.title}</span>
        {event.text ? <span className="thread-status-text">{event.text}</span> : null}
      </div>
    );
  }

  if (event.kind === "error") {
    if (event.metadata?.transient === true) {
      const recovered = event.status === "completed";
      return (
        <div className={`thread-retry ${recovered ? "recovered" : "running"}`}>
          <span className={recovered ? undefined : "mini-spinner"}>
            {recovered ? <Check size={13} /> : <RefreshCw size={13} />}
          </span>
          <div>
            <strong>{event.title}</strong>
            {event.text ? <p>{event.text}</p> : null}
          </div>
          <small>{timestamp}</small>
        </div>
      );
    }
    return (
      <div className="thread-error">
        <CircleAlert size={16} />
        <div>
          <strong>{event.title}</strong>
          <p>{event.text}</p>
        </div>
        <small>{timestamp}</small>
      </div>
    );
  }

  const isLong = text.length > 400 || text.split("\n").length > 12;
  const visibleText = expanded || !isLong ? text : `${text.slice(0, 400)}…`;

  return (
    <div className={`thread-event kind-${meta.className} status-${event.status}`}>
      <button type="button" className="thread-event-head" onClick={() => setExpanded((value) => !value)}>
        <span className="thread-event-icon"><Icon size={14} /></span>
        <span className="thread-event-title">{event.title}</span>
        <span className={`thread-event-status status-${event.status}`}>
          {event.status === "running" ? "运行中" : event.status === "failed" ? "失败" : "完成"}
        </span>
        <ChevronRight size={14} className={`thread-event-chevron ${expanded ? "expanded" : ""}`} />
      </button>
      {expanded ? (
        <div className="thread-event-body">
          {event.kind === "plan" ? (
            <ul className="plan-items">
              {visibleText.split("\n").filter(Boolean).map((line, index) => (
                <li key={`${event.id}-${index}`}><Check size={13} /><span>{line.replace(/^\s*[-*]\s*/, "")}</span></li>
              ))}
            </ul>
          ) : (
            <pre>{visibleText}</pre>
          )}
          {isLong ? (
            <button type="button" className="text-button" onClick={() => setExpanded((value) => !value)}>
              {expanded ? "收起" : "展开完整内容"}
            </button>
          ) : null}
        </div>
      ) : null}
      {compact ? null : <div className="thread-event-meta">{meta.label} · {timestamp}</div>}
    </div>
  );
});

type ThreadSegment =
  | { type: "event"; event: TaskEvent }
  | { type: "activity"; events: TaskEvent[] };

const activityKinds = new Set<TaskEventKind>(["command", "file", "tool", "search", "system"]);

function isActivityEvent(event: TaskEvent) {
  if (event.kind === "system" && event.metadata?.live === true) {
    return false;
  }
  return activityKinds.has(event.kind);
}

function buildThreadSegments(events: TaskEvent[]): ThreadSegment[] {
  const segments: ThreadSegment[] = [];
  let buffer: TaskEvent[] = [];
  const flush = () => {
    if (buffer.length > 0) {
      segments.push({ type: "activity", events: buffer });
      buffer = [];
    }
  };

  for (const event of events) {
    if (isActivityEvent(event)) {
      buffer.push(event);
      continue;
    }
    flush();
    segments.push({ type: "event", event });
  }
  flush();
  return segments;
}

function ActivityGroup({ events }: { events: TaskEvent[] }) {
  const [expanded, setExpanded] = useState(false);
  const running = events.some((event) => event.status === "running");
  const commandCount = events.filter((event) => event.kind === "command").length;
  const fileCount = events.filter((event) => event.kind === "file").length;
  const latest = [...events].reverse().find((event) => event.kind !== "system") ?? events[events.length - 1];

  return (
    <div className={`activity-group ${running ? "running" : ""}`}>
      <button type="button" className="activity-group-head" onClick={() => setExpanded((value) => !value)}>
        <span className="activity-icon"><TerminalSquare size={14} /></span>
        <span className="activity-copy">
          <strong>{running ? "正在执行…" : "执行过程"}</strong>
          <small>
            {events.length} 步 · {commandCount} 条命令 · {fileCount} 个文件变更 · 最近：{truncatePath(latest.title, 46)}
          </small>
        </span>
        <span className={`activity-status ${running ? "running" : ""}`}>
          {running ? "进行中" : `${events.length} 步`}
        </span>
        <ChevronRight size={14} className={`activity-chevron ${expanded ? "expanded" : ""}`} />
      </button>
      {expanded ? (
        <div className="activity-items">
          {events.map((event) => <ThreadEvent key={event.id} event={event} compact />)}
        </div>
      ) : null}
    </div>
  );
}

function PendingMessage({ text, label = "发送中…" }: { text: string; label?: string }) {
  return (
    <div className="thread-row user pending-message">
      <div className="user-bubble">
        {text}
        <small>{label}</small>
      </div>
    </div>
  );
}

function PendingAnswer({
  phase,
  waitedSeconds,
  retryTitle,
}: {
  phase?: string;
  waitedSeconds: number;
  retryTitle?: string;
}) {
  const label = retryTitle ?? phase;
  return (
    <div className="thread-row assistant pending-answer">
      <span className="assistant-avatar"><Bot size={15} /></span>
      <div className="assistant-copy">
        <div className="message-label">
          <strong>Codex</strong>
          <small>{label ? `${label} · ` : ""}已等待 {waitedSeconds} 秒</small>
        </div>
        <div className="typing-dots"><i /><i /><i /></div>
        <span className="pending-hint">
          {retryTitle ? "连接恢复后会自动继续当前回复，无需操作。" : "正在处理你的请求，完成后会显示完整回复。"}
        </span>
      </div>
    </div>
  );
}

function ThreadStream({
  events,
  autoScroll = true,
  running = false,
  phase,
  pendingPrompt = null,
  queuedPrompts = [],
}: {
  events: TaskEvent[];
  autoScroll?: boolean;
  running?: boolean;
  phase?: string;
  pendingPrompt?: string | null;
  queuedPrompts?: string[];
}) {
  const streamRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const lastQueuedCountRef = useRef(queuedPrompts.length);
  const [waitedSeconds, setWaitedSeconds] = useState(0);
  const lastEvent = events[events.length - 1];
  const segments = useMemo(() => buildThreadSegments(events), [events]);
  const awaiting = running || Boolean(pendingPrompt);
  const streamingAnswer = events.some(
    (event) => event.kind === "assistant" && event.status === "running" && event.text.trim(),
  );
  const activeRetry = [...events]
    .reverse()
    .find((event) => event.kind === "error" && event.status === "running" && event.metadata?.transient === true);

  useLayoutEffect(() => {
    const scroller = streamRef.current?.closest(".thread-scroll") as HTMLElement | null;
    if (!scroller) {
      return;
    }
    const onScroll = () => {
      const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      pinnedToBottomRef.current = distance <= 64;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    if (autoScroll) {
      pinnedToBottomRef.current = true;
      scroller.scrollTop = scroller.scrollHeight;
    } else {
      onScroll();
    }
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [autoScroll]);

  useLayoutEffect(() => {
    if (!autoScroll) {
      return;
    }
    const scroller = streamRef.current?.closest(".thread-scroll") as HTMLElement | null;
    if (!scroller) {
      return;
    }
    const queuedAdded = queuedPrompts.length > lastQueuedCountRef.current;
    lastQueuedCountRef.current = queuedPrompts.length;
    if (lastEvent?.kind === "user" || pendingPrompt || queuedAdded) {
      pinnedToBottomRef.current = true;
    }
    if (pinnedToBottomRef.current) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [autoScroll, events, running, awaiting, lastEvent?.id, lastEvent?.kind, pendingPrompt, queuedPrompts.length]);

  useEffect(() => {
    if (!awaiting) {
      setWaitedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => setWaitedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1_000);
    return () => window.clearInterval(timer);
  }, [awaiting]);

  return (
    <div className="thread-stream" ref={streamRef}>
      {segments.map((segment) =>
        segment.type === "activity"
          ? <ActivityGroup key={`activity-${segment.events[0].id}`} events={segment.events} />
          : <ThreadEvent key={segment.event.id} event={segment.event} />,
      )}
      {queuedPrompts.map((text, index) => (
        <PendingMessage
          key={`queued-${index}-${text}`}
          text={text}
          label={index === 0 ? "排队中，当前回复完成后自动发送…" : `排队第 ${index + 1} 条`}
        />
      ))}
      {pendingPrompt ? <PendingMessage text={pendingPrompt} /> : null}
      {awaiting && !streamingAnswer ? (
        <PendingAnswer
          phase={running ? phase : undefined}
          waitedSeconds={waitedSeconds}
          retryTitle={activeRetry?.title}
        />
      ) : null}
    </div>
  );
}

function StatCard({ icon: Icon, label, value }: { icon: IconComponent; label: string; value: string }) {
  return (
    <div className="stat-card">
      <span className="stat-icon">
        <Icon size={16} />
      </span>
      <strong>{value}</strong>
      <small>{label}</small>
    </div>
  );
}

function TaskInspector({ task }: { task: TaskRecord }) {
  const counters = task.counters;
  return (
    <aside className="inspector">
      <div className="inspector-header">
        <span className="section-kicker">任务概览</span>
        <span className={`status-badge status-${task.status}`}>{statusLabels[task.status]}</span>
      </div>
      <div className="inspector-phase">
        <strong>{phaseLabels[task.phase]}</strong>
        <span>{task.progress}%</span>
      </div>
      <div className="progress-track" aria-label={`任务进度 ${task.progress}%`}>
        <div className={`progress-fill status-${task.status}`} style={{ width: `${task.progress}%` }} />
      </div>
      <div className="stat-grid">
        <StatCard icon={TerminalSquare} label="命令" value={`${counters.completedCommands}/${counters.commands}`} />
        <StatCard icon={FileDiff} label="文件变更" value={String(counters.filesChanged)} />
        <StatCard icon={Zap} label="工具调用" value={String(counters.toolCalls)} />
        <StatCard icon={Activity} label="分析步骤" value={String(counters.reasoningSteps)} />
      </div>
      <div className="inspector-section">
        <span className="section-kicker">本次运行配置</span>
        <dl className="detail-list">
          <div>
            <dt>模型</dt>
            <dd>{task.config.model || "CLI 默认"}</dd>
          </div>
          <div>
            <dt>推理强度</dt>
            <dd>{task.config.reasoningEffort || "CLI 默认"}</dd>
          </div>
          <div>
            <dt>沙箱</dt>
            <dd>{sandboxOptions.find((item) => item.value === task.config.sandboxMode)?.label ?? task.config.sandboxMode}</dd>
          </div>
          <div>
            <dt>网络访问</dt>
            <dd>{task.config.networkAccess ? "已开启" : "关闭"}</dd>
          </div>
          <div>
            <dt>会话保留</dt>
            <dd>{task.config.persistSession ? `已保留 · ${task.runCount} 轮` : "关闭"}</dd>
          </div>
        </dl>
      </div>
      {task.usage ? (
        <div className="inspector-section">
          <span className="section-kicker">Token 用量</span>
          <div className="usage-list">
            <div><span>输入</span><strong>{formatTokens(task.usage.inputTokens)}</strong></div>
            <div><span>缓存输入</span><strong>{formatTokens(task.usage.cachedInputTokens)}</strong></div>
            <div><span>输出</span><strong>{formatTokens(task.usage.outputTokens)}</strong></div>
            <div><span>推理输出</span><strong>{formatTokens(task.usage.reasoningOutputTokens)}</strong></div>
          </div>
        </div>
      ) : null}
      <div className="inspector-footnote">
        <Timer size={14} />
        运行 {formatDuration(task.createdAt, task.completedAt)}
      </div>
    </aside>
  );
}

interface WorkbenchProps {
  project: ProjectInfo | null;
  tasks: TaskRecord[];
  selectedTask: TaskRecord | null;
  defaultConfig: GuiConfig;
  prompt: string;
  followup: string;
  busy: boolean;
  keyReady: boolean;
  providerEnvKey: string | null;
  pendingPrompt: string | null;
  queuedPrompts: string[];
  onPromptChange: (value: string) => void;
  onFollowupChange: (value: string) => void;
  onCreate: () => void;
  onFollowup: () => void;
  onCancel: () => void;
  onDeleteTask: (task: TaskRecord) => void;
  deletingTaskId: string | null;
  onOpenProjects: () => void;
  onOpenConfig: () => void;
  promptRef: React.RefObject<HTMLTextAreaElement | null>;
}

function Workbench({
  project,
  tasks,
  selectedTask,
  defaultConfig,
  prompt,
  followup,
  busy,
  pendingPrompt,
  queuedPrompts,
  keyReady,
  providerEnvKey,
  onPromptChange,
  onFollowupChange,
  onCreate,
  onFollowup,
  onCancel,
  onDeleteTask,
  deletingTaskId,
  onOpenProjects,
  onOpenConfig,
  promptRef,
}: WorkbenchProps) {
  const running = selectedTask?.status === "running";
  const canQueueFollowup = Boolean(selectedTask && selectedTask.config.persistSession);
  const canFollowup = Boolean(
    selectedTask && selectedTask.config.persistSession && selectedTask.threadId && !running,
  );
  const composerValue = selectedTask ? followup : prompt;
  const composerDisabled = selectedTask
    ? canQueueFollowup
      ? false
      : running || !canFollowup
    : !project;
  const queueing = Boolean(selectedTask && running && canQueueFollowup);
  const activeConfig = selectedTask?.config ?? defaultConfig;
  const sandboxLabel = sandboxOptions.find((item) => item.value === activeConfig.sandboxMode)?.label ?? activeConfig.sandboxMode;
  const starterPrompts = [
    "解释当前项目结构",
    "列出最近的改动和可能风险",
    "帮我写一个最小复现测试",
    "整理一份交接说明",
  ];
  const useStarter = (text: string) => {
    if (!project && !selectedTask) {
      onOpenProjects();
      return;
    }
    if (selectedTask) onFollowupChange(text);
    else onPromptChange(text);
    window.setTimeout(() => promptRef.current?.focus(), 0);
  };
  const placeholder = running && canQueueFollowup
    ? "继续输入，发送后会排在这轮回复之后自动送出…"
    : running
      ? "任务执行中，完成后可以继续追加消息"
      : selectedTask && !canFollowup
        ? "该会话未开启续接，请新建任务"
        : selectedTask
          ? "继续这条会话，或追加新的要求…"
          : "Ask Codex anything…";

  const submit = () => {
    if (selectedTask) onFollowup();
    else onCreate();
  };

  const composer = (
    <div className="composer-dock">
      <div className="composer-box">
        {project || selectedTask ? (
          <textarea
            ref={promptRef}
            value={composerValue}
            disabled={composerDisabled}
            rows={2}
            spellCheck={false}
            placeholder={placeholder}
            onChange={(event) => (selectedTask ? onFollowupChange(event.target.value) : onPromptChange(event.target.value))}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (!busy && !composerDisabled && composerValue.trim()) submit();
              }
            }}
          />
        ) : (
          <button type="button" className="empty-project" onClick={onOpenProjects}>
            <FolderOpen size={19} />
            <span>先选择一个项目目录</span>
            <ArrowRight size={16} />
          </button>
        )}
        <div className="composer-footer">
          <div className="composer-controls">
            <button type="button" className="composer-chip" onClick={onOpenConfig} title="修改模型与权限">
              <Settings2 size={13} />
              {activeConfig.model || "CLI 默认模型"}
            </button>
            <button type="button" className="composer-chip" onClick={onOpenConfig} title="修改沙箱与权限">
              <Square size={12} />
              {sandboxLabel}
            </button>
            <span className="composer-hint">
              {queueing ? "Enter 排队 · Shift + Enter 换行" : "Enter 发送 · Shift + Enter 换行"}
            </span>
          </div>
          <button
            type="button"
            className="send-button"
            onClick={submit}
            disabled={busy || composerDisabled || !composerValue.trim()}
            title={queueing ? "排队发送" : selectedTask ? "发送后续消息" : "启动新任务"}
            aria-label={queueing ? "排队发送" : selectedTask ? "发送后续消息" : "启动新任务"}
          >
            {busy ? (
              <LoaderCircle size={17} className="spin" />
            ) : queueing ? (
              <Clock3 size={17} />
            ) : (
              <Send size={17} />
            )}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="workbench">
      <div className="workbench-main">
        {!keyReady ? (
          <div className="inline-error workbench-key-warning">
            <CircleAlert size={16} />
            <span>执行任务需要 {providerEnvKey || "provider 的密钥环境变量"}。请在运行配置里保存“运行时 API Key”。</span>
            <button type="button" className="button danger-subtle" onClick={onOpenConfig}>
              去配置
            </button>
          </div>
        ) : null}
        <section className="thread-card">
          {selectedTask ? (
            <>
              <header className="thread-header">
                <div className="thread-header-copy">
                  <span className="thread-breadcrumb">
                    <FolderOpen size={13} />
                    {selectedTask.projectName}
                    <ChevronRight size={12} />
                    {tasks.filter((task) => task.projectPath === selectedTask.projectPath).length} 个线程
                  </span>
                  <h2>{selectedTask.title}</h2>
                  <div className="thread-header-meta">
                    <span className={`status-badge status-${selectedTask.status}`}>{statusLabels[selectedTask.status]}</span>
                    <span><Timer size={13} />{formatDuration(selectedTask.createdAt, selectedTask.completedAt)}</span>
                    <span><GitBranch size={13} />{selectedTask.config.sandboxMode}</span>
                  </div>
                </div>
                <div className="thread-header-actions">
                  {running ? (
                    <button type="button" className="button danger-subtle" onClick={onCancel}>
                      <Square size={14} />
                      停止
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button danger-subtle"
                    onClick={() => onDeleteTask(selectedTask)}
                    disabled={running || deletingTaskId === selectedTask.id}
                    title={running ? "运行中无法删除" : "删除这条线程"}
                  >
                    {deletingTaskId === selectedTask.id ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}
                    删除
                  </button>
                </div>
              </header>
              {selectedTask.error ? (
                <div className="inline-error thread-inline-error">
                  <CircleAlert size={16} />
                  <span>{selectedTask.error}</span>
                </div>
              ) : null}
              <div className="thread-scroll">
                <ThreadStream
                  key={selectedTask.id}
                  events={selectedTask.events}
                  running={running}
                  phase={phaseLabels[selectedTask.phase]}
                  pendingPrompt={pendingPrompt}
                  queuedPrompts={queuedPrompts}
                />
              </div>
              {composer}
            </>
          ) : pendingPrompt ? (
            <>
              <div className="thread-scroll pending-thread">
                <PendingMessage text={pendingPrompt} />
                <div className="thread-status">
                  <LoaderCircle size={14} className="spin" />
                  <span className="thread-status-text">正在启动任务，马上显示执行过程…</span>
                </div>
              </div>
              {composer}
            </>
          ) : (
            <>
              <div className="thread-welcome">
                <span className="welcome-icon"><Command size={22} /></span>
                <h2>Ask Codex anything</h2>
                <p>Codex 会在所选项目中读取文件、运行命令并给出结果。对话内容会实时出现在这里。</p>
                <div className="starter-prompts">
                  <span className="starter-caption">试试这些问题（点击填入输入框）</span>
                  <div className="starter-grid">
                    {starterPrompts.map((text) => (
                      <button type="button" className="starter-prompt" key={text} onClick={() => useStarter(text)}>
                        <ArrowRight size={13} />
                        {text}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="welcome-steps">
                  <span><Check size={14} /> 已连接 Codex CLI</span>
                  <span><Check size={14} /> 自动记录线程</span>
                  <span><Check size={14} /> 可继续已有会话</span>
                </div>
              </div>
              {composer}
            </>
          )}
        </section>
      </div>

      {selectedTask ? <TaskInspector task={selectedTask} /> : null}
    </div>
  );
}

function Toggle({
  checked,
  disabled,
  label,
  description,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  description: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className="toggle-row"
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-copy">
        <strong>{label}</strong>
        <small>{description}</small>
      </span>
      <span className={`toggle-switch ${checked ? "on" : ""}`}>
        <span />
      </span>
    </button>
  );
}

interface ConfigViewProps {
  config: GuiConfig;
  models: ModelOption[];
  cliConfig: CliConfigSummary | null;
  dirty: boolean;
  saving: boolean;
  notice: string | null;
  cliDirty: boolean;
  cliSaving: boolean;
  cliNotice: string | null;
  runtimeKey: RuntimeKeyStatus;
  runtimeKeySaving: boolean;
  runtimeKeyNotice: string | null;
  onSaveRuntimeKey: (apiKey: string | null) => void;
  onChange: (patch: Partial<GuiConfig>) => void;
  onSave: () => void;
  onCliChange: (patch: CliConfigPatch) => void;
  onCliSave: () => void;
  onRefresh: () => void;
}

function ConfigView({
  config,
  models,
  cliConfig,
  dirty,
  saving,
  notice,
  cliDirty,
  cliSaving,
  cliNotice,
  runtimeKey,
  runtimeKeySaving,
  runtimeKeyNotice,
  onSaveRuntimeKey,
  onChange,
  onSave,
  onCliChange,
  onCliSave,
  onRefresh,
}: ConfigViewProps) {
  const [newProjectPath, setNewProjectPath] = useState("");
  const [newTrustLevel, setNewTrustLevel] = useState("trusted");
  const model = models.find((item) => item.slug === config.model) ?? null;
  const reasoningLevels = model?.reasoningLevels.length ? model.reasoningLevels : fallbackReasoningLevels;
  const showCurrentEffort = config.reasoningEffort && !reasoningLevels.some((level) => level.effort === config.reasoningEffort);
  const trustedProjects = cliConfig?.permissions.trustedProjects ?? [];

  const addTrustedProject = () => {
    const projectPath = newProjectPath.trim();
    if (!projectPath || !cliConfig) return;
    onCliChange({
      trustedProjects: [
        ...cliConfig.permissions.trustedProjects,
        { path: projectPath, trustLevel: newTrustLevel.trim() || null },
      ],
    });
    setNewProjectPath("");
    setNewTrustLevel("trusted");
  };

  const updateTrustedProject = (index: number, trustLevel: string) => {
    if (!cliConfig) return;
    onCliChange({
      trustedProjects: cliConfig.permissions.trustedProjects.map((item, position) =>
        position === index ? { ...item, trustLevel: trustLevel.trim() || null } : item,
      ),
    });
  };

  const removeTrustedProject = (index: number) => {
    if (!cliConfig) return;
    onCliChange({
      trustedProjects: cliConfig.permissions.trustedProjects.filter((_item, position) => position !== index),
    });
  };

  const [testKey, setTestKey] = useState("");
  const [runtimeKeyInput, setRuntimeKeyInput] = useState("");
  const [modelDiscovery, setModelDiscovery] = useState<ProviderModelsResult | null>(null);
  const [selectedTestModel, setSelectedTestModel] = useState("");
  const [testingModels, setTestingModels] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [connectionResult, setConnectionResult] = useState<ProviderConnectionResult | null>(null);

  const invalidateTests = () => {
    setModelDiscovery(null);
    setSelectedTestModel("");
    setConnectionResult(null);
    setTestError(null);
  };

  const testPayload = () => ({
    baseUrl: cliConfig?.provider.baseUrl ?? "",
    apiKey: testKey,
    envKey: cliConfig?.provider.envKey ?? null,
  });

  const handleTestModels = async () => {
    setTestingModels(true);
    setTestError(null);
    setModelDiscovery(null);
    setSelectedTestModel("");
    setConnectionResult(null);
    try {
      const { result } = await api.testProviderModels(testPayload());
      setModelDiscovery(result);
      setSelectedTestModel(result.models[0]?.id ?? "");
    } catch (error) {
      setTestError(errorMessage(error, "测试模型列表失败。"));
    } finally {
      setTestingModels(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingConnection(true);
    setTestError(null);
    setConnectionResult(null);
    try {
      const { result } = await api.testProviderConnection({ ...testPayload(), model: selectedTestModel });
      setConnectionResult(result);
    } catch (error) {
      setTestError(errorMessage(error, "联通性测试失败。"));
    } finally {
      setTestingConnection(false);
    }
  };

  return (
    <div className="config-view">
      <div className="page-intro">
        <span className="eyebrow">运行配置</span>
        <h2>控制 Codex 的执行方式</h2>
        <p>这里的设置会成为新任务的默认值；已经创建的任务保留创建时的配置。</p>
      </div>

      <div className="config-grid">
        <section className="settings-card">
          <div className="settings-card-head">
            <span className="settings-icon"><Settings2 size={17} /></span>
            <div>
              <h3>模型与推理</h3>
              <p>选择任务使用的模型和思考深度。</p>
            </div>
          </div>
          <div className="field-grid">
            <label className="field">
              <span>模型（可从列表选，也可直接填写）</span>
              <input
                list="codex-gui-model-options"
                value={config.model}
                placeholder="例如 gpt-6.1-sol 或自定义模型 ID"
                spellCheck={false}
                onChange={(event) => {
                  const nextModel = event.target.value;
                  const matched = models.find((item) => item.slug === nextModel);
                  const patch: Partial<GuiConfig> = { model: nextModel };
                  if (matched?.defaultReasoningLevel && !matched.reasoningLevels.some((level) => level.effort === config.reasoningEffort)) {
                    patch.reasoningEffort = matched.defaultReasoningLevel;
                  }
                  onChange(patch);
                }}
              />
              <datalist id="codex-gui-model-options">
                {models.map((item) => (
                  <option key={item.slug} value={item.slug}>
                    {item.displayName}
                  </option>
                ))}
              </datalist>
              <small>{model?.description || "填写任意模型 ID；自定义模型会使用通用推理强度选项。"}</small>
            </label>
            <label className="field">
              <span>推理强度</span>
              <select value={config.reasoningEffort} onChange={(event) => onChange({ reasoningEffort: event.target.value })}>
                {showCurrentEffort ? <option value={config.reasoningEffort}>{config.reasoningEffort}</option> : null}
                {reasoningLevels.map((level) => (
                  <option key={level.effort} value={level.effort}>
                    {level.effort} · {level.description}
                  </option>
                ))}
                {reasoningLevels.length === 0 && !showCurrentEffort ? <option value="">由 CLI 决定</option> : null}
              </select>
              <small>复杂任务可以选择更高强度，简单修改用中等强度即可。</small>
            </label>
          </div>
        </section>

        <section className="settings-card">
          <div className="settings-card-head">
            <span className="settings-icon"><Square size={17} /></span>
            <div>
              <h3>沙箱与权限</h3>
              <p>决定 Codex 能访问哪些资源。</p>
            </div>
          </div>
          <label className="field">
            <span>沙箱模式</span>
            <select value={config.sandboxMode} onChange={(event) => onChange({ sandboxMode: event.target.value as GuiConfig["sandboxMode"] })}>
              {sandboxOptions.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
            <small>{sandboxOptions.find((option) => option.value === config.sandboxMode)?.description}</small>
          </label>
          <div className="toggle-list">
            <Toggle
              checked={config.networkAccess}
              label="允许网络访问"
              description="允许工作区内的命令访问网络。"
              onChange={(value) => onChange({ networkAccess: value })}
            />
            <Toggle
              checked={config.webSearch}
              label="允许 Web 检索"
              description="允许 Codex 在需要时查询网页资料。"
              onChange={(value) => onChange({ webSearch: value })}
            />
            <Toggle
              checked={config.persistSession}
              label="保留会话"
              description="任务完成后可以继续追加消息，复用同一条会话。"
              onChange={(value) => onChange({ persistSession: value })}
            />
          </div>
        </section>

        <section className="settings-card cli-card">
          <div className="settings-card-head">
            <span className="settings-icon"><TerminalSquare size={17} /></span>
            <div>
              <h3>Codex CLI 配置</h3>
              <p>从本机 <code>{cliConfig?.path ?? "~/.codex/config.toml"}</code> 读取，可编辑；保存时会备份原文件。</p>
            </div>
            <button type="button" className="icon-button" onClick={onRefresh} title="放弃修改并重新读取" aria-label="重新读取">
              <RefreshCw size={16} />
            </button>
          </div>
          {cliConfig ? (
            <>
              <div className="cli-status">
                <span className={`runtime-dot ${cliConfig.readable ? "online" : "offline"}`} />
                <strong>{cliConfig.readable ? "配置可读取" : "配置读取失败"}</strong>
                <span>{cliConfig.updatedAt ? `更新于 ${formatDateTime(cliConfig.updatedAt)}` : "尚未找到文件"}</span>
              </div>
              {cliConfig.error ? <div className="inline-error"><CircleAlert size={15} /><span>{cliConfig.error}</span></div> : null}
              <div className="cli-section runtime-key-section">
                <span className="section-kicker">运行时 API Key</span>
                <p>
                  执行任务时自动注入为 <code>{runtimeKey.envKey ?? "provider 的 env_key"}</code>；只保存在应用数据目录，不写入 <code>config.toml</code>。
                </p>
                <div className="provider-test-row">
                  <label className="field provider-key-field">
                    <span>{runtimeKey.configured ? "替换已保存的运行时 Key（执行任务用）" : "运行时 API Key（执行任务用）"}</span>
                    <input
                      type="password"
                      value={runtimeKeyInput}
                      placeholder={runtimeKey.configured ? "已保存，留空则保持不变" : "粘贴 API Key，供任务执行使用"}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setRuntimeKeyInput(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => {
                      const value = runtimeKeyInput.trim();
                      if (!value) return;
                      onSaveRuntimeKey(value);
                      setRuntimeKeyInput("");
                    }}
                    disabled={!runtimeKeyInput.trim() || runtimeKeySaving}
                  >
                    {runtimeKeySaving ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}
                    保存运行时 Key
                  </button>
                  {runtimeKey.configured ? (
                    <button
                      type="button"
                      className="button danger-subtle"
                      onClick={() => {
                        onSaveRuntimeKey(null);
                        setRuntimeKeyInput("");
                      }}
                      disabled={runtimeKeySaving}
                    >
                      清除
                    </button>
                  ) : null}
                </div>
                <small>
                  {runtimeKey.configured
                    ? `已保存；执行任务会注入 ${runtimeKey.envKey || "指定的环境变量"}。`
                    : "未保存；也可以依赖系统环境变量。"}
                  下面“测试 API Key”只用于点测试，不会保存。
                </small>
                {runtimeKeyNotice ? <small className="save-hint">{runtimeKeyNotice}</small> : null}
              </div>
              <div className="cli-section">
                <span className="section-kicker">基础配置</span>
                <div className="cli-fields">
                  {cliConfig.fields.map((field) => (
                    <div key={field.label}>
                      <span>{field.label}</span>
                      <strong>{field.value}</strong>
                    </div>
                  ))}
                </div>
              </div>

              <div className="cli-section">
                <span className="section-kicker">接口地址</span>
                <div className="cli-fields">
                  <label className="field">
                    <span>供应商 ID</span>
                    <input
                      value={cliConfig.provider.id ?? ""}
                      placeholder="例如 custom"
                      onChange={(event) => onCliChange({ provider: { id: event.target.value } })}
                    />
                  </label>
                  <label className="field">
                    <span>供应商名称</span>
                    <input
                      value={cliConfig.provider.name ?? ""}
                      placeholder="可选"
                      onChange={(event) => onCliChange({ provider: { name: event.target.value } })}
                    />
                  </label>
                  <label className="field">
                    <span>base_url</span>
                    <input
                      value={cliConfig.provider.baseUrl ?? ""}
                      placeholder="https://example.com/v1"
                      spellCheck={false}
                      onChange={(event) => {
                        onCliChange({ provider: { baseUrl: event.target.value } });
                        invalidateTests();
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>密钥环境变量</span>
                    <input
                      value={cliConfig.provider.envKey ?? ""}
                      placeholder="例如 CUSTOM_API_KEY"
                      spellCheck={false}
                      onChange={(event) => {
                        onCliChange({ provider: { envKey: event.target.value } });
                        invalidateTests();
                      }}
                    />
                  </label>
                  <div>
                    <span>密钥状态</span>
                    <strong>
                      {cliConfig.provider.envConfigured === null
                        ? "未配置环境变量"
                        : cliConfig.provider.envConfigured
                          ? "已配置"
                          : "缺少环境变量"}
                    </strong>
                  </div>
                </div>
                {cliConfig.provider.baseUrl && /^https?:\/\//i.test(cliConfig.provider.baseUrl) ? (
                  <a className="cli-preview" href={cliConfig.provider.baseUrl} target="_blank" rel="noreferrer">
                    打开接口地址：{cliConfig.provider.baseUrl}
                  </a>
                ) : null}
                <div className="provider-test">
                  <div className="provider-test-row">
                    <label className="field provider-key-field">
                      <span>测试 API Key（只用于点测试，不保存）</span>
                      <input
                        type="password"
                        value={testKey}
                        placeholder={cliConfig.provider.envKey ? `留空则使用环境变量 ${cliConfig.provider.envKey} 或已保存的运行时 Key` : "粘贴 API Key 或使用已保存的运行时 Key"}
                        autoComplete="off"
                        onChange={(event) => {
                          setTestKey(event.target.value);
                          invalidateTests();
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="button"
                      onClick={() => void handleTestModels()}
                      disabled={!cliConfig.provider.baseUrl || testingModels}
                    >
                      {testingModels ? <LoaderCircle size={14} className="spin" /> : <Search size={14} />}
                      测试模型列表
                    </button>
                  </div>

                  {testError ? (
                    <div className="inline-error provider-test-error">
                      <CircleAlert size={15} />
                      <span>{testError}</span>
                    </div>
                  ) : null}

                  {modelDiscovery ? (
                    <div className="provider-test-result">
                      <div className="provider-discovery-meta">
                        <Check size={14} />
                        在 {modelDiscovery.endpoint} 发现 {modelDiscovery.count} 个模型
                      </div>
                      <div className="provider-test-row">
                        <label className="field provider-model-field">
                          <span>选择模型测试联通性</span>
                          <select
                            value={selectedTestModel}
                            onChange={(event) => {
                              setSelectedTestModel(event.target.value);
                              setConnectionResult(null);
                            }}
                          >
                            {modelDiscovery.models.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.id}{item.ownedBy ? ` · ${item.ownedBy}` : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          className="button primary"
                          onClick={() => void handleTestConnection()}
                          disabled={!selectedTestModel || testingConnection}
                        >
                          {testingConnection ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
                          测试联通性
                        </button>
                        <button
                          type="button"
                          className="button"
                          title="把选中的模型填入上方默认模型"
                          onClick={() => {
                            if (!selectedTestModel) return;
                            const matched = models.find((item) => item.slug === selectedTestModel);
                            const patch: Partial<GuiConfig> = { model: selectedTestModel };
                            if (
                              matched?.defaultReasoningLevel &&
                              !matched.reasoningLevels.some((level) => level.effort === config.reasoningEffort)
                            ) {
                              patch.reasoningEffort = matched.defaultReasoningLevel;
                            }
                            onChange(patch);
                          }}
                          disabled={!selectedTestModel || config.model === selectedTestModel}
                        >
                          <ArrowRight size={14} />
                          同步到默认模型
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {connectionResult ? (
                    <div className={`provider-connection ${connectionResult.ok ? "ok" : "fail"}`}>
                      <span className="provider-connection-title">
                        {connectionResult.ok ? <Check size={14} /> : <CircleAlert size={14} />}
                        {connectionResult.ok ? "联通正常" : "联通失败"}
                      </span>
                      <span>{connectionResult.endpoint}</span>
                      <span>{connectionResult.latencyMs} ms</span>
                      {connectionResult.reply ? <code>{connectionResult.reply}</code> : null}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="cli-section">
                <span className="section-kicker">Codex 权限</span>
                <div className="cli-fields">
                  <label className="field">
                    <span>审批策略</span>
                    <input
                      value={cliConfig.permissions.approvalPolicy ?? ""}
                      placeholder="继承 CLI 默认"
                      onChange={(event) => onCliChange({ approvalPolicy: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>沙箱模式</span>
                    <select
                      value={cliConfig.permissions.sandboxMode ?? ""}
                      onChange={(event) => onCliChange({ sandboxMode: event.target.value })}
                    >
                      <option value="">继承 CLI 默认</option>
                      <option value="read-only">只读</option>
                      <option value="workspace-write">工作区可写</option>
                      <option value="danger-full-access">完全访问</option>
                    </select>
                  </label>
                  <div>
                    <span>信任项目</span>
                    <strong>{trustedProjects.length} 个</strong>
                  </div>
                  <div>
                    <span>工具分组</span>
                    <strong>{cliConfig.permissions.toolGroups.join("、") || "继承 CLI 默认"}</strong>
                  </div>
                  <div>
                    <span>功能开关</span>
                    <strong>{cliConfig.permissions.featureFlags.join("、") || "继承 CLI 默认"}</strong>
                  </div>
                </div>
                <div className="trust-list">
                  {trustedProjects.map((item, index) => (
                    <div className="trust-row" key={`${item.path}-${index}`}>
                      <span title={item.path}>{truncatePath(item.path, 52)}</span>
                      <input
                        aria-label={`信任级别 ${item.path}`}
                        value={item.trustLevel ?? ""}
                        placeholder="未标记"
                        onChange={(event) => updateTrustedProject(index, event.target.value)}
                      />
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => removeTrustedProject(index)}
                        title="移除该项目"
                        aria-label={`移除 ${item.path}`}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <div className="trust-add">
                    <input
                      aria-label="新增项目路径"
                      value={newProjectPath}
                      placeholder="/Users/you/project"
                      spellCheck={false}
                      onChange={(event) => setNewProjectPath(event.target.value)}
                    />
                    <input
                      aria-label="新增项目信任级别"
                      value={newTrustLevel}
                      placeholder="trusted"
                      onChange={(event) => setNewTrustLevel(event.target.value)}
                    />
                    <button type="button" className="button" onClick={addTrustedProject} disabled={!newProjectPath.trim()}>
                      <Plus size={14} />
                      添加
                    </button>
                  </div>
                </div>
              </div>

              <div className="save-bar cli-save-bar">
                <span className={cliDirty ? "save-hint dirty" : "save-hint"}>
                  {cliNotice ?? (cliDirty ? "有未保存的 CLI 修改，保存会备份并重写 config.toml" : "CLI 配置已与本机文件一致")}
                </span>
                <button type="button" className="button primary" onClick={onCliSave} disabled={!cliDirty || cliSaving}>
                  {cliSaving ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}
                  保存 CLI 配置
                </button>
              </div>
            </>
          ) : (
            <p className="muted-copy">正在读取 CLI 配置。</p>
          )}
        </section>
      </div>

      <div className="save-bar">
        <span className={dirty ? "save-hint dirty" : "save-hint"}>
          {notice ?? (dirty ? "有未保存的修改" : "设置已同步到新任务")}
        </span>
        <button type="button" className="button primary" onClick={onSave} disabled={!dirty || saving}>
          {saving ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}
          保存配置
        </button>
      </div>
    </div>
  );
}

interface HistoryViewProps {
  tasks: TaskRecord[];
  projects: ProjectInfo[];
  project: ProjectInfo | null;
  onOpenTask: (task: TaskRecord) => void;
  onDeleteTask: (task: TaskRecord) => void;
  deletingTaskId: string | null;
}

function HistoryView({ tasks, projects, project, onOpenTask, onDeleteTask, deletingTaskId }: HistoryViewProps) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "project">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return tasks
      .filter((task) => (scope === "all" || task.projectPath === project?.path))
      .filter((task) => !needle || `${task.title} ${task.prompt} ${task.projectName}`.toLowerCase().includes(needle))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [tasks, query, scope, project?.path]);
  const active = filtered.find((task) => task.id === selectedId) ?? filtered[0] ?? null;
  const groups = useMemo(() => {
    const grouped = new Map<string, TaskRecord[]>();
    for (const task of filtered) {
      const name = task.projectName || "未命名项目";
      grouped.set(name, [...(grouped.get(name) ?? []), task]);
    }
    return [...grouped.entries()];
  }, [filtered]);

  return (
    <div className="history-view">
      <div className="page-intro">
        <span className="eyebrow">任务历史</span>
        <h2>Threads · 历史对话</h2>
        <p>共 {tasks.length} 条线程，来自 {projects.length} 个项目。点选左侧线程可在右侧预览完整对话。</p>
      </div>
      <div className="history-toolbar">
        <label className="search-field">
          <Search size={16} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索线程内容或项目" />
        </label>
        <select value={scope} onChange={(event) => setScope(event.target.value as "all" | "project")}>
          <option value="all">全部项目</option>
          <option value="project" disabled={!project}>仅当前项目</option>
        </select>
      </div>

      <div className="history-layout">
        <aside className="history-thread-list">
          {groups.map(([projectName, items]) => (
            <div className="history-group" key={projectName}>
              <div className="history-group-label">
                <FolderOpen size={13} />
                <span>{projectName}</span>
                <em>{items.length}</em>
              </div>
              {items.map((task) => (
                <button
                  type="button"
                  key={task.id}
                  className={`history-thread ${active?.id === task.id ? "active" : ""}`}
                  onClick={() => setSelectedId(task.id)}
                >
                  <span className={`thread-dot status-${task.status}`} />
                  <span className="history-thread-copy">
                    <strong>{task.title}</strong>
                    <small>{truncatePath(task.prompt, 60)}</small>
                    <em>{formatRelativeTime(task.updatedAt)} · {statusLabels[task.status]}</em>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
          ))}
          {filtered.length === 0 ? (
            <div className="history-empty">
              <Clock3 size={22} />
              <strong>{tasks.length === 0 ? "还没有线程" : "没有匹配的线程"}</strong>
              <span>{tasks.length === 0 ? "从工作台启动第一个任务吧。" : "换个关键词或切换项目范围试试。"}</span>
            </div>
          ) : null}
        </aside>

        <section className="history-preview">
          {active ? (
            <>
              <header className="history-preview-head">
                <div>
                  <span className="thread-breadcrumb">
                    <FolderOpen size={13} />
                    {active.projectName}
                  </span>
                  <h3>{active.title}</h3>
                  <p>{active.prompt}</p>
                  <div className="thread-header-meta">
                    <span className={`status-badge status-${active.status}`}>{statusLabels[active.status]}</span>
                    <span><Timer size={13} />{formatDuration(active.createdAt, active.completedAt)}</span>
                    <span><Clock3 size={13} />{formatDateTime(active.updatedAt)}</span>
                  </div>
                </div>
                <div className="history-preview-actions">
                  <button
                    type="button"
                    className="button danger-subtle"
                    onClick={() => onDeleteTask(active)}
                    disabled={active.status === "running" || deletingTaskId === active.id}
                    title={active.status === "running" ? "运行中无法删除" : "删除这条线程"}
                  >
                    {deletingTaskId === active.id ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}
                    删除
                  </button>
                  <button type="button" className="button primary" onClick={() => onOpenTask(active)}>
                    <ArrowRight size={15} />
                    在工作台打开
                  </button>
                </div>
              </header>
              <div className="history-preview-stream">
                <ThreadStream events={active.events} autoScroll={false} />
              </div>
            </>
          ) : (
            <div className="history-preview-empty">
              <MessageSquare size={26} />
              <strong>选择一条线程查看对话</strong>
              <span>历史对话会保留当时的模型、沙箱设置和完整执行记录。</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export default function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<AppView>("workbench");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [followup, setFollowup] = useState("");
  const [taskBusy, setTaskBusy] = useState(false);
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [queuedPrompts, setQueuedPrompts] = useState<Record<string, string[]>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [deletingTaskId, setDeletingTaskId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<GuiConfig | null>(null);
  const [configSaving, setConfigSaving] = useState(false);
  const [configNotice, setConfigNotice] = useState<string | null>(null);
  const [cliDraft, setCliDraft] = useState<CliConfigSummary | null>(null);
  const [cliSaving, setCliSaving] = useState(false);
  const [cliNotice, setCliNotice] = useState<string | null>(null);
  const [runtimeKeySaving, setRuntimeKeySaving] = useState(false);
  const [runtimeKeyNotice, setRuntimeKeyNotice] = useState<string | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const selectedTaskIdRef = useRef<string | null>(null);
  const dispatchingQueuesRef = useRef<Set<string>>(new Set());
  selectedTaskIdRef.current = selectedTaskId;

  const load = useCallback(async (projectPath?: string | null) => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.bootstrap(projectPath);
      setBootstrap(data);
      setConfigDraft(data.config);
      setCliDraft(data.cliConfig);
      setCliNotice(null);
      setSelectedTaskId((previous) => {
        if (previous && data.tasks.some((task) => task.id === previous)) {
          return previous;
        }
        return data.tasks.find((task) => task.projectPath === data.project?.path)?.id ?? null;
      });
    } catch (error) {
      setLoadError(errorMessage(error, "无法连接 Codex Control 服务。"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const tasks = bootstrap?.tasks ?? [];
  const selectedTask = tasks.find((task) => task.id === selectedTaskId) ?? null;
  const hasRunningTask = tasks.some((task) => task.status === "running");
  const keyReady = bootstrap?.cliConfig.provider.envConfigured !== false;

  useEffect(() => {
    if (!selectedTaskId || selectedTask?.status !== "running") {
      return;
    }
    const source = new EventSource(`/api/tasks/${encodeURIComponent(selectedTaskId)}/stream`);
    const handleTask = (event: Event) => {
      try {
        const updated = JSON.parse((event as MessageEvent<string>).data) as TaskRecord;
        setBootstrap((previous) => (previous ? { ...previous, tasks: upsertTask(previous.tasks, updated) } : previous));
      } catch {
        // Ignore malformed stream payloads.
      }
    };
    const handleDelta = (event: Event) => {
      try {
        const patch = JSON.parse((event as MessageEvent<string>).data) as TaskDeltaPatch;
        setBootstrap((previous) => {
          if (!previous) {
            return previous;
          }
          const index = previous.tasks.findIndex((task) => task.id === patch.taskId);
          if (index < 0) {
            return previous;
          }
          const updated = applyTaskDelta(previous.tasks[index], patch);
          if (updated === previous.tasks[index]) {
            return previous;
          }
          const tasks = previous.tasks.slice();
          tasks[index] = updated;
          return { ...previous, tasks };
        });
      } catch {
        // Ignore malformed stream payloads.
      }
    };
    const handleDeleted = (event: Event) => {
      try {
        const deletedId = JSON.parse((event as MessageEvent<string>).data) as string;
        setBootstrap((previous) => (previous ? { ...previous, tasks: previous.tasks.filter((task) => task.id !== deletedId) } : previous));
        setSelectedTaskId((previous) => (previous === deletedId ? null : previous));
        if (deletedId === selectedTaskId) {
          setFollowup("");
        }
      } catch {
        // Ignore malformed stream payloads.
      }
    };
    source.addEventListener("task", handleTask);
    source.addEventListener("delta", handleDelta);
    source.addEventListener("deleted", handleDeleted);
    return () => {
      source.removeEventListener("task", handleTask);
      source.removeEventListener("delta", handleDelta);
      source.removeEventListener("deleted", handleDeleted);
      source.close();
    };
  }, [selectedTaskId, selectedTask?.status]);

  useEffect(() => {
    if (!hasRunningTask) {
      return;
    }
    const timer = window.setInterval(() => {
      void api.listTasks()
        .then((fresh) => setBootstrap((previous) => {
          if (!previous) {
            return previous;
          }
          const tasks = mergeTasks(previous.tasks, fresh);
          return tasks === previous.tasks ? previous : { ...previous, tasks };
        }))
        .catch(() => undefined);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [hasRunningTask]);

  const replaceTask = useCallback((task: TaskRecord) => {
    setBootstrap((previous) => (previous ? { ...previous, tasks: upsertTask(previous.tasks, task) } : previous));
  }, []);

  const handleSelectProject = useCallback(async (projectPath: string) => {
    setPickerBusy(true);
    setActionError(null);
    try {
      await api.selectProject(projectPath);
      await load(projectPath);
      setSelectedTaskId(null);
      setPickerOpen(false);
      setView("workbench");
    } catch (error) {
      setActionError(errorMessage(error, "切换项目失败。"));
    } finally {
      setPickerBusy(false);
    }
  }, [load]);

  const handleBrowseProject = useCallback(async () => {
    setPickerBusy(true);
    setActionError(null);
    try {
      const project = await api.browseProject();
      if (project) {
        await handleSelectProject(project.path);
      }
    } catch (error) {
      setActionError(errorMessage(error, "选择目录失败。"));
    } finally {
      setPickerBusy(false);
    }
  }, [handleSelectProject]);

  const handleCreateTask = useCallback(async () => {
    const value = prompt.trim();
    if (!bootstrap?.project) {
      setPickerOpen(true);
      return;
    }
    if (!value) {
      setActionError("请输入任务内容。");
      return;
    }
    setTaskBusy(true);
    setActionError(null);
    setPendingPrompt(value);
    setPrompt("");
    setFollowup("");
    setSelectedTaskId(null);
    setView("workbench");
    try {
      const task = await api.createTask(bootstrap.project.path, value);
      replaceTask(task);
      setSelectedTaskId(task.id);
    } catch (error) {
      setActionError(errorMessage(error, "创建任务失败。"));
      setPrompt(value);
    } finally {
      setPendingPrompt(null);
      setTaskBusy(false);
    }
  }, [bootstrap?.project, prompt, replaceTask]);

  const handleNewTask = useCallback(() => {
    if (!bootstrap?.project) {
      setPickerOpen(true);
      return;
    }
    setSelectedTaskId(null);
    setView("workbench");
    setActionError(null);
    window.setTimeout(() => promptRef.current?.focus(), 0);
  }, [bootstrap?.project]);

  const handleOpenTask = useCallback((task: TaskRecord) => {
    setSelectedTaskId(task.id);
    setView("workbench");
    setActionError(null);
  }, []);

  const handleCancelTask = useCallback(async () => {
    if (!selectedTask) return;
    setActionError(null);
    try {
      await api.cancelTask(selectedTask.id);
      replaceTask({
        ...selectedTask,
        status: "cancelled",
        phase: "cancelled",
        completedAt: new Date().toISOString(),
      });
    } catch (error) {
      setActionError(errorMessage(error, "停止任务失败。"));
    }
  }, [selectedTask, replaceTask]);

  const handleDeleteTask = useCallback(async (task: TaskRecord) => {
    if (task.status === "running") {
      setActionError("任务正在执行，请先停止后再删除。");
      return;
    }
    if (!window.confirm(`删除任务“${task.title}”？该操作不可撤销。`)) {
      return;
    }
    setDeletingTaskId(task.id);
    setActionError(null);
    try {
      await api.deleteTask(task.id);
      setBootstrap((previous) => (previous ? { ...previous, tasks: previous.tasks.filter((item) => item.id !== task.id) } : previous));
      setQueuedPrompts((previous) => {
        if (!previous[task.id]) return previous;
        const next = { ...previous };
        delete next[task.id];
        return next;
      });
      setSelectedTaskId((previous) => (previous === task.id ? null : previous));
      if (selectedTaskId === task.id) {
        setFollowup("");
      }
    } catch (error) {
      setActionError(errorMessage(error, "删除任务失败。"));
    } finally {
      setDeletingTaskId(null);
    }
  }, [selectedTaskId]);

  const handleFollowup = useCallback(async () => {
    if (!selectedTask) return;
    const value = followup.trim();
    if (!value) {
      setActionError("请输入要追加的内容。");
      return;
    }
    if (selectedTask.status === "running") {
      if (!selectedTask.config.persistSession) {
        setActionError("该会话未开启续接，无法排队后续消息。");
        return;
      }
      setActionError(null);
      setQueuedPrompts((previous) => ({
        ...previous,
        [selectedTask.id]: [...(previous[selectedTask.id] ?? []), value],
      }));
      setFollowup("");
      return;
    }
    setTaskBusy(true);
    setActionError(null);
    setPendingPrompt(value);
    setFollowup("");
    try {
      const updated = await api.appendMessage(selectedTask.id, value);
      if (updated) {
        replaceTask(updated);
      }
    } catch (error) {
      setActionError(errorMessage(error, "追加消息失败。"));
      setFollowup(value);
    } finally {
      setPendingPrompt(null);
      setTaskBusy(false);
    }
  }, [followup, replaceTask, selectedTask]);

  useEffect(() => {
    for (const task of tasks) {
      const queue = queuedPrompts[task.id];
      if (!queue || queue.length === 0) {
        continue;
      }
      if (task.status === "running" || dispatchingQueuesRef.current.has(task.id)) {
        continue;
      }
      if (!task.threadId || !task.config.persistSession) {
        setQueuedPrompts((previous) => {
          if (!previous[task.id]?.length) return previous;
          const next = { ...previous };
          delete next[task.id];
          return next;
        });
        if (selectedTaskIdRef.current === task.id) {
          setFollowup(queue.join("\n"));
        }
        setActionError("上一条任务未建立可续接会话，排队消息已放回输入框。");
        break;
      }

      dispatchingQueuesRef.current.add(task.id);
      const next = queue[0];
      void api.appendMessage(task.id, next)
        .then((updated) => {
          if (updated) {
            replaceTask(updated);
          }
          setQueuedPrompts((previous) => {
            const current = previous[task.id] ?? [];
            if (current.length === 0) return previous;
            const remaining = current.slice(1);
            const updatedQueues = { ...previous };
            if (remaining.length > 0) {
              updatedQueues[task.id] = remaining;
            } else {
              delete updatedQueues[task.id];
            }
            return updatedQueues;
          });
        })
        .catch((error) => {
          setActionError(errorMessage(error, "发送排队消息失败。"));
          setQueuedPrompts((previous) => {
            const current = previous[task.id] ?? [];
            if (current.length === 0) return previous;
            const remaining = current.slice(1);
            const updatedQueues = { ...previous };
            if (remaining.length > 0) {
              updatedQueues[task.id] = remaining;
            } else {
              delete updatedQueues[task.id];
            }
            return updatedQueues;
          });
          if (selectedTaskIdRef.current === task.id) {
            setFollowup(next);
          }
        })
        .finally(() => {
          dispatchingQueuesRef.current.delete(task.id);
        });
      break;
    }
  }, [tasks, queuedPrompts, replaceTask]);

  const handleSaveConfig = useCallback(async () => {
    if (!configDraft) return;
    setConfigSaving(true);
    setConfigNotice(null);
    try {
      const saved = await api.saveConfig(configDraft);
      setConfigDraft(saved.config);
      setBootstrap((previous) => (previous ? { ...previous, config: saved.config } : previous));
      setConfigNotice("配置已保存，后续任务将使用新设置。");
    } catch (error) {
      setActionError(errorMessage(error, "保存配置失败。"));
    } finally {
      setConfigSaving(false);
    }
  }, [configDraft]);

  const handleSaveCliConfig = useCallback(async () => {
    if (!cliDraft) return;
    setCliSaving(true);
    setCliNotice(null);
    try {
      const saved = await api.saveCliConfig({
        provider: {
          id: cliDraft.provider.id ?? null,
          name: cliDraft.provider.name ?? null,
          baseUrl: cliDraft.provider.baseUrl ?? null,
          envKey: cliDraft.provider.envKey ?? null,
        },
        approvalPolicy: cliDraft.permissions.approvalPolicy ?? null,
        sandboxMode: cliDraft.permissions.sandboxMode ?? null,
        trustedProjects: cliDraft.permissions.trustedProjects,
      });
      setCliDraft(saved.cliConfig);
      setBootstrap((previous) => (previous ? { ...previous, cliConfig: saved.cliConfig } : previous));
      setCliNotice("CLI 配置已保存，原文件已备份为 config.toml.bak。");
    } catch (error) {
      setActionError(errorMessage(error, "保存 CLI 配置失败。"));
    } finally {
      setCliSaving(false);
    }
  }, [cliDraft]);

  const handleSaveRuntimeKey = useCallback(async (apiKey: string | null) => {
    if (apiKey === null && !window.confirm("清除已保存的运行时 API Key？之后执行任务会重新报缺少环境变量。")) {
      return;
    }
    setRuntimeKeySaving(true);
    setRuntimeKeyNotice(null);
    setActionError(null);
    try {
      const saved = await api.saveRuntimeKey(apiKey);
      setBootstrap((previous) => (previous ? {
        ...previous,
        runtimeKey: saved.runtimeKey,
        cliConfig: {
          ...previous.cliConfig,
          provider: {
            ...previous.cliConfig.provider,
            envConfigured: saved.envConfigured,
          },
        },
      } : previous));
      setRuntimeKeyNotice(apiKey ? "运行时 API Key 已保存，后续任务会自动注入。" : "运行时 API Key 已清除。");
    } catch (error) {
      setActionError(errorMessage(error, "保存运行时 API Key 失败。"));
    } finally {
      setRuntimeKeySaving(false);
    }
  }, []);

  const dirty = Boolean(configDraft && bootstrap && JSON.stringify(configDraft) !== JSON.stringify(bootstrap.config));
  const cliDirty = Boolean(cliDraft && bootstrap && JSON.stringify(cliEditable(cliDraft)) !== JSON.stringify(cliEditable(bootstrap.cliConfig)));
  const viewTitle = view === "workbench" ? "工作台" : view === "config" ? "运行配置" : "任务历史";
  const viewSubtitle = view === "workbench"
    ? "启动任务，实时查看 Codex 的执行过程"
    : view === "config"
      ? "管理模型、沙箱与会话设置"
      : "检索并回看所有执行记录";

  if (loading && !bootstrap) {
    return (
      <div className="boot-screen">
        <LoaderCircle size={26} className="spin" />
        <strong>正在连接 Codex Control</strong>
        <span>读取本机 Codex CLI 配置与任务记录…</span>
      </div>
    );
  }

  if (loadError && !bootstrap) {
    return (
      <div className="boot-screen error">
        <CircleAlert size={28} />
        <strong>无法加载控制台</strong>
        <span>{loadError}</span>
        <button type="button" className="button primary" onClick={() => void load()}>
          <RefreshCw size={15} />
          重试
        </button>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <Sidebar
        view={view}
        project={bootstrap?.project ?? null}
        tasks={tasks}
        selectedTaskId={selectedTaskId}
        runtime={bootstrap?.runtime ?? emptyRuntime}
        onNavigate={(next) => {
          setView(next);
          setActionError(null);
        }}
        onSelectTask={handleOpenTask}
        onDeleteTask={(task) => void handleDeleteTask(task)}
        deletingTaskId={deletingTaskId}
        onNewTask={handleNewTask}
        onOpenProjects={() => setPickerOpen(true)}
      />

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-copy">
            <span className="eyebrow">Codex Control</span>
            <h1>{viewTitle}</h1>
            <p>{viewSubtitle}</p>
          </div>
          <div className="topbar-actions">
            {bootstrap?.project ? (
              <button type="button" className="project-chip" onClick={() => setPickerOpen(true)} title="切换项目">
                <GitBranch size={15} />
                <span>
                  <strong>{bootstrap.project.name}</strong>
                  <small>{bootstrap.project.branch ?? "本地目录"}</small>
                </span>
                <ChevronRight size={14} />
              </button>
            ) : null}
            <button type="button" className="button primary" onClick={handleNewTask}>
              <Plus size={16} />
              新建任务
            </button>
          </div>
        </header>

        {actionError ? (
          <div className="global-error" role="alert">
            <CircleAlert size={16} />
            <span>{actionError}</span>
            <button type="button" className="icon-button" onClick={() => setActionError(null)} aria-label="关闭提示">
              <X size={15} />
            </button>
          </div>
        ) : null}

        <div className="page-content">
          {view === "workbench" ? (
            <Workbench
              project={bootstrap?.project ?? null}
              tasks={tasks}
              selectedTask={selectedTask}
              defaultConfig={bootstrap?.config ?? configDraft!}
              prompt={prompt}
              followup={followup}
              busy={taskBusy}
              pendingPrompt={pendingPrompt}
              queuedPrompts={selectedTask ? queuedPrompts[selectedTask.id] ?? [] : []}
              keyReady={keyReady}
              providerEnvKey={bootstrap?.cliConfig.provider.envKey ?? null}
              onPromptChange={setPrompt}
              onFollowupChange={setFollowup}
              onCreate={() => void handleCreateTask()}
              onFollowup={() => void handleFollowup()}
              onCancel={() => void handleCancelTask()}
              onDeleteTask={(task) => void handleDeleteTask(task)}
              deletingTaskId={deletingTaskId}
              onOpenProjects={() => setPickerOpen(true)}
              onOpenConfig={() => setView("config")}
              promptRef={promptRef}
            />
          ) : null}
          {view === "config" && configDraft && cliDraft ? (
            <ConfigView
              config={configDraft}
              models={bootstrap?.models ?? []}
              cliConfig={cliDraft}
              dirty={dirty}
              saving={configSaving}
              notice={configNotice}
              cliDirty={cliDirty}
              cliSaving={cliSaving}
              cliNotice={cliNotice}
              runtimeKey={bootstrap?.runtimeKey ?? { configured: false, envKey: null }}
              runtimeKeySaving={runtimeKeySaving}
              runtimeKeyNotice={runtimeKeyNotice}
              onSaveRuntimeKey={(apiKey) => void handleSaveRuntimeKey(apiKey)}
              onChange={(patch) => {
                setConfigDraft({ ...configDraft, ...patch });
                setConfigNotice(null);
              }}
              onSave={() => void handleSaveConfig()}
              onCliChange={(patch) => {
                setCliDraft((previous) => (previous ? applyCliPatch(previous, patch) : previous));
                setCliNotice(null);
              }}
              onCliSave={() => void handleSaveCliConfig()}
              onRefresh={() => void load()}
            />
          ) : null}
          {view === "history" ? (
            <HistoryView
              tasks={tasks}
              projects={bootstrap?.projects ?? []}
              project={bootstrap?.project ?? null}
              onOpenTask={handleOpenTask}
              onDeleteTask={(task) => void handleDeleteTask(task)}
              deletingTaskId={deletingTaskId}
            />
          ) : null}
        </div>
      </main>

      <ProjectPicker
        open={pickerOpen}
        projects={bootstrap?.projects ?? []}
        currentPath={bootstrap?.project?.path ?? null}
        busy={pickerBusy}
        onClose={() => setPickerOpen(false)}
        onSelect={(path) => void handleSelectProject(path)}
        onBrowse={() => void handleBrowseProject()}
      />
    </div>
  );
}
