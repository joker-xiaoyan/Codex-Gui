import { useState } from "react";
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Code2,
  FolderGit2,
  GitBranch,
  History,
  LayoutDashboard,
  LoaderCircle,
  Plus,
  Search,
  SlidersHorizontal,
  Square,
  Trash2,
} from "lucide-react";
import type { CodexRuntime, ProjectInfo, TaskRecord } from "../types";
import { formatRelativeTime } from "../utils";

export type AppView = "workbench" | "config" | "history";

interface SidebarProps {
  view: AppView;
  project: ProjectInfo | null;
  tasks: TaskRecord[];
  selectedTaskId: string | null;
  runtime: CodexRuntime;
  onNavigate: (view: AppView) => void;
  onSelectTask: (task: TaskRecord) => void;
  onDeleteTask: (task: TaskRecord) => void;
  deletingTaskId: string | null;
  onNewTask: () => void;
  onOpenProjects: () => void;
}

function TaskStatusMark({ status }: { status: TaskRecord["status"] }) {
  if (status === "running") {
    return <Activity size={14} className="status-icon running" aria-label="执行中" />;
  }
  if (status === "completed") {
    return <CheckCircle2 size={14} className="status-icon completed" aria-label="已完成" />;
  }
  if (status === "failed") {
    return <CircleAlert size={14} className="status-icon failed" aria-label="失败" />;
  }
  return <Square size={12} className="status-icon cancelled" aria-label="已停止" />;
}

const navItems: Array<{ view: AppView; label: string; icon: typeof LayoutDashboard }> = [
  { view: "workbench", label: "工作台", icon: LayoutDashboard },
  { view: "config", label: "运行配置", icon: SlidersHorizontal },
  { view: "history", label: "任务历史", icon: History },
];

export function Sidebar({
  view,
  project,
  tasks,
  selectedTaskId,
  runtime,
  onNavigate,
  onSelectTask,
  onDeleteTask,
  deletingTaskId,
  onNewTask,
  onOpenProjects,
}: SidebarProps) {
  const [taskQuery, setTaskQuery] = useState("");
  const needle = taskQuery.trim().toLowerCase();
  const projectTasks = project
    ? tasks
        .filter((task) => task.projectPath === project.path)
        .filter((task) => !needle || `${task.title} ${task.prompt}`.toLowerCase().includes(needle))
        .slice(0, 8)
    : [];

  return (
    <aside className="sidebar">
      <div className="brand-lockup">
        <div className="brand-mark" aria-hidden="true">
          <Code2 size={19} strokeWidth={2.2} />
        </div>
        <div className="brand-text">
          <strong>Codex</strong>
          <span>Control</span>
        </div>
      </div>

      <nav className="sidebar-nav" aria-label="主导航">
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.view}
              type="button"
              className={`nav-item ${view === item.view ? "active" : ""}`}
              onClick={() => onNavigate(item.view)}
              title={item.label}
            >
              <Icon size={18} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <button type="button" className="sidebar-project" onClick={onOpenProjects} title="切换当前项目">
        <span className="sidebar-section-label">当前项目</span>
        <span className="sidebar-project-main">
          <span className="project-glyph">
            <FolderGit2 size={17} />
          </span>
          <span className="sidebar-project-copy">
            <strong>{project?.name ?? "尚未选择"}</strong>
            <small>
              <GitBranch size={12} />
              {project?.branch ?? "非 Git 目录"}
              {project?.dirtyFiles ? ` · ${project.dirtyFiles} 项变更` : ""}
            </small>
          </span>
          <ChevronDown size={15} className="sidebar-project-chevron" />
        </span>
      </button>

      <div className="sidebar-tasks">
        <div className="sidebar-tasks-heading">
          <span>最近任务</span>
          <button type="button" className="icon-button inverse" onClick={onNewTask} title="新建任务" aria-label="新建任务">
            <Plus size={17} />
          </button>
        </div>

        <label className="sidebar-task-search">
          <Search size={13} />
          <input
            value={taskQuery}
            onChange={(event) => setTaskQuery(event.target.value)}
            placeholder="搜索最近任务"
            aria-label="搜索最近任务"
          />
        </label>

        <div className="sidebar-task-list">
          {projectTasks.length === 0 ? (
            needle ? (
              <div className="sidebar-task-empty">没有匹配的任务</div>
            ) : (
              <button type="button" className="sidebar-empty-task" onClick={onNewTask}>
                <Plus size={15} />
                <span>创建第一个任务</span>
              </button>
            )
          ) : (
            projectTasks.map((task) => (
              <div
                key={task.id}
                className={`sidebar-task-row ${selectedTaskId === task.id && view === "workbench" ? "active" : ""}`}
              >
                <button
                  type="button"
                  className="sidebar-task"
                  onClick={() => onSelectTask(task)}
                  title={task.title}
                >
                  <TaskStatusMark status={task.status} />
                  <span className="sidebar-task-copy">
                    <strong>{task.title}</strong>
                    <small>{formatRelativeTime(task.updatedAt)}</small>
                  </span>
                </button>
                <button
                  type="button"
                  className="sidebar-task-delete"
                  onClick={() => onDeleteTask(task)}
                  disabled={task.status === "running" || deletingTaskId === task.id}
                  title={task.status === "running" ? "运行中无法删除" : "删除任务"}
                  aria-label={`删除任务：${task.title}`}
                >
                  {deletingTaskId === task.id ? <LoaderCircle size={13} className="spin" /> : <Trash2 size={13} />}
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="sidebar-runtime">
        <span className={`runtime-dot ${runtime.available ? "online" : "offline"}`} />
        <span>
          <strong>Codex CLI</strong>
          <small>{runtime.available ? `v${runtime.version}` : "未检测到"}</small>
        </span>
      </div>
    </aside>
  );
}
