import { describe, it, expect } from "vitest";
import { classifyUpdate } from "../change-classifier.js";
import type { ChangeAnalysis } from "../fingerprint.js";

function makeAnalysis(overrides: Partial<ChangeAnalysis> = {}): ChangeAnalysis {
  return {
    fileChanges: [],
    newFiles: [],
    deletedFiles: [],
    structurallyChangedFiles: [],
    cosmeticOnlyFiles: [],
    unchangedFiles: [],
    ...overrides,
  };
}

describe("classifyUpdate", () => {
  it("returns SKIP when all files are unchanged", () => {
    const analysis = makeAnalysis({
      unchangedFiles: ["src/a.ts", "src/b.ts"],
    });

    const decision = classifyUpdate(analysis, 50);

    expect(decision.action).toBe("SKIP");
    expect(decision.filesToReanalyze).toHaveLength(0);
    expect(decision.rerunArchitecture).toBe(false);
    expect(decision.rerunTour).toBe(false);
  });

  it("returns SKIP when all changes are cosmetic", () => {
    const analysis = makeAnalysis({
      cosmeticOnlyFiles: ["src/a.ts", "src/b.ts"],
    });

    const decision = classifyUpdate(analysis, 50);

    expect(decision.action).toBe("SKIP");
    expect(decision.reason).toContain("cosmetic-only");
  });

  it("returns PARTIAL_UPDATE for a few structural changes", () => {
    const analysis = makeAnalysis({
      structurallyChangedFiles: ["src/a.ts", "src/b.ts"],
      newFiles: ["src/c.ts"],
      cosmeticOnlyFiles: ["src/d.ts"],
    });

    // src/ already exists in the project, so adding src/c.ts is not a directory change
    const allKnownFiles = ["src/a.ts", "src/b.ts", "src/d.ts", "lib/util.ts"];
    const decision = classifyUpdate(analysis, 50, allKnownFiles);

    expect(decision.action).toBe("PARTIAL_UPDATE");
    expect(decision.filesToReanalyze).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(decision.rerunArchitecture).toBe(false);
    expect(decision.rerunTour).toBe(false);
  });

  it("returns ARCHITECTURE_UPDATE when >10 structural files", () => {
    const files = Array.from({ length: 12 }, (_, i) => `src/file${i}.ts`);
    const analysis = makeAnalysis({
      structurallyChangedFiles: files,
    });

    const decision = classifyUpdate(analysis, 50);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
    expect(decision.rerunTour).toBe(true);
  });

  it("returns ARCHITECTURE_UPDATE when new directories appear", () => {
    const analysis = makeAnalysis({
      structurallyChangedFiles: ["src/existing.ts"],
      newFiles: ["newdir/file.ts"],
    });

    const allKnownFiles = ["src/existing.ts", "src/other.ts", "lib/util.ts"];
    const decision = classifyUpdate(analysis, 50, allKnownFiles);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
  });

  it("returns ARCHITECTURE_UPDATE when directories are deleted", () => {
    const analysis = makeAnalysis({
      structurallyChangedFiles: ["src/existing.ts"],
      deletedFiles: ["olddir/removed.ts"],
    });

    const allKnownFiles = ["src/existing.ts", "src/other.ts"];
    const decision = classifyUpdate(analysis, 50, allKnownFiles);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
  });

  it("compares explicit before and after inventories for removed directories", () => {
    const analysis = makeAnalysis({
      deletedFiles: ["legacy/removed.ts"],
    });

    const decision = classifyUpdate(
      analysis,
      20,
      ["src/index.ts", "legacy/removed.ts"],
      ["src/index.ts"],
    );

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.filesToReanalyze).toEqual([]);
  });

  it("keeps deletion-only changes partial when the top-level directory remains", () => {
    const analysis = makeAnalysis({
      deletedFiles: ["src/removed.ts"],
    });

    const decision = classifyUpdate(
      analysis,
      20,
      ["src/index.ts", "src/removed.ts"],
      ["src/index.ts"],
    );

    expect(decision.action).toBe("PARTIAL_UPDATE");
    expect(decision.filesToReanalyze).toEqual([]);
    expect(decision.rerunArchitecture).toBe(false);
  });

  it("normalizes Windows separators when comparing top-level directories", () => {
    const analysis = makeAnalysis({
      newFiles: ["src\\new.ts"],
    });

    const decision = classifyUpdate(
      analysis,
      20,
      ["src\\existing.ts"],
      ["src\\existing.ts", "src\\new.ts"],
    );

    expect(decision.action).toBe("PARTIAL_UPDATE");
  });

  it.skipIf(process.platform === "win32")(
    "does not treat a literal POSIX backslash as a directory separator",
    () => {
      const analysis = makeAnalysis({ newFiles: ["foo\\bar.js"] });

      const decision = classifyUpdate(
        analysis,
        20,
        ["index.js"],
        ["index.js", "foo\\bar.js"],
      );

      expect(decision.action).toBe("PARTIAL_UPDATE");
    },
  );

  it("does NOT trigger ARCHITECTURE_UPDATE for new file in existing directory", () => {
    const analysis = makeAnalysis({
      newFiles: ["src/newfile.ts"],
    });

    // src/ is already known via other files in the project
    const allKnownFiles = ["src/a.ts", "src/b.ts", "lib/util.ts"];
    const decision = classifyUpdate(analysis, 50, allKnownFiles);

    expect(decision.action).toBe("PARTIAL_UPDATE");
    expect(decision.rerunArchitecture).toBe(false);
  });

  it("triggers ARCHITECTURE_UPDATE for new file in genuinely new directory", () => {
    const analysis = makeAnalysis({
      newFiles: ["brand-new-pkg/index.ts"],
    });

    // allKnownFiles only contains src/ and lib/ — no brand-new-pkg/
    const allKnownFiles = ["src/a.ts", "src/b.ts", "lib/util.ts"];
    const decision = classifyUpdate(analysis, 50, allKnownFiles);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
  });

  it("returns ARCHITECTURE_UPDATE instead of FULL_UPDATE when >30 structural files are below 80%", () => {
    const files = Array.from({ length: 35 }, (_, i) => `src/file${i}.ts`);
    const analysis = makeAnalysis({
      structurallyChangedFiles: files,
    });

    const decision = classifyUpdate(analysis, 100);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
    expect(decision.rerunTour).toBe(true);
    expect(decision.filesToReanalyze).toHaveLength(35);
  });

  it("keeps 45/60 (75%) refactoring as ARCHITECTURE_UPDATE", () => {
    const files = Array.from({ length: 45 }, (_, i) => `src/file${i}.ts`);
    const analysis = makeAnalysis({
      structurallyChangedFiles: files,
    });

    const decision = classifyUpdate(analysis, 60);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
    expect(decision.rerunTour).toBe(true);
  });

  it("returns PARTIAL_UPDATE when 6/10 (60%) files in same directories change structurally", () => {
    const files = Array.from({ length: 6 }, (_, i) => `src/file${i}.ts`);
    const analysis = makeAnalysis({
      structurallyChangedFiles: files,
    });

    // 6 out of 10 files = 60% (<= 80%, <= 10 files, same directories)
    const decision = classifyUpdate(analysis, 10);

    expect(decision.action).toBe("PARTIAL_UPDATE");
    expect(decision.rerunArchitecture).toBe(false);
    expect(decision.rerunTour).toBe(false);
  });

  it("returns ARCHITECTURE_UPDATE when 12/20 (60%) files change structurally", () => {
    const files = Array.from({ length: 12 }, (_, i) => `src/file${i}.ts`);
    const analysis = makeAnalysis({
      structurallyChangedFiles: files,
    });

    const decision = classifyUpdate(analysis, 20);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
    expect(decision.rerunTour).toBe(true);
  });

  it("does NOT escalate to FULL_UPDATE at exactly 80% structural turnover", () => {
    const analysis8of10 = makeAnalysis({
      structurallyChangedFiles: Array.from({ length: 8 }, (_, i) => `src/file${i}.ts`),
    });
    expect(classifyUpdate(analysis8of10, 10).action).toBe("PARTIAL_UPDATE");

    const analysis16of20 = makeAnalysis({
      structurallyChangedFiles: Array.from({ length: 16 }, (_, i) => `src/file${i}.ts`),
    });
    expect(classifyUpdate(analysis16of20, 20).action).toBe("ARCHITECTURE_UPDATE");
  });

  it("returns FULL_UPDATE when >80% of project is structurally changed (legacy caller without fileCategories)", () => {
    const analysis81of100 = makeAnalysis({
      structurallyChangedFiles: Array.from({ length: 81 }, (_, i) => `src/file${i}.ts`),
    });
    const decision = classifyUpdate(analysis81of100, 100);
    expect(decision.action).toBe("FULL_UPDATE");
    expect(decision.rerunArchitecture).toBe(true);
    expect(decision.rerunTour).toBe(true);

    const analysis9of10 = makeAnalysis({
      structurallyChangedFiles: Array.from({ length: 9 }, (_, i) => `src/file${i}.ts`),
    });
    expect(classifyUpdate(analysis9of10, 10).action).toBe("FULL_UPDATE");
  });

  it("includes new and structural files in filesToReanalyze for PARTIAL", () => {
    const analysis = makeAnalysis({
      structurallyChangedFiles: ["src/modified.ts"],
      newFiles: ["src/added.ts"],
      deletedFiles: ["src/removed.ts"],
    });

    const decision = classifyUpdate(analysis, 50);

    expect(decision.filesToReanalyze).toContain("src/modified.ts");
    expect(decision.filesToReanalyze).toContain("src/added.ts");
    // Deleted files shouldn't be re-analyzed
    expect(decision.filesToReanalyze).not.toContain("src/removed.ts");
  });

  it("handles empty analysis (no changes at all)", () => {
    const analysis = makeAnalysis();
    const decision = classifyUpdate(analysis, 50);

    expect(decision.action).toBe("SKIP");
    expect(decision.reason).toContain("No changes detected");
  });

  it("counts deleted files toward structural total", () => {
    // 8 structural + 3 deleted = 11 total structural > 10 threshold
    const analysis = makeAnalysis({
      structurallyChangedFiles: Array.from({ length: 8 }, (_, i) => `src/file${i}.ts`),
      deletedFiles: ["src/old1.ts", "src/old2.ts", "src/old3.ts"],
    });

    const decision = classifyUpdate(analysis, 50);

    expect(decision.action).toBe("ARCHITECTURE_UPDATE");
  });

  describe("with fileCategories", () => {
    it("keeps docs/config-heavy sweeps in ARCHITECTURE_UPDATE and preserves them in filesToReanalyze (Map)", () => {
      const previousFiles = [
        ...Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`),
        ...Array.from({ length: 5 }, (_, i) => `docs/d${i}.md`),
        "package.json",
      ];
      const modifiedDocs = Array.from({ length: 5 }, (_, i) => `docs/d${i}.md`);
      const addedDocs = Array.from({ length: 15 }, (_, i) => `docs/extra${i}.md`);
      const fileCategories = new Map<string, string>([
        ...Array.from({ length: 10 }, (_, i) => [`src/f${i}.ts`, "code"] as const),
        ...modifiedDocs.map((p) => [p, "docs"] as const),
        ...addedDocs.map((p) => [p, "docs"] as const),
        ["package.json", "config"],
      ]);

      const analysis = makeAnalysis({
        structurallyChangedFiles: ["src/f0.ts", ...modifiedDocs, "package.json"],
        newFiles: addedDocs,
      });

      // 22 total structural changes (>10, and >100% of 16 total files),
      // but only 1/10 (10%) of code/script files changed!
      const decision = classifyUpdate(
        analysis,
        previousFiles.length,
        previousFiles,
        [...previousFiles, ...addedDocs],
        { fileCategories },
      );

      expect(decision.action).toBe("ARCHITECTURE_UPDATE");
      expect(decision.rerunArchitecture).toBe(true);
      expect(decision.rerunTour).toBe(true);
      expect(decision.filesToReanalyze).toContain("src/f0.ts");
      expect(decision.filesToReanalyze).toContain("package.json");
      for (const doc of [...modifiedDocs, ...addedDocs]) {
        expect(decision.filesToReanalyze).toContain(doc);
      }
    });

    it("accepts Record<string, string> for fileCategories and keeps local docs/config edits PARTIAL_UPDATE", () => {
      const previousFiles = [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "docs/guide.md",
        "config/settings.json",
      ];
      const fileCategories: Record<string, string> = {
        "src/a.ts": "code",
        "src/b.ts": "code",
        "src/c.ts": "code",
        "docs/guide.md": "docs",
        "docs/new.md": "docs",
        "config/settings.json": "config",
      };
      const analysis = makeAnalysis({
        structurallyChangedFiles: ["docs/guide.md", "config/settings.json"],
        newFiles: ["docs/new.md"],
      });

      const decision = classifyUpdate(
        analysis,
        previousFiles.length,
        previousFiles,
        [...previousFiles, "docs/new.md"],
        { fileCategories },
      );

      expect(decision.action).toBe("PARTIAL_UPDATE");
      expect(decision.filesToReanalyze).toEqual([
        "docs/guide.md",
        "config/settings.json",
        "docs/new.md",
      ]);
    });

    it("does not let deleted docs/config files inflate code/script turnover ratio", () => {
      const previousFiles = [
        "src/a.ts",
        "src/b.ts",
        ...Array.from({ length: 8 }, (_, i) => `docs/old${i}.md`),
        "config/legacy.yaml",
      ];
      const deletedDocs = [
        ...Array.from({ length: 8 }, (_, i) => `docs/old${i}.md`),
        "config/legacy.yaml",
      ];
      const fileCategories = new Map<string, string>([
        ["src/a.ts", "code"],
        ["src/b.ts", "code"],
        ...deletedDocs.map((p) => [p, p.endsWith(".yaml") ? "config" : "docs"] as const),
      ]);

      // 1/2 code files (50%) + 9 deleted docs/config = 10/11 total files (91% overall, 50% code)
      const analysis = makeAnalysis({
        structurallyChangedFiles: ["src/a.ts"],
        deletedFiles: deletedDocs,
      });

      const decision = classifyUpdate(
        analysis,
        previousFiles.length,
        previousFiles,
        ["src/a.ts", "src/b.ts"],
        { fileCategories },
      );

      expect(decision.action).toBe("ARCHITECTURE_UPDATE");
      expect(decision.filesToReanalyze).toEqual(["src/a.ts"]);
    });

    it("counts deleted code/script files accurately in both numerator and denominator", () => {
      const codeAndScript = [
        ...Array.from({ length: 8 }, (_, i) => `src/m${i}.ts`),
        "scripts/build.sh",
        "scripts/deploy.ps1",
      ];
      const docs = Array.from({ length: 10 }, (_, i) => `docs/p${i}.md`);
      const previousFiles = [...codeAndScript, ...docs];
      const fileCategories = new Map<string, string>([
        ...Array.from({ length: 8 }, (_, i) => [`src/m${i}.ts`, "code"] as const),
        ["scripts/build.sh", "script"],
        ["scripts/deploy.ps1", "script"],
        ...docs.map((p) => [p, "docs"] as const),
      ]);

      // Exactly 8/10 (80%) code+script deleted while keeping both dirs -> PARTIAL_UPDATE (not FULL_UPDATE)
      const deleted8SameDirs = [...codeAndScript.slice(0, 7), "scripts/build.sh"];
      const atBoundarySameDirs = classifyUpdate(
        makeAnalysis({ deletedFiles: deleted8SameDirs }),
        previousFiles.length,
        previousFiles,
        previousFiles.filter((f) => !deleted8SameDirs.includes(f)),
        { fileCategories },
      );
      expect(atBoundarySameDirs.action).toBe("PARTIAL_UPDATE");

      // Exactly 8/10 (80%) code+script deleted removing scripts/ -> ARCHITECTURE_UPDATE (not FULL_UPDATE)
      const deleted8RemoveDir = [...codeAndScript.slice(0, 6), "scripts/build.sh", "scripts/deploy.ps1"];
      const atBoundaryRemoveDir = classifyUpdate(
        makeAnalysis({ deletedFiles: deleted8RemoveDir }),
        previousFiles.length,
        previousFiles,
        previousFiles.filter((f) => !deleted8RemoveDir.includes(f)),
        { fileCategories },
      );
      expect(atBoundaryRemoveDir.action).toBe("ARCHITECTURE_UPDATE");

      // 9/10 (90%) code+script deleted -> MUST escalate to FULL_UPDATE despite 10 untouched docs
      const deleted9 = [...codeAndScript.slice(0, 7), "scripts/build.sh", "scripts/deploy.ps1"];
      const overThreshold = classifyUpdate(
        makeAnalysis({ deletedFiles: deleted9 }),
        previousFiles.length,
        previousFiles,
        previousFiles.filter((f) => !deleted9.includes(f)),
        { fileCategories },
      );
      expect(overThreshold.action).toBe("FULL_UPDATE");
      expect(overThreshold.rerunArchitecture).toBe(true);
      expect(overThreshold.rerunTour).toBe(true);
    });

    it("counts script modifications in numerator and denominator alongside code", () => {
      const previousFiles = [
        "src/index.ts",
        "scripts/a.sh",
        "scripts/b.sh",
        "scripts/c.sh",
        "scripts/d.sh",
        "scripts/e.sh",
        "docs/readme.md",
      ];
      const fileCategories: Record<string, string> = {
        "src/index.ts": "code",
        "scripts/a.sh": "script",
        "scripts/b.sh": "script",
        "scripts/c.sh": "script",
        "scripts/d.sh": "script",
        "scripts/e.sh": "script",
        "docs/readme.md": "docs",
      };

      // 5 out of 6 code/script files = 83.3% > 80% -> FULL_UPDATE
      const decision = classifyUpdate(
        makeAnalysis({
          structurallyChangedFiles: [
            "scripts/a.sh",
            "scripts/b.sh",
            "scripts/c.sh",
            "scripts/d.sh",
            "scripts/e.sh",
          ],
        }),
        previousFiles.length,
        previousFiles,
        previousFiles,
        { fileCategories },
      );
      expect(decision.action).toBe("FULL_UPDATE");
    });

    it("never divides by zero or triggers FULL_UPDATE when baseline has zero code/script files", () => {
      const previousFiles = ["docs/a.md", "docs/b.md", "config/app.json"];
      const fileCategories = new Map<string, string>([
        ["docs/a.md", "docs"],
        ["docs/b.md", "docs"],
        ["config/app.json", "config"],
        ["docs/c.md", "docs"],
      ]);

      const decision = classifyUpdate(
        makeAnalysis({
          structurallyChangedFiles: ["docs/a.md", "config/app.json"],
          newFiles: ["docs/c.md"],
          deletedFiles: ["docs/b.md"],
        }),
        previousFiles.length,
        previousFiles,
        ["docs/a.md", "docs/c.md", "config/app.json"],
        { fileCategories },
      );

      expect(decision.action).toBe("PARTIAL_UPDATE");
      expect(decision.filesToReanalyze).toEqual(["docs/a.md", "config/app.json", "docs/c.md"]);
    });

    it("falls back to totalFilesInGraph when previousFiles is empty and defaults omitted map entries to code", () => {
      const fileCategories = new Map<string, string>([
        ["docs/a.md", "docs"],
        ["docs/b.md", "docs"],
      ]);
      // 1 omitted code file + 2 docs modified out of totalFilesInGraph=5 -> 1/5 = 20%
      const decision = classifyUpdate(
        makeAnalysis({
          structurallyChangedFiles: ["src/a.ts", "docs/a.md", "docs/b.md"],
        }),
        5,
        [],
        undefined,
        { fileCategories },
      );
      expect(decision.action).toBe("PARTIAL_UPDATE");
    });

    it("does not count newly added code files toward baseline >80% FULL_UPDATE turnover", () => {
      const previousFiles = Array.from({ length: 10 }, (_, i) => `src/base${i}.ts`);
      const added9 = Array.from({ length: 9 }, (_, i) => `src/new${i}.ts`);
      const added15 = Array.from({ length: 15 }, (_, i) => `src/new${i}.ts`);
      const fileCategories = new Map<string, string>(
        [...previousFiles, ...added15].map((p) => [p, "code"] as const),
      );

      // 10 untouched baseline files + 9 new files in same dir -> PARTIAL_UPDATE (0/10 baseline invalidated)
      const with9New = classifyUpdate(
        makeAnalysis({ newFiles: added9 }),
        previousFiles.length,
        previousFiles,
        [...previousFiles, ...added9],
        { fileCategories },
      );
      expect(with9New.action).toBe("PARTIAL_UPDATE");
      expect(with9New.filesToReanalyze).toEqual(added9);

      // 10 untouched baseline files + 15 new files in same dir -> ARCHITECTURE_UPDATE (not FULL_UPDATE)
      const with15New = classifyUpdate(
        makeAnalysis({ newFiles: added15 }),
        previousFiles.length,
        previousFiles,
        [...previousFiles, ...added15],
        { fileCategories },
      );
      expect(with15New.action).toBe("ARCHITECTURE_UPDATE");
      expect(with15New.filesToReanalyze).toEqual(added15);

      // Same behavior without fileCategories (legacy fallback uses invalidated baseline files only)
      const legacy9New = classifyUpdate(
        makeAnalysis({ newFiles: added9 }),
        previousFiles.length,
        previousFiles,
        [...previousFiles, ...added9],
      );
      expect(legacy9New.action).toBe("PARTIAL_UPDATE");

      const legacy15New = classifyUpdate(
        makeAnalysis({ newFiles: added15 }),
        previousFiles.length,
        previousFiles,
        [...previousFiles, ...added15],
      );
      expect(legacy15New.action).toBe("ARCHITECTURE_UPDATE");
    });
  });
});
