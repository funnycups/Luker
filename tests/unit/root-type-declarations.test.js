import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT_INDEX_DTS = path.join(REPO_ROOT, 'index.d.ts');
const ROOT_TYPE_ROOTS = [
    path.join(REPO_ROOT, 'node_modules', '@types'),
    path.join(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')), '@types'),
];

describe('root TypeScript ambient declarations', () => {
    test('index.d.ts type-checks cleanly with zero TypeScript diagnostics', () => {
        const program = ts.createProgram([ROOT_INDEX_DTS], {
            noEmit: true,
            typeRoots: [...new Set(ROOT_TYPE_ROOTS)].filter(dir => fs.existsSync(dir)),
        });
        const diagnostics = ts.getPreEmitDiagnostics(program).map((diag) => {
            const message = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
            if (diag.file && typeof diag.start === 'number') {
                const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
                const relFile = path.relative(REPO_ROOT, diag.file.fileName);
                return `${relFile}:${line + 1}:${character + 1} - TS${diag.code}: ${message}`;
            }
            return `TS${diag.code}: ${message}`;
        });

        expect(diagnostics).toEqual([]);
    });
});
