// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Dynamically derives the full named export surface of `public/script.js` via
// `acorn` so ESM tests that mock `public/script.js` never drift when exports
// are added or removed.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const acorn = require("acorn");

function collectPatternNames(node, out) {
  if (!node) return;
  if (node.type === "Identifier") {
    out.add(node.name);
    return;
  }
  if (node.type === "ObjectPattern") {
    for (const prop of node.properties) {
      collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
    }
    return;
  }
  if (node.type === "ArrayPattern") {
    for (const elem of node.elements) {
      collectPatternNames(elem, out);
    }
    return;
  }
  if (node.type === "AssignmentPattern") {
    collectPatternNames(node.left, out);
    return;
  }
  if (node.type === "RestElement") {
    collectPatternNames(node.argument, out);
  }
}

function readScriptExportNames() {
  const scriptPath = fileURLToPath(new URL("../../../public/script.js", import.meta.url));
  const source = readFileSync(scriptPath, "utf8");
  const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const names = new Set();

  for (const stmt of ast.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (stmt.declaration) {
      if (stmt.declaration.id?.name) {
        names.add(stmt.declaration.id.name);
      } else if (Array.isArray(stmt.declaration.declarations)) {
        for (const decl of stmt.declaration.declarations) {
          collectPatternNames(decl.id, names);
        }
      }
    }
    if (Array.isArray(stmt.specifiers)) {
      for (const spec of stmt.specifiers) {
        if (spec.exported?.name) {
          names.add(spec.exported.name);
        }
      }
    }
  }

  return Object.freeze([...names].sort());
}

export const SCRIPT_EXPORT_NAMES = readScriptExportNames();
