import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TreeSitterPlugin, builtinLanguageConfigs } from '../../../understand-anything-plugin/packages/core/dist/index.js';
import {
  compareFileSymbols,
  formatSymbolReport,
  preflightIncrementalSymbols,
  validateIncrementalSymbols,
} from '../../../understand-anything-plugin/skills/understand/validate-incremental-symbols.mjs';

let parser;
beforeAll(async () => {
  parser = new TreeSitterPlugin(builtinLanguageConfigs.filter(config => config.treeSitter));
  await parser.init();
});

const node = (name, extra = {}) => ({
  id: `function:src/a.ts:${name}`, name, type: 'function', filePath: 'src/a.ts', ...extra,
});
const graph = nodes => ({ filePath: 'src/a.ts', nodes, edges: [] });
const parse = content => parser.analyzeFileStrict('src/a.ts', content);
const compare = (oldNodes, newNodes, oldSource, newSource) => compareFileSymbols(
  graph(oldNodes), graph(newNodes), parse(oldSource), parse(newSource),
);

describe('incremental symbol matching', () => {
  it.each(['attr :name', 'attr "name"', 'attr :"name"', 'attr :name, true', 'attr_reader :name',
    'attr_writer :name', 'attr_accessor :name', 'obj.attr', 'attr_writer "run"', 'attr_writer :"run"'])('allows unrelated Ruby deletion beside %s', accessor => {
    const before = parser.analyzeFileStrict('a.rb', 'class A\n def run; end\nend');
    const after = parser.analyzeFileStrict('a.rb', `class A\n def keep; end\n ${accessor}\nend`);
    expect(after.symbolEvidence?.version).toBe(2);
    expect(compareFileSymbols(graph([node('A.run')]), graph([]), before, after).missing[0].status).toBe('deleted');
  });

  it.each([
    ['run', 'attr :run'], ['run=', 'attr :run, true'], ['run=', 'attr_writer :run'],
    ['run=', 'attr_writer "run"'], ['run=', 'attr_writer :"run"'],
    ['run', 'attr_accessor :run'], ['run=', 'attr_accessor :run'], ['run', 'attr_reader :run'],
  ])('does not confirm deletion of Ruby %s still installed by %s', (name, accessor) => {
    const before = parser.analyzeFileStrict('a.rb', `class A\n def ${name}${name.endsWith('=') ? '(value)' : ''}; end\nend`);
    const after = parser.analyzeFileStrict('a.rb', `class A\n def keep; end\n ${accessor}\nend`);
    expect(before.status).toBe('succeeded');
    expect(after.symbolEvidence?.version).toBe(2);
    expect(compareFileSymbols(graph([node(`A.${name}`)]), graph([]), before, after).missing[0].status).toBe('unknown');
  });

  it.each([
    ['rb', 'class A\n def run; end\nend\n', 'class A\n def keep; end\n define_method(("r" + "un").to_sym) { 1 }\nend\n'],
    ['rb', 'class A\n def run; end\nend\n', 'class A\n def keep; end\n attr(("r" + "un").to_sym)\nend\n'],
    ['rb', 'class A\n def run; end\nend\n', 'class A\n def keep; end\n install = method(:attr)\n install.call(("r" + "un").to_sym)\nend\n'],
    ['rb', 'class A\n def run; end\nend\n', 'class A\n def keep; end\n send(:define_method, ("r" + "un").to_sym) { 1 }\nend\n'],
    ['py', 'class A:\n def run(self): pass\n', 'class A:\n def keep(self): pass\nsetattr(A, "r" + "un", lambda self: None)\n'],
    ['py', 'class A:\n def run(self): pass\n', 'class A:\n def keep(self): pass\ninstall = setattr\ninstall(A, "r" + "un", lambda self: None)\n'],
  ])('keeps runtime-installed %s methods unresolved', (extension, oldSource, newSource) => {
    const filePath = `src/a.${extension}`;
    const before = parser.analyzeFileStrict(filePath, oldSource);
    const after = parser.analyzeFileStrict(filePath, newSource);
    expect(before.status).toBe('succeeded');
    expect(after.status).toBe('succeeded');
    expect(after.symbolEvidence?.effects.length).toBeGreaterThan(0);
    const previous = graph([node('A.run', { filePath, id: `function:${filePath}:A.run` })]);
    expect(compareFileSymbols(previous, graph([]), before, after).missing[0].status).toBe('unknown');
    const ordinary = parser.analyzeFileStrict(filePath, extension === 'rb'
      ? 'class A\n def keep; end\nend\n' : 'class A:\n def keep(self): pass\n');
    expect(compareFileSymbols(previous, graph([]), before, ordinary).missing[0].status).toBe('deleted');
  });

  it.each(['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs'])('rejects computed assignment deletion evidence in .%s', extension => {
    const filePath = `src/a.${extension}`;
    const before = parser.analyzeFileStrict(filePath, 'class A { run() {} }');
    const after = parser.analyzeFileStrict(filePath, 'class A { keep() {} }; A.prototype["r" + "un"] = function() {};');
    // The built-in language registry does not yet enable .mts/.cts parsing;
    // those extensions must still block instead of implying source deletion.
    const expectedStatus = ['mts', 'cts'].includes(extension) ? 'unsupported' : 'succeeded';
    expect(before.status).toBe(expectedStatus);
    expect(after.status).toBe(expectedStatus);
    const previous = graph([node('A.run', { filePath, id: `function:${filePath}:A.run` })]);
    expect(compareFileSymbols(previous, graph([]), before, after).missing[0].status).toBe('unknown');
  });

  it.each([
    ['go', 'Run', 'package p\ntype A struct{}\ntype B struct{}\n', owner => `func (x ${owner}) Run() {}\n`, 'func Run() {}\n'],
    ['rs', 'run', 'struct A;\nstruct B;\n', owner => `impl ${owner} { fn run(&self) {} }\n`, 'fn run() {}\n'],
    ['cpp', 'run', 'struct A { void run(); };\nstruct B { void run(); };\n', owner => `void ${owner}::run() {}\n`, 'void run() {}\n'],
  ])('keeps %s receiver methods distinct from each other and a free function', (extension, name, types, method, free) => {
    const filePath = `src/a.${extension}`;
    const evidence = source => parser.analyzeFileStrict(filePath, source);
    const descriptor = line => node(name, { id: `function:${filePath}:${name}`, filePath, lineRange: [line, line] });
    const check = (oldSource, headSource, oldLine, newLine) => {
      const base = evidence(oldSource);
      const head = evidence(headSource);
      expect(base.status).toBe('succeeded');
      expect(head.status).toBe('succeeded');
      return compareFileSymbols(graph([descriptor(oldLine)]), graph([descriptor(newLine)]), base, head);
    };
    const start = types.split('\n').length;
    const both = types + method('A') + method('B') + free;
    expect(check(both, both, start, start + 1).missing[0].status).toBe('still-present');
    expect(check(both, both, start, start).missing).toEqual([]);
    expect(check(both, both, start + 2, start + 2).missing).toEqual([]);
    // A receiver-only file has no class range available for deduplication.
    const prefix = extension === 'go' ? 'package p\n' : '';
    const first = prefix.split('\n').length;
    expect(check(prefix + method('A'), prefix + method('B'), first, first).missing[0].status).toBe('unknown');
  });

  it('does not treat legacy or unresolved receiver metadata as a free function', () => {
    const code = 'package p\ntype A struct{}\nfunc (x A) Run() {}\n';
    const evidence = parser.analyzeFileStrict('a.go', code);
    const nodes = graph([node('Run', { lineRange: [3, 3] })]);
    for (const owner of [undefined, null]) {
      const old = structuredClone(evidence);
      old.structure.functions[0].owner = owner;
      expect(compareFileSymbols(nodes, nodes, old, evidence).missing[0].status).toBe('unknown');
    }
    const trait = parser.analyzeFileStrict('a.rs', 'struct A; impl Trait for A { fn run(&self) {} }');
    expect(compareFileSymbols(graph([node('A.run')]), graph([node('A.run')]), trait, trait)
      .missing[0].status).toBe('unknown');
  });

  it('detects an omitted old method even when total node counts stay the same', () => {
    const result = compare([node('A.keep'), node('A.lost')], [node('A.keep'), node('A.added')],
      'class A { keep() {} lost() {} }', 'class A { keep() {} lost() {} added() {} }');
    expect(result.beforeCount).toBe(result.afterCount);
    expect(result.missing).toEqual([expect.objectContaining({ name: 'A.lost', status: 'still-present' })]);
  });

  it('accepts spelling changes and moved lines for a uniquely identified method', () => {
    const result = compare([node('A.run', { lineRange: [2, 2] })],
      [node('run', { id: 'func:src/a.ts:A::run', lineRange: [6, 6] })],
      'class A {\n run() {}\n}', '\n\n\n\nclass A {\n run() {}\n}');
    expect(result.missing).toEqual([]);
    expect(result.replacements).toEqual([{ oldId: 'function:src/a.ts:A.run', newId: 'func:src/a.ts:A::run' }]);
  });

  it('does not substitute a different class with the same method name', () => {
    const code = 'class A { run() {} }\nclass B { run() {} }';
    const result = compare([node('A.run'), node('B.run')], [node('B.run')], code, code);
    expect(result.missing).toEqual([expect.objectContaining({ name: 'A.run', status: 'still-present' })]);
    expect(compare([node('run')], [], code, code).missing[0].status).toBe('unknown');
  });

  it('uses class containment when graph method names are unqualified', () => {
    const code = 'class A { run() {} }\nclass B { run() {} }';
    const previous = graph([node('A', { id: 'class:src/a.ts:A', type: 'class' }), node('run')]);
    previous.edges.push({ type: 'contains', source: 'class:src/a.ts:A', target: node('run').id });
    const result = compareFileSymbols(previous, graph([previous.nodes[0]]), parse(code), parse(code));
    expect(result.missing[0]).toMatchObject({ name: 'run', status: 'still-present' });
  });

  it('does not let an unchanged generic ID hide a changed or missing class owner', () => {
    const code = 'class A { run() {} }\nclass B { run() {} }';
    const classes = ['A', 'B'].map(name => node(name, { id: `class:src/a.ts:${name}`, type: 'class' }));
    const previous = graph([...classes, node('run')]);
    previous.edges = [{ source: classes[0].id, target: node('run').id, type: 'contains' }];
    for (const edges of [[], [{ source: classes[1].id, target: node('run').id, type: 'contains' }]]) {
      const current = { ...graph([...classes, node('run')]), edges };
      const result = compareFileSymbols(previous, current, parse(code), parse(code));
      expect(result.missing[0]).toMatchObject({ id: node('run').id, status: 'still-present' });
      expect(compareFileSymbols(previous, current, { status: 'unsupported' }, { status: 'unsupported' })
        .missing[0].status).toBe('unknown');
    }
    expect(compareFileSymbols(previous, previous).missing).toEqual([]);
    const ambiguous = graph([...classes, node('run')]);
    expect(compareFileSymbols(ambiguous, ambiguous, parse(code), parse(code)).missing[0].status).toBe('unknown');
  });

  it('accepts a top-level function sharing a name with a method when source locations establish ownership', () => {
    const code = 'function run() {}\nclass A { run() {} }';
    const nodes = [node('A', { type: 'class', id: 'class:src/a.ts:A' }), node('run', { lineRange: [1, 1] })];
    expect(compare(nodes, nodes, code, code).missing).toEqual([]);
  });

  it('verifies generic callables even when neither graph contains class nodes', () => {
    const nodes = [node('run', { lineRange: [1, 1] })];
    expect(compare(nodes, nodes, 'class A { run() {} }', 'class B { run() {} }')
      .missing[0].status).toBe('unknown');
    const opaqueIds = [node('run', { id: 'function:src/a.ts:method.run', lineRange: [1, 1] })];
    expect(compare(opaqueIds, opaqueIds, 'class A { run() {} }', 'class B { run() {} }')
      .missing[0].status).toBe('unknown');
    expect(compare(nodes, [node('run', { lineRange: [2, 2] })],
      'class A { run() {} }', 'class A { run() {} }\nclass B { run() {} }')
      .missing[0].status).toBe('still-present');
    expect(compare(nodes, nodes, 'class A { run() {} }', 'class A { run() {} added() {} }').missing).toEqual([]);
    const unknown = { status: 'unsupported' };
    expect(compareFileSymbols(graph(nodes), graph(nodes), unknown, unknown).missing[0].status).toBe('unknown');
    // Preserving identical current descriptors within one HEAD is a different
    // operation from accepting an old symbol across source revisions.
    expect(compareFileSymbols(graph(nodes), graph(nodes), unknown, unknown, true).missing).toEqual([]);
  });

  it('confirms genuine function, class, and method deletions without restoring them', () => {
    const result = compare([node('gone'), node('Old', { type: 'class' }), node('A.removed')], [],
      'function gone() {} class Old {} class A { removed() {} keep() {} }',
      'class A { keep() {} }');
    expect(result.missing.map(entry => entry.status)).toEqual(['deleted', 'deleted', 'deleted']);
  });

  it.each([
    ['parse error', 'class A {'],
    ['empty extraction', '// everything removed'],
    ['unextracted arrow method', 'class A { run = () => {}; }'],
    ['computed method', 'class A { ["run"]() {} }'],
    ['computed name fragments', 'class A { ["r" + "un"]() {} keep() {} }'],
    ['computed method assignment', 'class A { keep() {} }; A.prototype["r" + "un"] = function() {};'],
    ['computed property-definition call', 'class A { keep() {} }; Object.defineProperty(A.prototype, "r" + "un", { value() {} });'],
    ['computed reflection call', 'class A { keep() {} }; Reflect.defineProperty(A.prototype, "r" + "un", { value() {} });'],
    ['escaped method assignment', String.raw`class A { keep() {} }; A.prototype.r\u0075n = function() {};`],
    ['escaped identifier', String.raw`class A { r\u0075n() {} keep() {} }`],
    ['escaped string method name', String.raw`class A { "r\u0075n"() {} keep() {} }`],
  ])('treats %s as unknown, never deletion', (_label, code) => {
    expect(compare([node('A.run')], [], 'class A { run() {} }', code).missing[0].status).toBe('unknown');
  });

  it('requires valid baseline extraction and rejects unsupported languages', () => {
    for (const evidence of [{ status: 'unsupported' }, parse('class Broken {')]) {
      const result = compareFileSymbols(graph([node('lost')]), graph([]), evidence, parse('function keep() {}'));
      expect(result.missing[0].status).toBe('unknown');
    }
  });

  it('does not confirm deletion when escaped names disappear or strict-parser evidence is outdated', () => {
    const escaped = String.raw`A.r\u0075n`;
    expect(compare([node(escaped)], [], String.raw`class A { r\u0075n() {} }`, 'class A { run() {} keep() {} }')
      .missing[0].status).toBe('unknown');
    const outdated = { ...parse('class A { keep() {} }') };
    delete outdated.symbolEvidence;
    const result = compareFileSymbols(graph([node('A.run')]), graph([]), parse('class A { run() {} }'), outdated);
    expect(result.missing[0].status).toBe('unknown');
  });

  it('cannot use one new node to replace two old nodes with the same source identity', () => {
    const code = 'function f() {}';
    const result = compare([node('f', { id: 'old:one' }), node('f', { id: 'old:two' })],
      [node('f', { id: 'new:one' })], code, code);
    expect(result.missing.map(entry => entry.status)).toEqual(['unknown', 'unknown']);
  });

  it('keeps overloads ambiguous even when a qualified name is available', () => {
    const result = compare([node('A.run')], [],
      'class A { run() {} run(n: number) {} }', 'class A { keep() {} }');
    expect(result.missing[0].status).toBe('unknown');
  });

  it('confirms Python function and method deletions despite container subscript writes and calls', () => {
    const filePath = 'src/a.py';
    const before = parser.analyzeFileStrict(filePath, 'def gone(): pass\nclass A:\n def removed(self): pass\n def keep(self): pass\n');
    const after = parser.analyzeFileStrict(
      filePath,
      'class A:\n def keep(self):\n  d = {}\n  arr = [0]\n  d["fn"] = 1\n  d[k] = 2\n  d[k] += 1\n  arr[0] = 3\n  handlers[k]()\n  callbacks[0]()\n',
    );
    expect(before.status).toBe('succeeded');
    expect(after.status).toBe('succeeded');
    const previous = {
      filePath,
      nodes: [
        node('gone', { filePath, id: `function:${filePath}:gone` }),
        node('A.removed', { filePath, id: `function:${filePath}:A.removed` }),
      ],
      edges: [],
    };
    const result = compareFileSymbols(previous, { filePath, nodes: [], edges: [] }, before, after);
    expect(result.missing.map(entry => entry.status)).toEqual(['deleted', 'deleted']);
  });

  it('confirms JS/TS deletions beside integer literal subscripts while blocking dynamic subscripts', () => {
    const beforeSource = 'function gone() {}\nclass A { removed() {} keep() {} }\n';
    const safeAfter = 'class A { keep() {} }\narr[0] = 1;\narr[(2)] += 1;\nhandlers[0]();\nhandlers[(1)]();\n';
    const safeResult = compare([node('gone'), node('A.removed')], [node('A.keep')], beforeSource, safeAfter);
    expect(safeResult.missing.map(entry => entry.status)).toEqual(['deleted', 'deleted']);

    const afterStringKey = parse('class A { keep() {} }\narr["0"] = 1;\n');
    expect(afterStringKey.symbolEvidence?.effects).toContainEqual(expect.objectContaining({ name: '0', reason: 'Property assignment' }));

    for (const guarded of ['obj[k] = fn;', 'A.prototype[k] = fn;', 'handlers[k]();']) {
      const result = compare([node('A.removed')], [node('A.keep')], beforeSource, `class A { keep() {} }\n${guarded}\n`);
      expect(result.missing[0].status).toBe('unknown');
    }
  });

  it('allows deleting an unrelated top-level Python function despite self.foo = 1 in a class method', () => {
    const filePath = 'src/a.py';
    const before = parser.analyzeFileStrict(filePath, 'def foo(): pass\nclass A:\n def keep(self): pass\n');
    const after = parser.analyzeFileStrict(filePath, 'class A:\n def keep(self):\n  self.foo = 1\n');
    const previous = { filePath, nodes: [node('foo', { filePath, id: `function:${filePath}:foo` })], edges: [] };
    expect(compareFileSymbols(previous, { filePath, nodes: [], edges: [] }, before, after).missing[0].status).toBe('deleted');
  });

  it.each(['sh', 'bash', 'zsh'])('verifies unowned .%s shell functions across preservation, omission, and deletion', extension => {
    const filePath = `scripts/deploy.${extension}`;
    const fnNode = (name, extra = {}) => node(name, { filePath, id: `function:${filePath}:${name}`, ...extra });
    const beforeSource = '#!/usr/bin/env bash\nrun() {\n  echo "run"\n}\nkeep() {\n  echo "keep"\n}\n';
    const shiftedSource = '#!/usr/bin/env bash\n# header comment\nVAR=1\nrun() {\n  echo "run"\n}\nkeep() {\n  echo "keep"\n}\n';
    const deletedRunSource = '#!/usr/bin/env bash\nVAR=1\nkeep() {\n  echo "keep"\n}\n';

    const base = parser.analyzeFileStrict(filePath, beforeSource);
    const shifted = parser.analyzeFileStrict(filePath, shiftedSource);
    const deleted = parser.analyzeFileStrict(filePath, deletedRunSource);
    expect(base.status).toBe('succeeded');
    expect(shifted.status).toBe('succeeded');
    expect(deleted.status).toBe('succeeded');

    // Surviving unowned shell function passes preservation across shifted lines.
    expect(compareFileSymbols(
      { filePath, nodes: [fnNode('keep', { lineRange: [5, 7] })], edges: [] },
      { filePath, nodes: [fnNode('keep', { lineRange: [7, 9] })], edges: [] },
      base,
      shifted,
    ).missing).toEqual([]);

    // Omitting a still-present shell function reports still-present (not deleted).
    expect(compareFileSymbols(
      { filePath, nodes: [fnNode('run'), fnNode('keep')], edges: [] },
      { filePath, nodes: [fnNode('keep')], edges: [] },
      base,
      shifted,
    ).missing).toEqual([expect.objectContaining({ name: 'run', status: 'still-present' })]);

    // Genuine deletion confirms cleanly as deleted.
    expect(compareFileSymbols(
      { filePath, nodes: [fnNode('run'), fnNode('keep')], edges: [] },
      { filePath, nodes: [fnNode('keep')], edges: [] },
      base,
      deleted,
    ).missing).toEqual([expect.objectContaining({ name: 'run', status: 'deleted' })]);
  });
});

