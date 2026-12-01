import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "node:module";
import { ShellExtractor } from "../shell-extractor.js";
import { TreeSitterPlugin } from "../../tree-sitter-plugin.js";
import { shellConfig } from "../../../languages/configs/shell.js";
import { builtinLanguageConfigs } from "../../../languages/configs/index.js";
import { PluginRegistry } from "../../registry.js";
import { registerAllParsers } from "../../parsers/index.js";
import { extractFileFingerprint, compareFingerprints } from "../../../fingerprint.js";

const require = createRequire(import.meta.url);

let Parser: any;
let Language: any;
let bashLang: any;

beforeAll(async () => {
  const mod = await import("web-tree-sitter");
  Parser = mod.Parser;
  Language = mod.Language;
  await Parser.init();
  const wasmPath = require.resolve("tree-sitter-bash/tree-sitter-bash.wasm");
  bashLang = await Language.load(wasmPath);
});

function parse(code: string) {
  const parser = new Parser();
  parser.setLanguage(bashLang);
  const tree = parser.parse(code);
  return { tree, parser, root: tree.rootNode };
}

describe("ShellExtractor", () => {
  const extractor = new ShellExtractor();

  it("has correct languageIds", () => {
    expect(extractor.languageIds).toEqual(["shell"]);
  });

  describe("extractStructure - functions", () => {
    it("extracts foo(), function bar, and function baz() definitions", () => {
      const { tree, parser, root } = parse(`#!/usr/bin/env bash
foo() {
  echo "foo"
}

function bar {
  echo "bar"
}

function baz() {
  echo "baz"
}
`);
      try {
        const result = extractor.extractStructure(root);

        expect(result.functions).toEqual([
          { name: "foo", lineRange: [2, 4], params: [] },
          { name: "bar", lineRange: [6, 8], params: [] },
          { name: "baz", lineRange: [10, 12], params: [] },
        ]);
        expect(result.classes).toEqual([]);
        expect(result.exports).toEqual([]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("extracts functions inside top-level if/for/case blocks while skipping nested functions", () => {
      const { tree, parser, root } = parse(`if [ -n "$OS" ]; then
  cond_fn() {
    echo "cond"
  }
fi

for x in a b; do
  loop_fn() {
    echo "$x"
  }
done

case "$1" in
  start)
    case_fn() {
      echo "start"
    }
    ;;
esac

outer() {
  inner() {
    echo "nested"
  }
  inner
}
`);
      try {
        const result = extractor.extractStructure(root);

        expect(result.functions.map((f) => f.name)).toEqual([
          "cond_fn",
          "loop_fn",
          "case_fn",
          "outer",
        ]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("ignores function-like syntax inside heredocs, comments, and strings", () => {
      const { tree, parser, root } = parse(`# fake_comment() { echo no; }
LABEL="fake_string() { echo no; }"
cat <<'EOF'
fake_heredoc() {
  echo no
}
EOF

real_fn() {
  echo "yes"
}
`);
      try {
        const result = extractor.extractStructure(root);

        expect(result.functions).toEqual([
          { name: "real_fn", lineRange: [9, 11], params: [] },
        ]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("extracts special valid shell function names (hyphens, colons, underscores)", () => {
      const { tree, parser, root } = parse(`my-cmd() {
  echo dash
}
ns:run() {
  echo colon
}
_helper_1() {
  echo under
}
`);
      try {
        const result = extractor.extractStructure(root);
        expect(result.functions.map((f) => f.name)).toEqual([
          "my-cmd",
          "ns:run",
          "_helper_1",
        ]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });
  });

  describe("extractStructure - source imports", () => {
    it("extracts source and dot commands and strips static matching quotes", () => {
      const { tree, parser, root } = parse(`source ./lib/utils.sh
source "./lib/double.sh"
source './lib/single.sh'
. ./lib/dot.sh
. "$DIR/dynamic.sh"
source $OTHER
`);
      try {
        const result = extractor.extractStructure(root);

        expect(result.imports).toEqual([
          { source: "./lib/utils.sh", specifiers: [], lineNumber: 1 },
          { source: "./lib/double.sh", specifiers: [], lineNumber: 2 },
          { source: "./lib/single.sh", specifiers: [], lineNumber: 3 },
          { source: "./lib/dot.sh", specifiers: [], lineNumber: 4 },
          { source: '"$DIR/dynamic.sh"', specifiers: [], lineNumber: 5 },
          { source: "$OTHER", specifiers: [], lineNumber: 6 },
        ]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });
  });

  describe("extractCallGraph", () => {
    it("extracts command invocations inside functions while skipping logging/control builtins and top-level calls", () => {
      const { tree, parser, root } = parse(`top_level_call

setup() {
  echo "starting setup"
  source ./env.sh
  . ./helpers.sh
  prepare_dirs
  printf "%s\\n" "done"
  return 0
}

main() {
  setup
  run_build --release
}
`);
      try {
        const calls = extractor.extractCallGraph(root);

        expect(calls).toEqual([
          { caller: "setup", callee: "prepare_dirs", lineNumber: 7 },
          { caller: "main", callee: "setup", lineNumber: 13 },
          { caller: "main", callee: "run_build", lineNumber: 14 },
        ]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });
  });

  describe("TreeSitterPlugin & precedence integration", () => {
    it("loads tree-sitter-bash via shellConfig and analyzes .sh/.bash/.zsh files", async () => {
      const plugin = new TreeSitterPlugin([shellConfig]);
      await plugin.init();

      for (const filePath of ["deploy.sh", "setup.bash", "init.zsh"]) {
        const full = plugin.analyzeFileFull(
          filePath,
          `source "./common.sh"\nrun() {\n  helper\n}\n`,
        );
        expect(full.structure.functions).toEqual([
          { name: "run", lineRange: [2, 4], params: [] },
        ]);
        expect(full.structure.imports).toEqual([
          { source: "./common.sh", specifiers: [], lineNumber: 1 },
        ]);
        expect(full.callGraph).toEqual([
          { caller: "run", callee: "helper", lineNumber: 3 },
        ]);
      }
    });

    it("keeps TreeSitterPlugin as the handler for shell when registerAllParsers runs afterward", async () => {
      const tsPlugin = new TreeSitterPlugin(
        builtinLanguageConfigs.filter((c) => c.treeSitter),
      );
      await tsPlugin.init();

      const registry = new PluginRegistry();
      registry.register(tsPlugin);
      registerAllParsers(registry);

      expect(registry.getPluginForLanguage("shell")).toBe(tsPlugin);
      expect(registry.getPluginForFile("scripts/deploy.sh")).toBe(tsPlugin);
      expect(registry.getPluginForFile("scripts/deploy.bash")).toBe(tsPlugin);
      expect(registry.getPluginForFile("scripts/deploy.zsh")).toBe(tsPlugin);
      expect(registry.getPluginForLanguage("jenkinsfile")?.name).toBe("shell-parser");
    });

    it("classifies comment-only and internal log-only .sh edits as COSMETIC while structural edits stay STRUCTURAL", async () => {
      const tsConfigs = builtinLanguageConfigs.filter((c) => c.treeSitter);
      const tsPlugin = new TreeSitterPlugin(tsConfigs);
      await tsPlugin.init();
      const registry = new PluginRegistry();
      registry.register(tsPlugin);
      registerAllParsers(registry);

      const base = `#!/usr/bin/env bash
source ./lib.sh

deploy() {
  echo "starting deploy"
  run_step
}
`;
      const commentEdit = `#!/usr/bin/env bash
# updated documentation comment
source ./lib.sh

deploy() {
  echo "starting deploy"
  run_step
}
`;
      const logEdit = `#!/usr/bin/env bash
source ./lib.sh

deploy() {
  echo "deploying release build"
  run_step
}
`;
      const addedFunc = `#!/usr/bin/env bash
source ./lib.sh

deploy() {
  echo "starting deploy"
  run_step
}

rollback() {
  echo "rolling back"
}
`;

      const fp = (content: string) =>
        extractFileFingerprint("scripts/deploy.sh", content, registry.analyzeFile("scripts/deploy.sh", content)!);

      const baseFp = fp(base);
      expect(compareFingerprints(baseFp, fp(commentEdit)).changeLevel).toBe("COSMETIC");
      expect(compareFingerprints(baseFp, fp(logEdit)).changeLevel).toBe("COSMETIC");
      expect(compareFingerprints(baseFp, fp(addedFunc)).changeLevel).toBe("STRUCTURAL");
    });
  });
});
