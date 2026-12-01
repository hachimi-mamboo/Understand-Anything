import { dirname } from "node:path";
import type { ChangeAnalysis } from "./fingerprint.js";

export type FileCategoryMap = ReadonlyMap<string, string> | Record<string, string>;

export interface ClassifyUpdateOptions {
  fileCategories?: FileCategoryMap;
}

export interface UpdateDecision {
  action: "SKIP" | "PARTIAL_UPDATE" | "ARCHITECTURE_UPDATE" | "FULL_UPDATE";
  filesToReanalyze: string[];
  rerunArchitecture: boolean;
  rerunTour: boolean;
  reason: string;
}

const CODE_OR_SCRIPT_CATEGORIES = new Set(["code", "script"]);

function lookupFileCategory(filePath: string, fileCategories: FileCategoryMap): string | undefined {
  if (typeof (fileCategories as ReadonlyMap<string, string>).get === "function") {
    return (fileCategories as ReadonlyMap<string, string>).get(filePath);
  }
  const record = fileCategories as Record<string, string>;
  return Object.hasOwn(record, filePath) ? record[filePath] : undefined;
}

function isCodeOrScript(filePath: string, fileCategories: FileCategoryMap): boolean {
  const category = lookupFileCategory(filePath, fileCategories) ?? "code";
  return CODE_OR_SCRIPT_CATEGORIES.has(category);
}

function countCodeOrScript(paths: readonly string[], fileCategories: FileCategoryMap): number {
  let count = 0;
  for (const filePath of paths) {
    if (isCodeOrScript(filePath, fileCategories)) count++;
  }
  return count;
}

/**
 * Classify the type of graph update needed based on structural change analysis.
 *
 * Decision matrix:
 * - SKIP: all files NONE or COSMETIC only
 * - PARTIAL_UPDATE: some STRUCTURAL, same directories, <=10 structural files
 * - ARCHITECTURE_UPDATE: new/deleted directories or >10 structural files (up to 80% baseline invalidation)
 * - FULL_UPDATE: >80% of existing baseline files invalidated by structural edits or deletions (scoped to code/script files when fileCategories is provided; newFiles never count toward baseline turnover)
 */
export function classifyUpdate(
  analysis: ChangeAnalysis,
  totalFilesInGraph: number,
  previousFiles: string[] = [],
  currentFiles?: string[],
  options?: ClassifyUpdateOptions,
): UpdateDecision {
  const { newFiles, deletedFiles, structurallyChangedFiles, cosmeticOnlyFiles } = analysis;
  const allStructuralFiles = [...structurallyChangedFiles, ...newFiles, ...deletedFiles];
  const structuralCount = allStructuralFiles.length;

  // No structural changes at all — skip
  if (structuralCount === 0) {
    const cosmeticCount = cosmeticOnlyFiles.length;
    const reason = cosmeticCount > 0
      ? `${cosmeticCount} file(s) have cosmetic-only changes (no structural impact)`
      : "No changes detected";

    return {
      action: "SKIP",
      filesToReanalyze: [],
      rerunArchitecture: false,
      rerunTour: false,
      reason,
    };
  }

  // Escalate to FULL_UPDATE only when >80% of existing baseline files are
  // invalidated (modified structurally or deleted), so newFiles cannot exceed
  // 100% or discard untouched baseline assets (scoped to code/script when
  // fileCategories metadata is supplied).
  const invalidatedBaselineFiles = [...structurallyChangedFiles, ...deletedFiles];
  const fileCategories = options?.fileCategories;
  if (fileCategories) {
    const codeScriptInvalidatedCount = countCodeOrScript(invalidatedBaselineFiles, fileCategories);
    const codeScriptBaselineCount = previousFiles.length > 0
      ? countCodeOrScript(previousFiles, fileCategories)
      : totalFilesInGraph;
    if (
      codeScriptBaselineCount > 0
      && codeScriptInvalidatedCount * 5 > codeScriptBaselineCount * 4
    ) {
      return {
        action: "FULL_UPDATE",
        filesToReanalyze: [...structurallyChangedFiles, ...newFiles],
        rerunArchitecture: true,
        rerunTour: true,
        reason: `${codeScriptInvalidatedCount} of ${codeScriptBaselineCount} existing code/script files have structural changes (>80% of codebase) — full rebuild recommended`,
      };
    }
  } else if (totalFilesInGraph > 0 && invalidatedBaselineFiles.length * 5 > totalFilesInGraph * 4) {
    const invalidatedCount = invalidatedBaselineFiles.length;
    return {
      action: "FULL_UPDATE",
      filesToReanalyze: [...structurallyChangedFiles, ...newFiles],
      rerunArchitecture: true,
      rerunTour: true,
      reason: `${invalidatedCount} existing files have structural changes (>80% of project) — full rebuild recommended`,
    };
  }

  // Check if directory structure changed (new/deleted top-level directories)
  const hasDirectoryChanges = detectDirectoryChanges(
    newFiles,
    deletedFiles,
    previousFiles,
    currentFiles,
  );

  if (hasDirectoryChanges || structuralCount > 10) {
    return {
      action: "ARCHITECTURE_UPDATE",
      filesToReanalyze: [...structurallyChangedFiles, ...newFiles],
      rerunArchitecture: true,
      rerunTour: true,
      reason: hasDirectoryChanges
        ? `Directory structure changed (${newFiles.length} new, ${deletedFiles.length} deleted files)`
        : `${structuralCount} files have structural changes — architecture re-analysis needed`,
    };
  }

  // Localized structural changes — partial update
  return {
    action: "PARTIAL_UPDATE",
    filesToReanalyze: [...structurallyChangedFiles, ...newFiles],
    rerunArchitecture: false,
    rerunTour: false,
    reason: `${structuralCount} file(s) have structural changes: ${summarizeChanges(analysis)}`,
  };
}

