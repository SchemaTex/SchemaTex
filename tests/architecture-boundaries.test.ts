import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = resolve("src/diagrams");

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = resolve(dir, entry.name);
    if (entry.isDirectory()) yield* sources(file);
    else if (entry.name.endsWith(".ts")) yield file;
  }
}

it("keeps imports, type references and re-exports inside each diagram's boundary", () => {
  const violations: string[] = [];
  for (const file of sources(root)) {
    const owner = relative(root, file).split(sep)[0];
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
        : ts.isExternalModuleReference(node) ? node.expression
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")) ? node.arguments[0]
        : undefined;
      if (spec && ts.isStringLiteralLike(spec)) {
        const id = spec.text.replace(/^@schematex\//, "src/").replace(/^schematex\//, "src/diagrams/");
        const path = resolve(id.startsWith(".") ? dirname(file) : process.cwd(), id);
        const [target, child] = relative(root, path).split(sep);
        if (target !== ".." && target !== owner && (child || !target.endsWith(".ts"))) {
          violations.push(`${relative(root, file)} → ${spec.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(violations).toEqual([]);
});
