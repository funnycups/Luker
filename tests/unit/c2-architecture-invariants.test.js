import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from '@jest/globals';
import { parse } from 'acorn';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

const CHATS_LEAF_FEATURE_MODULES = [
    'atomic-branch-convert.js',
    'atomic-delete-rename.js',
    'mutations.js',
    'operations.js',
    'read.js',
    'state.js',
];

const CHARACTERS_NEW_SUBMODULES = [
    'common.js',
    'delete.js',
    'mutations.js',
    'read.js',
    'rename.js',
    'state-service.js',
];

const CHARACTERS_ALLOWED_NEW_MODULE_DEPS = {
    'common.js': [],
    'read.js': ['common.js'],
    'state-service.js': ['common.js'],
    'delete.js': ['common.js'],
    'mutations.js': ['common.js', 'read.js'],
    'rename.js': ['common.js', 'read.js'],
};

function collectJsFiles(dir) {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectJsFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            files.push(fullPath);
        }
    }
    return files.sort();
}

function walkAst(node, visit) {
    if (!node || typeof node !== 'object') {
        return;
    }
    visit(node);
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
            for (const item of value) {
                if (item && typeof item === 'object' && typeof item.type === 'string') {
                    walkAst(item, visit);
                }
            }
        } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            walkAst(value, visit);
        }
    }
}

function resolveRelativeTarget(fromFile, specifier) {
    if (!specifier.startsWith('.')) {
        return null;
    }
    const cleanSpec = specifier.split('?')[0].split('#')[0];
    const resolved = path.resolve(path.dirname(fromFile), cleanSpec);
    const candidates = [
        resolved,
        `${resolved}.js`,
        path.join(resolved, 'index.js'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

function buildImportGraphs(rootDir) {
    const files = collectJsFiles(rootDir);
    const fileSet = new Set(files);
    const staticGraph = new Map();
    const allGraph = new Map();

    for (const file of files) {
        const source = fs.readFileSync(file, 'utf8');
        const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
        const staticEdges = new Set();
        const allEdges = new Set();

        walkAst(ast, (node) => {
            if (
                node.type === 'ImportDeclaration'
                || node.type === 'ExportAllDeclaration'
                || (node.type === 'ExportNamedDeclaration' && node.source)
            ) {
                const target = resolveRelativeTarget(file, node.source.value);
                if (target && fileSet.has(target)) {
                    staticEdges.add(target);
                    allEdges.add(target);
                }
            } else if (
                node.type === 'ImportExpression'
                && node.source?.type === 'Literal'
                && typeof node.source.value === 'string'
            ) {
                const target = resolveRelativeTarget(file, node.source.value);
                if (target && fileSet.has(target)) {
                    allEdges.add(target);
                }
            }
        });

        staticGraph.set(file, [...staticEdges].sort());
        allGraph.set(file, [...allEdges].sort());
    }

    return { staticGraph, allGraph };
}

function findSccs(graph) {
    let nextIndex = 0;
    const indices = new Map();
    const lowlinks = new Map();
    const onStack = new Set();
    const stack = [];
    const sccs = [];

    function strongConnect(node) {
        indices.set(node, nextIndex);
        lowlinks.set(node, nextIndex);
        nextIndex += 1;
        stack.push(node);
        onStack.add(node);

        for (const neighbor of graph.get(node) ?? []) {
            if (!indices.has(neighbor)) {
                strongConnect(neighbor);
                lowlinks.set(node, Math.min(lowlinks.get(node), lowlinks.get(neighbor)));
            } else if (onStack.has(neighbor)) {
                lowlinks.set(node, Math.min(lowlinks.get(node), indices.get(neighbor)));
            }
        }

        if (lowlinks.get(node) === indices.get(node)) {
            const component = [];
            while (true) {
                const member = stack.pop();
                onStack.delete(member);
                component.push(member);
                if (member === node) {
                    break;
                }
            }
            const hasSelfLoop = component.length === 1 && (graph.get(node) ?? []).includes(node);
            if (component.length > 1 || hasSelfLoop) {
                sccs.push(component.map(file => path.relative(REPO_ROOT, file)).sort());
            }
        }
    }

    for (const node of [...graph.keys()].sort()) {
        if (!indices.has(node)) {
            strongConnect(node);
        }
    }

    return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

describe('backend architecture invariants', () => {
    const { staticGraph, allGraph } = buildImportGraphs(SRC_ROOT);

    test('src/ has zero static circular dependencies', () => {
        expect(findSccs(staticGraph)).toEqual([]);
    });

    test('src/ has zero static or dynamic circular dependencies', () => {
        expect(findSccs(allGraph)).toEqual([]);
    });

    test('src/users/ isolates endpoints imports to static-router.js', () => {
        const usersDir = path.join(SRC_ROOT, 'users');
        expect(fs.existsSync(usersDir)).toBe(true);

        const actualFiles = fs.readdirSync(usersDir)
            .filter(name => name.endsWith('.js'))
            .sort();

        const endpointsImporters = [];
        for (const name of actualFiles) {
            const fullPath = path.join(usersDir, name);
            const source = fs.readFileSync(fullPath, 'utf8');
            const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
            walkAst(ast, (node) => {
                if (
                    node.type === 'ImportDeclaration'
                    || node.type === 'ExportAllDeclaration'
                    || (node.type === 'ExportNamedDeclaration' && node.source)
                    || (node.type === 'ImportExpression' && node.source?.type === 'Literal' && typeof node.source.value === 'string')
                ) {
                    const spec = node.source.value;
                    if (typeof spec === 'string' && spec.startsWith('../endpoints/')) {
                        endpointsImporters.push(name);
                    }
                }
            });
        }
        expect([...new Set(endpointsImporters)].sort()).toEqual(['static-router.js']);
    });

    test('src/chats/ leaf feature submodules form an acyclic star-DAG', () => {
        const chatsDir = path.join(SRC_ROOT, 'chats');
        const leafSet = new Set(CHATS_LEAF_FEATURE_MODULES.map(name => path.join(chatsDir, name)));
        const crossEdges = [];
        for (const name of CHATS_LEAF_FEATURE_MODULES) {
            const fullPath = path.join(chatsDir, name);
            for (const dep of allGraph.get(fullPath) ?? []) {
                if (leafSet.has(dep)) {
                    crossEdges.push(`${name} -> ${path.basename(dep)}`);
                }
            }
        }
        expect(crossEdges).toEqual([]);
    });

    test('src/characters/ submodules form an acyclic layered-DAG', () => {
        const charactersDir = path.join(SRC_ROOT, 'characters');
        const actualSubmodules = fs.readdirSync(charactersDir)
            .filter(name => name.endsWith('.js') && name !== 'service.js')
            .sort();

        const serviceFile = path.join(charactersDir, 'service.js');
        const newModuleSet = new Set(CHARACTERS_NEW_SUBMODULES.map(name => path.join(charactersDir, name)));
        const disallowedEdges = [];
        for (const name of actualSubmodules) {
            const fullPath = path.join(charactersDir, name);
            const allowedDeps = new Set(CHARACTERS_ALLOWED_NEW_MODULE_DEPS[name] ?? []);
            for (const dep of allGraph.get(fullPath) ?? []) {
                if (dep === serviceFile) {
                    disallowedEdges.push(`${name} -> service.js`);
                } else if (newModuleSet.has(fullPath) && newModuleSet.has(dep) && !allowedDeps.has(path.basename(dep))) {
                    disallowedEdges.push(`${name} -> ${path.basename(dep)}`);
                }
            }
        }
        expect(disallowedEdges).toEqual([]);
    });
});