/**
 * Detect if the changes affect the directory structure (new or removed directories).
 * Uses all known files in the project as the baseline for existing directories,
 * then checks if any new/deleted files introduce or remove a top-level source directory.
 */
function detectDirectoryChanges(
  newFiles: string[],
  deletedFiles: string[],
  previousFiles: string[],
  currentFiles?: string[],
): boolean {
  // Older callers only provided one inventory. Reconstruct both sides from
  // the change analysis so that the optional fourth argument remains fully
  // backwards compatible while still fixing deletion-only directory changes.
  const before = new Set(previousFiles);
  for (const file of deletedFiles) before.add(file);

  const after = currentFiles === undefined
    ? new Set(previousFiles.filter(file => !deletedFiles.includes(file)))
    : new Set(currentFiles);
  if (currentFiles === undefined) {
    for (const file of newFiles) after.add(file);
  }

  const beforeDirs = topDirectories(before);
  const afterDirs = topDirectories(after);
  if (beforeDirs.size !== afterDirs.size) return true;
  for (const dir of beforeDirs) {
    if (!afterDirs.has(dir)) return true;
  }
  return false;
}

function topDirectories(files: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    const platformPath = process.platform === "win32" ? file.replaceAll("\\", "/") : file;
    const dir = topDirectory(platformPath);
    if (dir) dirs.add(dir);
  }
  return dirs;
}

/**
 * Get the top-level directory of a file path (first path segment).
 */
function topDirectory(filePath: string): string | null {
  const dir = dirname(filePath);
  if (dir === "." || dir === "") return null;
  const segments = dir.split("/");
  return segments[0] || null;
}

/**
 * Produce a concise human-readable summary of structural changes.
 */
function summarizeChanges(analysis: ChangeAnalysis): string {
  const parts: string[] = [];

  if (analysis.newFiles.length > 0) {
    parts.push(`${analysis.newFiles.length} new`);
  }
  if (analysis.deletedFiles.length > 0) {
    parts.push(`${analysis.deletedFiles.length} deleted`);
  }
  if (analysis.structurallyChangedFiles.length > 0) {
    parts.push(`${analysis.structurallyChangedFiles.length} modified`);
  }

  return parts.join(", ");
}
