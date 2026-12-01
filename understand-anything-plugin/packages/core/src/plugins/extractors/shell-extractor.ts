import type { StructuralAnalysis, CallGraphEntry } from "../../types.js";
import type { LanguageExtractor, TreeSitterNode } from "./types.js";

const IMPORT_COMMANDS = new Set(["source", "."]);

const SKIP_CALL_COMMANDS = new Set([
  "source",
  ".",
  "echo",
  "printf",
  "return",
  "exit",
  "true",
  "false",
  ":",
  "break",
  "continue",
  "shift",
]);

function firstArgumentNode(commandNode: TreeSitterNode): TreeSitterNode | null {
  for (let i = 0; i < commandNode.childCount; i++) {
    if (commandNode.fieldNameForChild(i) === "argument") {
      return commandNode.child(i);
    }
  }
  return null;
}

function staticCommandName(commandNode: TreeSitterNode): string | null {
  const nameNode = commandNode.childForFieldName("name");
  if (!nameNode) return null;
  if (nameNode.namedChildCount === 1 && nameNode.namedChildren[0]?.type === "word") {
    return nameNode.namedChildren[0].text;
  }
  return null;
}

function extractSourceTarget(argNode: TreeSitterNode | null): string | null {
  if (!argNode) return null;
  const text = argNode.text;

  if (argNode.type === "raw_string") {
    const unquoted = text.length >= 2 && text.startsWith("'") && text.endsWith("'")
      ? text.slice(1, -1)
      : text;
    return unquoted.length > 0 ? unquoted : null;
  }

  if (argNode.type === "string") {
    const isStatic = argNode.namedChildren.every((child) => child.type === "string_content");
    if (isStatic && text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
      const unquoted = text.slice(1, -1);
      return unquoted.length > 0 ? unquoted : null;
    }
    return text.length > 0 ? text : null;
  }

  return text.length > 0 ? text : null;
}

/**
 * Shell script extractor for tree-sitter-bash ASTs (.sh, .bash, .zsh).
 *
 * Extracts file-scope `function_definition` declarations (including inside
 * top-level control-flow blocks, while skipping nested function definitions
 * inside other function bodies so scopes match symbol-scopes) and `source`/`.`
 * file inclusions.
 */
export class ShellExtractor implements LanguageExtractor {
  readonly languageIds = ["shell"];

  extractStructure(rootNode: TreeSitterNode): StructuralAnalysis {
    const functions: StructuralAnalysis["functions"] = [];
    const classes: StructuralAnalysis["classes"] = [];
    const imports: StructuralAnalysis["imports"] = [];
    const exports: StructuralAnalysis["exports"] = [];

    const walk = (node: TreeSitterNode, inFunction: boolean): void => {
      let insideFunction = inFunction;

      if (node.type === "function_definition") {
        if (!inFunction) {
          const nameNode = node.childForFieldName("name");
          if (nameNode) {
            functions.push({
              name: nameNode.text,
              lineRange: [node.startPosition.row + 1, node.endPosition.row + 1],
              params: [],
            });
          }
        }
        insideFunction = true;
      } else if (node.type === "command") {
        const cmdName = staticCommandName(node);
        if (cmdName && IMPORT_COMMANDS.has(cmdName)) {
          const source = extractSourceTarget(firstArgumentNode(node));
          if (source) {
            imports.push({
              source,
              specifiers: [],
              lineNumber: node.startPosition.row + 1,
            });
          }
        }
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) walk(child, insideFunction);
      }
    };

    walk(rootNode, false);

    return { functions, classes, imports, exports };
  }

  extractCallGraph(rootNode: TreeSitterNode): CallGraphEntry[] {
    const entries: CallGraphEntry[] = [];
    const functionStack: string[] = [];

    const walk = (node: TreeSitterNode): void => {
      let pushedName = false;

      if (node.type === "function_definition") {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          functionStack.push(nameNode.text);
          pushedName = true;
        }
      } else if (node.type === "command" && functionStack.length > 0) {
        const callee = staticCommandName(node);
        if (callee && !SKIP_CALL_COMMANDS.has(callee)) {
          entries.push({
            caller: functionStack[functionStack.length - 1],
            callee,
            lineNumber: node.startPosition.row + 1,
          });
        }
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) walk(child);
      }

      if (pushedName) {
        functionStack.pop();
      }
    };

    walk(rootNode);

    return entries;
  }
}
