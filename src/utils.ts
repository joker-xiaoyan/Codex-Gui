import type { ProjectInfo, TaskPhase, TaskStatus } from "./types";

export function formatRelativeTime(value: string | null) {
  if (!value) return "刚刚";
  const timestamp = new Date(value).getTime();
  const diff = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric" }).format(new Date(value));
}

export function formatDateTime(value: string | null) {
  if (!value) return "尚未记录";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

export function formatDuration(startedAt: string, endedAt: string | null, now = Date.now()) {
  const start = new Date(startedAt).getTime();
  const end = endedAt ? new Date(endedAt).getTime() : now;
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds.toString().padStart(2, "0")} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

export function formatTokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(value);
}

export const statusLabels: Record<TaskStatus, string> = {
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已停止",
};

export const phaseLabels: Record<TaskPhase, string> = {
  queued: "接收任务",
  thinking: "分析上下文",
  executing: "执行操作",
  summarizing: "整理结果",
  complete: "任务完成",
  failed: "执行失败",
  cancelled: "任务停止",
};

export function projectDisplayPath(project: ProjectInfo) {
  return project.path.replace(/^\/Users\/[^/]+/, "~");
}

export function truncatePath(value: string, max = 44) {
  if (value.length <= max) return value;
  return `…${value.slice(-(max - 1))}`;
}