describe('Phase 0 symbol preflight and report formatting', () => {
  const tempRoots = [];
  afterEach(() => {
    for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function gitRepo(initialFiles) {
    const root = mkdtempSync(join(tmpdir(), 'ua-preflight-test-'));
    tempRoots.push(root);
    const runGit = args => {
      const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    for (const [rel, content] of Object.entries(initialFiles)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    runGit(['add', '-A']);
    runGit(['commit', '-m', 'base']);
    const baseCommit = runGit(['rev-parse', 'HEAD']);
    return {
      root,
      baseCommit,
      commitChanges(updates) {
        for (const [rel, content] of Object.entries(updates)) {
          const abs = join(root, rel);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content, 'utf8');
        }
        runGit(['add', '-A']);
        runGit(['commit', '-m', 'head']);
        return runGit(['rev-parse', 'HEAD']);
      },
    };
  }

  it('reuses caller parser and classifies Case A and Case B blockers without false positives on owned class methods', async () => {
    const repo = gitRepo({
      'scripts/unowned.ps1': 'function Run-Old { Write-Output 1 }\n',
      'scripts/owned.ps1': 'class Host { [void]Run() {} }\n',
      'src/syntax.ts': 'export function ok() { return 1; }\n',
      'src/empty.ts': 'export function removed() { return 1; }\n',
      'src/vars.py': 'def gone():\n    return 1\n',
      'src/owned_overload.ts': 'export class Box { run() {} run(x: number) {} keep() {} }\n',
      'src/unowned_overload.ts': 'export class Box { run() {} run(x: number) {} }\n',
      'src/owned_deleted_ambig.ts': 'export class Box { run() {} run(x: number) {} keep() {} }\n',
      'src/clean_delete.ts': 'export function gone() {}\nexport function keep() {}\n',
      'src/file_only.ts': 'export const value = 1;\n',
    });

    const headCommit = repo.commitChanges({
      'scripts/unowned.ps1': 'Write-Output 2\n',
      'scripts/owned.ps1': 'class Host { [void]Run() {} }\n# comment\n',
      'src/syntax.ts': 'export function ok() {\n',
      'src/empty.ts': '// everything removed\n',
      'src/vars.py': 'def keep():\n    return vars()\n',
      'src/owned_overload.ts': 'export class Box { run() {} run(x: number) {} keep() { return 2; } }\n',
      'src/unowned_overload.ts': 'export class Box { run() {} run(x: number) {} added() {} }\n',
      'src/owned_deleted_ambig.ts': 'export class Box { keep() {} }\n',
      'src/clean_delete.ts': 'export function keep() {}\n',
      'src/file_only.ts': 'export const value = 2;\n',
    });

    const spy = vi.spyOn(parser, 'analyzeFileStrict');
    const symbolFiles = [
      {
        filePath: 'scripts/unowned.ps1',
        nodes: [{ id: 'function:scripts/unowned.ps1:Run-Old', name: 'Run-Old', type: 'function', filePath: 'scripts/unowned.ps1' }],
        edges: [],
      },
      {
        filePath: 'scripts/owned.ps1',
        nodes: [
          { id: 'class:scripts/owned.ps1:Host', name: 'Host', type: 'class', filePath: 'scripts/owned.ps1' },
          { id: 'function:scripts/owned.ps1:Host.Run', name: 'Host.Run', type: 'function', filePath: 'scripts/owned.ps1' },
        ],
        edges: [{ source: 'class:scripts/owned.ps1:Host', target: 'function:scripts/owned.ps1:Host.Run', type: 'contains' }],
      },
      {
        filePath: 'src/syntax.ts',
        nodes: [{ id: 'function:src/syntax.ts:ok', name: 'ok', type: 'function', filePath: 'src/syntax.ts' }],
        edges: [],
      },
      {
        filePath: 'src/empty.ts',
        nodes: [{ id: 'function:src/empty.ts:removed', name: 'removed', type: 'function', filePath: 'src/empty.ts' }],
        edges: [],
      },
      {
        filePath: 'src/vars.py',
        nodes: [{ id: 'function:src/vars.py:gone', name: 'gone', type: 'function', filePath: 'src/vars.py' }],
        edges: [],
      },
      {
        filePath: 'src/owned_overload.ts',
        nodes: [
          { id: 'class:src/owned_overload.ts:Box', name: 'Box', type: 'class', filePath: 'src/owned_overload.ts' },
          { id: 'function:src/owned_overload.ts:Box.run', name: 'Box.run', type: 'function', filePath: 'src/owned_overload.ts' },
        ],
        edges: [{ source: 'class:src/owned_overload.ts:Box', target: 'function:src/owned_overload.ts:Box.run', type: 'contains' }],
      },
      {
        filePath: 'src/unowned_overload.ts',
        nodes: [{ id: 'function:src/unowned_overload.ts:Box.run', name: 'Box.run', type: 'function', filePath: 'src/unowned_overload.ts' }],
        edges: [],
      },
      {
        filePath: 'src/owned_deleted_ambig.ts',
        nodes: [
          { id: 'class:src/owned_deleted_ambig.ts:Box', name: 'Box', type: 'class', filePath: 'src/owned_deleted_ambig.ts' },
          { id: 'function:src/owned_deleted_ambig.ts:Box.run', name: 'Box.run', type: 'function', filePath: 'src/owned_deleted_ambig.ts' },
        ],
        edges: [{ source: 'class:src/owned_deleted_ambig.ts:Box', target: 'function:src/owned_deleted_ambig.ts:Box.run', type: 'contains' }],
      },
      {
        filePath: 'src/clean_delete.ts',
        nodes: [
          { id: 'function:src/clean_delete.ts:gone', name: 'gone', type: 'function', filePath: 'src/clean_delete.ts' },
          { id: 'function:src/clean_delete.ts:keep', name: 'keep', type: 'function', filePath: 'src/clean_delete.ts' },
        ],
        edges: [],
      },
      {
        filePath: 'src/file_only.ts',
        nodes: [{ id: 'file:src/file_only.ts', name: 'file_only.ts', type: 'file', filePath: 'src/file_only.ts' }],
        edges: [],
      },
    ];

    const blockers = await preflightIncrementalSymbols({
      projectRoot: repo.root,
      baseCommit: repo.baseCommit,
      headCommit,
      symbolFiles,
      parser,
    });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();

    expect(blockers).toEqual([
      {
        filePath: 'scripts/unowned.ps1',
        kind: 'unsupported-or-failed-parse',
        reasons: expect.arrayContaining([expect.stringMatching(/does not support/i)]),
      },
      {
        filePath: 'src/syntax.ts',
        kind: 'unsupported-or-failed-parse',
        reasons: expect.arrayContaining([expect.stringMatching(/parsing failed/i)]),
      },
      {
        filePath: 'src/empty.ts',
        kind: 'blocked-deletion',
        reasons: expect.arrayContaining([expect.stringMatching(/Empty structural extraction/i)]),
      },
      {
        filePath: 'src/vars.py',
        kind: 'blocked-deletion',
        reasons: expect.arrayContaining([expect.stringMatching(/Aliased runtime installer|Compatible source evidence/i)]),
      },
      {
        filePath: 'src/unowned_overload.ts',
        kind: 'unmappable-or-ambiguous-baseline',
        reasons: expect.arrayContaining([expect.stringMatching(/cannot be mapped uniquely/i)]),
      },
      {
        filePath: 'src/owned_deleted_ambig.ts',
        kind: 'unmappable-or-ambiguous-baseline',
        reasons: expect.arrayContaining([expect.stringMatching(/cannot be mapped uniquely/i)]),
      },
    ]);
  });

  it('formats unverified-replaced entries cleanly in formatSymbolReport', () => {
    const output = formatSymbolReport({
      ok: true,
      files: [{
        filePath: 'scripts/setup.ps1',
        beforeCount: 2,
        afterCount: 1,
        beforeSymbolCount: 1,
        afterSymbolCount: 0,
        missing: [{
          id: 'function:scripts/setup.ps1:Run-Setup',
          name: 'Run-Setup',
          status: 'unverified-replaced',
          reason: 'Old symbol cannot be mapped uniquely, or source parsing is unavailable/failed',
        }],
      }],
      unverifiedReplacedFiles: ['scripts/setup.ps1'],
      errors: [],
    });
    expect(output).toContain('unverified-replaced:');
    expect(output).toContain('Explicit unverified replacements allowed: "scripts/setup.ps1"');
    expect(output).toContain('Symbol validation passed');
  });

  it('fails closed on BLOCKED plan, forged preflightBlockers exemptions, and still-present omissions inside approved unverified files', async () => {
    const pyPath = 'src/eval_mod.py';
    const normalPath = 'src/normal.ts';
    const repo = gitRepo({
      [pyPath]: 'class Box:\n    def blocked(self):\n        return 1\ndef still_alive():\n    return 2\n',
      [normalPath]: 'export function keep() { return 1; }\nexport function addedTarget() { return 2; }\n',
    });
    const headCommit = repo.commitChanges({
      [pyPath]: 'class Box:\n    pass\nsetattr(Box, "bl" + "ocked", lambda self: None)\ndef still_alive():\n    return 2\n',
      [normalPath]: 'export function keep() { return 1; }\nexport function addedTarget() { return 3; }\nexport function extra() { return 4; }\n',
    });

    const uaDir = join(repo.root, '.ua');
    const intermediateDir = join(uaDir, 'intermediate');
    mkdirSync(intermediateDir, { recursive: true });

    const baseline = {
      version: 1,
      baseCommit: repo.baseCommit,
      headCommit,
      files: [
        {
          filePath: pyPath,
          nodes: [
            { id: `file:${pyPath}`, name: 'eval_mod.py', type: 'file', filePath: pyPath },
            { id: `class:${pyPath}:Box`, name: 'Box', type: 'class', filePath: pyPath },
            { id: `function:${pyPath}:Box.blocked`, name: 'Box.blocked', type: 'function', filePath: pyPath },
            { id: `function:${pyPath}:still_alive`, name: 'still_alive', type: 'function', filePath: pyPath },
          ],
          edges: [{ source: `class:${pyPath}:Box`, target: `function:${pyPath}:Box.blocked`, type: 'contains' }],
        },
        {
          filePath: normalPath,
          nodes: [
            { id: `file:${normalPath}`, name: 'normal.ts', type: 'file', filePath: normalPath },
            { id: `function:${normalPath}:keep`, name: 'keep', type: 'function', filePath: normalPath },
            { id: `function:${normalPath}:addedTarget`, name: 'addedTarget', type: 'function', filePath: normalPath },
          ],
          edges: [],
        },
      ],
    };
    writeFileSync(join(intermediateDir, 'incremental-symbol-baseline.json'), JSON.stringify(baseline), 'utf8');

    const assembledGraph = {
      nodes: [
        { id: `file:${pyPath}`, name: 'eval_mod.py', type: 'file', filePath: pyPath },
        { id: `class:${pyPath}:Box`, name: 'Box', type: 'class', filePath: pyPath },
        { id: `file:${normalPath}`, name: 'normal.ts', type: 'file', filePath: normalPath },
        { id: `function:${normalPath}:keep`, name: 'keep', type: 'function', filePath: normalPath },
        { id: `function:${normalPath}:addedTarget`, name: 'addedTarget', type: 'function', filePath: normalPath },
      ],
      edges: [],
    };

    // 1. BLOCKED plan must fail closed immediately.
    writeFileSync(join(intermediateDir, 'incremental-plan.json'), JSON.stringify({
      baseCommit: repo.baseCommit,
      headCommit,
      action: 'BLOCKED',
      plannedAction: 'PARTIAL_UPDATE',
      filesToReanalyze: [normalPath, pyPath],
      deletedFiles: [],
      preflightBlockers: [{ filePath: pyPath, kind: 'blocked-deletion', reasons: ['setattr'] }],
      unverifiedReplacements: { baseCommit: repo.baseCommit, headCommit, files: [] },
    }), 'utf8');
    const blockedReport = await validateIncrementalSymbols(repo.root, { graph: assembledGraph, intermediateDir });
    expect(blockedReport.ok).toBe(false);
    expect(blockedReport.errors).toContainEqual(expect.stringMatching(/BLOCKED/i));

    // 2. Approved --allow-unverified-files file omitting a still-present symbol fails validation with status 'still-present'.
    writeFileSync(join(intermediateDir, 'incremental-plan.json'), JSON.stringify({
      baseCommit: repo.baseCommit,
      headCommit,
      action: 'PARTIAL_UPDATE',
      filesToReanalyze: [normalPath, pyPath],
      deletedFiles: [],
      preflightBlockers: [{ filePath: pyPath, kind: 'blocked-deletion', reasons: ['setattr'] }],
      unverifiedReplacements: { baseCommit: repo.baseCommit, headCommit, files: [pyPath] },
    }), 'utf8');
    const stillPresentReport = await validateIncrementalSymbols(repo.root, { graph: assembledGraph, intermediateDir });
    expect(stillPresentReport.ok).toBe(false);
    expect(stillPresentReport.unresolvedFiles).toEqual([pyPath]);
    expect(stillPresentReport.files.find(f => f.filePath === pyPath).missing).toEqual([
      expect.objectContaining({ name: 'Box.blocked', status: 'unverified-replaced' }),
      expect.objectContaining({ name: 'still_alive', status: 'still-present' }),
    ]);

    // 3. Forged normalPath in BOTH preflightBlockers and unverifiedReplacements.files fails closed (N-6).
    const forgedGraph = {
      ...assembledGraph,
      nodes: [
        ...assembledGraph.nodes,
        { id: `function:${pyPath}:still_alive`, name: 'still_alive', type: 'function', filePath: pyPath },
      ],
    };
    writeFileSync(join(intermediateDir, 'incremental-plan.json'), JSON.stringify({
      baseCommit: repo.baseCommit,
      headCommit,
      action: 'PARTIAL_UPDATE',
      filesToReanalyze: [normalPath, pyPath],
      deletedFiles: [],
      preflightBlockers: [
        { filePath: pyPath, kind: 'blocked-deletion', reasons: ['setattr'] },
        { filePath: normalPath, kind: 'blocked-deletion', reasons: ['forged'] },
      ],
      unverifiedReplacements: { baseCommit: repo.baseCommit, headCommit, files: [normalPath, pyPath] },
    }), 'utf8');
    const forgedReport = await validateIncrementalSymbols(repo.root, { graph: forgedGraph, intermediateDir });
    expect(forgedReport.ok).toBe(false);
    expect(forgedReport.unverifiedReplacedFiles).toEqual([pyPath]);
    expect(forgedReport.errors).toContainEqual(expect.stringContaining(normalPath));
  });
});
