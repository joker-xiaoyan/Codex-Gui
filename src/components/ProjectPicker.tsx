import { useEffect, useState, type FormEvent } from "react";
import { ArrowRight, Check, FolderOpen, GitBranch, LoaderCircle, X } from "lucide-react";
import type { ProjectInfo } from "../types";
import { projectDisplayPath } from "../utils";

interface ProjectPickerProps {
  open: boolean;
  projects: ProjectInfo[];
  currentPath: string | null;
  busy: boolean;
  onClose: () => void;
  onSelect: (path: string) => void;
  onBrowse: () => void;
}

export function ProjectPicker({ open, projects, currentPath, busy, onClose, onSelect, onBrowse }: ProjectPickerProps) {
  const [pathInput, setPathInput] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setPathInput("");
      setLocalError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  if (!open) return null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = pathInput.trim();
    if (!value) {
      setLocalError("请输入项目的绝对路径。");
      return;
    }
    if (!value.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(value)) {
      setLocalError("请输入绝对路径。");
      return;
    }
    onSelect(value);
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="project-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-picker-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-header">
          <div>
            <span className="eyebrow">工作区</span>
            <h2 id="project-picker-title">切换当前项目</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭" title="关闭">
            <X size={18} />
          </button>
        </header>

        <form className="project-path-form" onSubmit={submit}>
          <label htmlFor="project-path">项目绝对路径</label>
          <div className="path-input-row">
            <input
              id="project-path"
              value={pathInput}
              onChange={(event) => {
                setPathInput(event.target.value);
                setLocalError(null);
              }}
              placeholder="/Users/you/project"
              autoFocus
              spellCheck={false}
            />
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? <LoaderCircle size={16} className="spin" /> : <ArrowRight size={16} />}
              打开
            </button>
          </div>
          {localError ? <p className="field-error">{localError}</p> : null}
          <button type="button" className="text-button" onClick={onBrowse} disabled={busy}>
            <FolderOpen size={15} />
            从本机选择目录
          </button>
        </form>

        <div className="project-recents">
          <div className="section-heading-row">
            <span className="section-kicker">最近使用</span>
            <span className="section-count">{projects.length}</span>
          </div>
          {projects.length === 0 ? (
            <p className="muted-copy">还没有可显示的项目。</p>
          ) : (
            <div className="project-option-list">
              {projects.map((project) => {
                const active = project.path === currentPath;
                return (
                  <button
                    type="button"
                    key={project.path}
                    className={`project-option ${active ? "active" : ""}`}
                    onClick={() => onSelect(project.path)}
                    disabled={busy}
                  >
                    <span className="project-option-icon">
                      <FolderOpen size={18} />
                    </span>
                    <span className="project-option-copy">
                      <strong>{project.name}</strong>
                      <small title={project.path}>{projectDisplayPath(project)}</small>
                    </span>
                    <span className="project-option-meta">
                      {project.branch ? (
                        <span>
                          <GitBranch size={13} />
                          {project.branch}
                        </span>
                      ) : (
                        <span>本地目录</span>
                      )}
                      {active ? <Check size={17} className="project-check" /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
