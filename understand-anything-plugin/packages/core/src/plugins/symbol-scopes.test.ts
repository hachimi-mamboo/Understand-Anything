import { beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { Language, Parser } from "web-tree-sitter";
import { buildSymbolScopes, type SymbolScope } from "./symbol-scopes.js";
import type { TreeSitterNode as Node } from "./extractors/types.js";

const require = createRequire(import.meta.url);
let language: Language;
let pythonLanguage: Language;
let bashLanguage: Language;
beforeAll(async () => {
  await Parser.init();
  language = await Language.load(require.resolve("tree-sitter-typescript/tree-sitter-typescript.wasm"));
  pythonLanguage = await Language.load(require.resolve("tree-sitter-python/tree-sitter-python.wasm"));
  bashLanguage = await Language.load(require.resolve("tree-sitter-bash/tree-sitter-bash.wasm"));
});
function inspectWith(lang: Language, langId: string, code: string, check: (nodes: Node[], scopes: ReturnType<typeof buildSymbolScopes>) => void) {
  const parser = new Parser(); parser.setLanguage(lang);
  const tree = parser.parse(code)!;
  try {
    expect(tree.rootNode.hasError).toBe(false);
    const nodes: Node[] = [];
    const visit = (node: Node) => { nodes.push(node); node.namedChildren.forEach(visit); };
    visit(tree.rootNode);
    check(nodes, buildSymbolScopes(tree.rootNode, langId));
  } finally { tree.delete(); parser.delete(); }
}
const inspect = (code: string, check: (nodes: Node[], scopes: ReturnType<typeof buildSymbolScopes>) => void) =>
  inspectWith(language, "typescript", code, check);
const inspectPython = (code: string, check: (nodes: Node[], scopes: ReturnType<typeof buildSymbolScopes>) => void) =>
  inspectWith(pythonLanguage, "python", code, check);
const inspectBash = (code: string, check: (nodes: Node[], scopes: ReturnType<typeof buildSymbolScopes>) => void) =>
  inspectWith(bashLanguage, "shell", code, check);
const owner = (name: string): SymbolScope => ({ kind: "class", name });
const local = expect.objectContaining({ kind: "local" });
const unknown = { kind: "unknown" };

describe("source scope composition", () => {
  it.each(["A", "B", ""])('keeps expression-internal name "%s" inside its class', internal => {
    inspect(`class B {} const C = class ${internal} { run() {} }; Object.defineProperty(B.prototype, "run", {});`, (nodes, scopes) => {
      const method = nodes.find(node => node.type === "method_definition")!;
      expect(scopes.declaration(method)).toEqual(owner("C"));
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "B" && node.parent?.type === "member_expression")!;
      expect(scopes.reference(receiver, "B")).toEqual(owner("B"));
      if (internal) expect(scopes.reference(method, internal)).toEqual(owner("C"));
    });
  });
  const contexts = [
    { label: "declaration", wrap: (body: string) => `class B { ${body} }` },
    { label: "expression", wrap: (body: string) => `const B = class { ${body} };` },
    { label: "named expression", wrap: (body: string) => `const B = class Named { ${body} };` },
    { label: "wrapped expression", wrap: (body: string) => `const B = wrap(class Named { ${body} });` },
  ];
  it.each(contexts)("separates nested class fields inside $label", ({ wrap }) => {
    for (const inner of ["class", "class A", "class B"]) for (const field of ["Nested", "static Nested"]) {
      inspect(wrap(`${field} = ${inner} { run() {} };`), (nodes, scopes) => {
        expect(scopes.declaration(nodes.find(node => node.type === "method_definition")!)).toEqual(local);
      });
    }
  });
  it.each([
    ["consume(class A { run() {} });", local],
    ["(class A { run() {} });", local],
    ["function f() { const B = class A { run() {} }; }", local],
    ["const B = wrap(class A { run() {} });", unknown],
    ["target.B = class A { run() {} };", unknown],
    ["const B = (class A { run() {} });", owner("B")],
    ["B = class A { run() {} };", owner("B")],
  ])("models the value region for %s", (code, expected) => {
    inspect(code as string, (nodes, scopes) => {
      expect(scopes.declaration(nodes.find(node => node.type === "method_definition")!)).toEqual(expected);
    });
  });
  it("resolves local classes without requiring a graph extractor inventory", () => {
    inspect('function f() { class B {}; Object.defineProperty(B.prototype, "run", {}); }', (nodes, scopes) => {
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "B" && node.parent?.type === "member_expression")!;
      expect(scopes.reference(receiver, "B")).toEqual(local);
    });
  });
  it.each(["let A; A = class B { run() {} };", "A = class B { run() {} }; let A;"])("indexes assignment bindings independently of declaration order: %s", body => {
    inspect(`class A {} function f() { ${body} }`, (nodes, scopes) => {
      expect(scopes.declaration(nodes.find(node => node.type === "method_definition")!)).toEqual(local);
    });
  });
  it.each(["class B {} B = A;", "B = A; class B {}", "function f(B) { USE }"])("does not invent a known owner for shadowed or reassigned references: %s", template => {
    const use = 'Object.defineProperty(B.prototype, "run", {});';
    inspect(template.includes("USE") ? template.replace("USE", use) : template + use, (nodes, scopes) => {
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "B" && node.parent?.type === "member_expression")!;
      expect(scopes.reference(receiver, "B")).toEqual(unknown);
    });
  });

  it.each([
    'class A:\n  def m(self):\n    self.run = 1',
    'class A:\n  def m(self: "A"):\n    self.run = 1',
    'class A:\n  def m(\n    # leading comment\n    self, x: int\n  ):\n    self.run = 1',
    'class A:\n  async def m(self):\n    self.run = 1',
    'class A:\n  @override\n  def m(self):\n    self.run = 1',
    'class A:\n  @lru_cache\n  def m(self):\n    self.run = 1',
    'class A:\n  @retry()\n  def m(self):\n    self.run = 1',
  ])("resolves Python instance method self to enclosing class: %s", code => {
    inspectPython(code, (nodes, scopes) => {
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "self" && node.parent?.type === "attribute")!;
      expect(scopes.reference(receiver, "self")).toEqual(owner("A"));
    });
  });

  it("resolves Python instance method self inside a local class to that local class", () => {
    inspectPython("def f():\n  class A:\n    def m(self):\n      self.run = 1", (nodes, scopes) => {
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "self" && node.parent?.type === "attribute")!;
      expect(scopes.reference(receiver, "self")).toEqual(local);
    });
  });

  it.each([
    ["@staticmethod", "class A:\n  @staticmethod\n  def m(self):\n    self.run = 1"],
    ["@pkg.staticmethod", "class A:\n  @pkg.staticmethod\n  def m(self):\n    self.run = 1"],
    ["@(staticmethod)", "class A:\n  @(staticmethod)\n  def m(self):\n    self.run = 1"],
    ["top-level function", "def f(self):\n  self.run = 1"],
    ["nested function", "class A:\n  def m(self):\n    def inner(self):\n      self.run = 1"],
    ["default self", "class A:\n  def m(self=None):\n    self.run = 1"],
    ["typed default self", 'class A:\n  def m(self: "A" = None):\n    self.run = 1'],
    ["splat self", "class A:\n  def m(*self):\n    self.run = 1"],
    ["typed splat self", 'class A:\n  def m(*self: "A"):\n    self.run = 1'],
    ["kwarg splat self", "class A:\n  def m(**self):\n    self.run = 1"],
    ["non-first self", "class A:\n  def m(first, self):\n    self.run = 1"],
    ["reassigned self", "class A:\n  def m(self):\n    self = other\n    self.run = 1"],
    ["for-loop self", "class A:\n  def m(self):\n    for self in items:\n      self.run = 1"],
    ["with-as self", "class A:\n  def m(self):\n    with ctx() as self:\n      self.run = 1"],
    ["walrus self", "class A:\n  def m(self):\n    if (self := other):\n      self.run = 1"],
    ["nonlocal self in outer method", "class A:\n  def m(self):\n    def inner():\n      nonlocal self\n      self = other\n    self.run = 1"],
    ["nonlocal self inside inner function", "class A:\n  def m(self):\n    def inner():\n      nonlocal self\n      self = other\n      self.run = 1"],
    ["nonlocal self through nested local class", "class A:\n  def m(self):\n    class Local:\n      def inner(this):\n        nonlocal self\n        self = other\n    self.run = 1"],
  ])("keeps Python self as unknown for %s", (_label, code) => {
    inspectPython(code, (nodes, scopes) => {
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "self" && node.parent?.type === "attribute")!;
      expect(scopes.reference(receiver, "self")).toEqual(unknown);
    });
  });

  it("still binds non-self parameters to unknown in Python instance methods", () => {
    inspectPython('class B:\n  pass\nclass A:\n  def m(self, B):\n    setattr(B, "run", None)', (nodes, scopes) => {
      const ref = nodes.find(node => node.type === "identifier" && node.text === "B" && node.parent?.type === "argument_list")!;
      expect(scopes.reference(ref, "B")).toEqual(unknown);
    });
  });

  it("does not treat Python subscript writes as reassignments of self or class bindings", () => {
    inspectPython("class A:\n  def m(self):\n    self[0] = 1\n    self.run = 1", (nodes, scopes) => {
      const receiver = nodes.find(node => node.type === "identifier" && node.text === "self" && node.parent?.type === "attribute")!;
      expect(scopes.reference(receiver, "self")).toEqual(owner("A"));
    });
    inspectPython('class A:\n  pass\nA[k] = 1\nsetattr(A, "run", None)', (nodes, scopes) => {
      const ref = nodes.find(node => node.type === "identifier" && node.text === "A" && node.parent?.type === "argument_list")!;
      expect(scopes.reference(ref, "A")).toEqual(owner("A"));
    });
  });

  it("assigns file scope to top-level and control-flow shell functions and local scope to nested functions", () => {
    inspectBash(`if [ -n "$X" ]; then
  cond_fn() {
    echo ok
  }
fi
outer() {
  inner() {
    echo nested
  }
}`, (nodes, scopes) => {
      const fns = nodes.filter(node => node.type === "function_definition");
      expect(fns).toHaveLength(3);
      expect(scopes.declaration(fns[0])).toEqual({ kind: "file" });
      expect(scopes.declaration(fns[1])).toEqual({ kind: "file" });
      expect(scopes.declaration(fns[2])).toEqual(local);
    });
  });
});
