import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const skill = readFileSync(
  resolve(__dirname, '../../../understand-anything-plugin/skills/understand/SKILL.md'),
  'utf-8',
);
const hook = readFileSync(
  resolve(__dirname, '../../../understand-anything-plugin/hooks/auto-update-prompt.md'),
  'utf-8',
);
const analyzer = readFileSync(
  resolve(__dirname, '../../../understand-anything-plugin/agents/file-analyzer.md'), 'utf-8',
);

describe('incremental execution contract', () => {
  it.each([skill, hook])('routes inventory and baseline updates through bundled helpers', content => {
    expect(content).toContain('prepare-incremental.mjs');
    expect(content).toContain('finalize-incremental.mjs');
    expect(content).toContain('filesToReanalyze');
    expect(content).toContain('batch-existing.json');
    expect(content).toContain('generated-artifact-only');
  });

  it('skips whole-graph LLM phases for ordinary partial updates', () => {
    expect(skill).toContain('Both incremental actions skip assemble-reviewer');
    expect(skill).toContain('For `PARTIAL_UPDATE`, dispatch no architecture agent');
    expect(skill).toContain('For `PARTIAL_UPDATE`, dispatch no tour agent');
    expect(skill).toContain('Without `--review`');
    expect(skill).toContain('Do not run Phase 6');
  });

  it('keeps explicit review and architecture escalation behavior', () => {
    expect(skill).toContain('The user-facing `--review` option is still honored');
    expect(skill).toContain('where `rerunArchitecture === true`');
    expect(skill).toContain('where `rerunTour === true`');
    expect(skill).toContain('`FULL_UPDATE`');
    expect(skill).toContain('With explicit `--review`');
    expect(skill).toContain('jump to the `--review` graph-reviewer path in Phase 6');
  });

  it.each([skill, hook])('requires deterministic symbol checking and one targeted repair', content => {
    expect(content).toContain('incremental-symbol-baseline.json');
    expect(content).toContain('validate-incremental-symbols.mjs');
    expect(content).toContain('incremental-symbol-report.json');
    expect(content).toContain('prepare-symbol-retry.mjs');
    expect(content).toContain('incremental-symbol-retry.json');
    expect(content).toContain('previousSymbols');
    expect(content).toContain('missingSymbols');
    expect(content).toContain('independently reruns the shared symbol');
  });

  it('keeps significance filtering for new symbols but requires accounting for old methods', () => {
    expect(analyzer).toContain('New symbols continue to use the filter above');
    expect(analyzer).toContain('classes[].methods');
    expect(analyzer).toContain('check the complete `previousSymbols` checklist');
    expect(analyzer).toContain('explicitly report an error with its ID/name');
  });

  it('routes shell scripts through tree-sitter and avoids synthesizing unowned function nodes for grammarless scripts', () => {
    expect(analyzer).toContain('.sh');
    expect(analyzer).toContain('.bash');
    expect(analyzer).toContain('.zsh');
    expect(analyzer).toContain('handled by tree-sitter');
    expect(analyzer).toContain('.ps1');
    expect(analyzer).toContain('.bat');
    expect(analyzer).toContain('.cmd');
    expect(analyzer).toContain('file-level');
    expect(analyzer).not.toContain('match top-level `function NAME { ... }` blocks');
    expect(analyzer).not.toContain('match `:LABEL` lines as call targets');
  });

  it('requires pausing at Phase 0 exit code 3 for explicit user confirmation without silent override or fallback', () => {
    expect(skill).toContain('exit code `3`');
    expect(skill).toContain('preflightBlockers');
    expect(skill).toContain('--allow-unverified-files');
    expect(skill).toContain('--allow-unverified-files=<comma-separated-paths>');
    expect(skill).toContain('--full');
    expect(skill).toContain('`action: "BLOCKED"`');
    expect(skill).toContain('plannedAction');
    expect(skill).toContain('current-scan.json');
    expect(skill).toMatch(/still-present/i);
    expect(skill).toMatch(/before Phase 1\.5\/2/i);
    expect(skill).toMatch(/defer/i);
    expect(skill).toMatch(/never.*silently.*--allow-unverified-files|never.*pass `--allow-unverified-files` silently/i);
    expect(skill).toMatch(/never.*silently.*--full|never.*fall back to `--full`/i);
  });

  it('requires auto-update hook to stop on exit code 3 or BLOCKED plan without --allow-unverified-files or --full', () => {
    expect(hook).toContain('exit code `3`');
    expect(hook).toContain('BLOCKED');
    expect(hook).toContain('preflightBlockers');
    expect(hook).toContain('--allow-unverified-files');
    expect(hook).toContain('--full');
    expect(hook).toMatch(/never.*--allow-unverified-files/i);
    expect(hook).toMatch(/never.*--full/i);
    expect(hook).toMatch(/STOP/);
  });
});
