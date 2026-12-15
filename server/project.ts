import { execFile } from "node:child_process";
import { access, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectInfo } from "../src/types.js";

const execFileAsync = promisify(execFile);

const inspectCache = new Map<string, { info: ProjectInfo; checkedAt: number }>();
const inspectCacheTtl = 20_000;

function cachedProject(absolutePath: string) {
  const hit = inspectCache.get(absolutePath);
  if (hit && Date.now() - hit.checkedAt < inspectCacheTtl) {
    return hit.info;
  }
  return null;
}

function rememberProject(absolutePath: string, info: ProjectInfo) {
  const checkedAt = Date.now();
  inspectCache.set(absolutePath, { info, checkedAt });
  if (info.path !== absolutePath) {
    inspectCache.set(info.path, { info, checkedAt });
  }
}

async function exists(filePath: string) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function runGit(projectPath: string, args: string[]) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", projectPath, ...args], {
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

async function detectStack(projectPath: string) {
  const candidates: Array<[string, string]> = [
    ["package.json", "Node.js"],
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "Yarn"],
    ["bun.lockb", "Bun"],
    ["pyproject.toml", "Python"],
    ["requirements.txt", "Python"],
    ["Cargo.toml", "Rust"],
    ["go.mod", "Go"],
    ["Package.swift", "Swift"],
    ["pom.xml", "Java"],
    ["build.gradle", "Gradle"],
  ];

  const results = await Promise.all(candidates.map(async ([file, label]) => ((await exists(path.join(projectPath, file))) ? label : null)));
  return [...new Set(results.filter((item): item is string => Boolean(item)))].slice(0, 4);
}

export async function inspectProject(inputPath: string): Promise<ProjectInfo> {
  const absolutePath = path.resolve(inputPath);
  const fallbackName = path.basename(absolutePath) || absolutePath;
  const cached = cachedProject(absolutePath);
  if (cached) {
    return cached;
  }

  try {
    const fileStat = await stat(absolutePath);
    if (!fileStat.isDirectory()) {
      throw new Error("所选路径不是目录");
    }

    const resolvedPath = await realpath(absolutePath);
    const [topLevel, branch, porcelain, lastCommitRaw, stack] = await Promise.all([
      readdir(resolvedPath, { withFileTypes: true }).catch(() => []),
      runGit(resolvedPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
      runGit(resolvedPath, ["status", "--porcelain"]),
      runGit(resolvedPath, ["log", "-1", "--format=%h%x00%s%x00%aI"]),
      detectStack(resolvedPath),
    ]);

    const lastCommitParts = lastCommitRaw.split("\0");
    const dirtyFiles = porcelain ? porcelain.split("\n").filter(Boolean).length : 0;

    const info: ProjectInfo = {
      path: resolvedPath,
      name: path.basename(resolvedPath) || resolvedPath,
      exists: true,
      isGit: Boolean(branch),
      branch: branch || null,
      dirtyFiles,
      lastCommit: lastCommitParts[1] || null,
      lastCommitAt: lastCommitParts[2] || null,
      stack,
      topLevelEntries: topLevel
        .filter((entry) => !entry.name.startsWith("."))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .slice(0, 8)
        .map((entry) => entry.name),
    };
    rememberProject(absolutePath, info);
    return info;
  } catch {
    return {
      path: absolutePath,
      name: fallbackName,
      exists: false,
      isGit: false,
      branch: null,
      dirtyFiles: 0,
      lastCommit: null,
      lastCommitAt: null,
      stack: [],
      topLevelEntries: [],
    };
  }
}

export async function inspectProjects(paths: string[], preferredPath?: string | null) {
  const orderedPaths = [...new Set([preferredPath, ...paths].filter((item): item is string => Boolean(item)))].slice(0, 12);
  const projects = await Promise.all(orderedPaths.map(inspectProject));
  return projects.filter((project) => project.exists);
}

export async function chooseProjectDirectory(): Promise<string | null> {
  if (process.platform !== "darwin") {
    throw new Error("当前平台不支持原生目录选择，请直接输入绝对路径。");
  }

  try {
    const { stdout } = await execFileAsync("osascript", ["-e", 'POSIX path of (choose folder with prompt "选择 Codex 项目")'], {
      timeout: 120_000,
    });
    return stdout.trim().replace(/\/$/, "") || null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("-128")) {
      return null;
    }
    throw error;
  }
}
