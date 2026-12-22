// eslint-rules/no-raw-fs-in-endpoint.cjs
//
// Custom ESLint rule for the Luker project. Flags any function inside
// src/endpoints/<file>.js that references BOTH:
//   * a raw fs.* (or fsPromises.*) sync call from the FS_METHODS set, AND
//   * a request.user.directories.* / req.user.directories.* member access.
//
// The motivating bug class: endpoints that read/write through raw fs while
// the canonical storage layer (Repos) is the supported path. Once an
// endpoint is converted to use a Repo, it can be removed from
// no-raw-fs-allowlist.json and this rule will keep it honest.
//
// Allowlisted filenames are exempt; non-endpoint files are out of scope.

const fs = require('node:fs');
const path = require('node:path');

const allowlist = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'no-raw-fs-allowlist.json'), 'utf8'),
);
// Anchor allowlist entries to the repo root (one level above this rule file)
// so the resolved absolute paths don't depend on ESLint's CWD. Without this,
// invoking ESLint from a subdirectory would silently make allowlisted files
// trip the rule.
const ALLOWED = new Set(
    allowlist.allowedFiles.map((p) => path.resolve(__dirname, '..', p)),
);
const ALLOWED_SUFFIXES = allowlist.allowedFiles.map(
    (p) => path.sep + p.split('/').join(path.sep),
);

const FS_METHODS = new Set([
    'writeFileSync',
    'readFileSync',
    'readdirSync',
    'unlinkSync',
    'renameSync',
    'copyFileSync',
    'cpSync',
    'rmSync',
    'writeFileAtomicSync',
    'tryWriteFileSync',
]);

// Async equivalents reached via `fs.promises.X` or via `fsPromises.X`
// (when imported as `import { promises as fsPromises } from 'node:fs'`).
// These slip past the sync set entirely, so endpoints can launder
// raw-disk access through the async surface unless we look for them
// here too.
const ASYNC_FS_METHODS = new Set([
    'writeFile',
    'readFile',
    'readdir',
    'unlink',
    'rename',
    'copyFile',
    'cp',
    'rm',
    'mkdir',
    'stat',
    'access',
    'appendFile',
    'chmod',
    'truncate',
    'realpath',
]);

const ALL_FS_METHODS = new Set([...FS_METHODS, ...ASYNC_FS_METHODS]);
const FS_MODULES = new Set(['fs', 'node:fs']);
const FS_PROMISE_MODULES = new Set(['fs/promises', 'node:fs/promises']);

function isFsCall(node, bindings) {
    if (node.type !== 'CallExpression') return false;
    const callee = node.callee;
    if (!callee) return false;

    if (callee.type === 'Identifier') {
        return bindings.namedFs.has(callee.name);
    }

    if (callee.type !== 'MemberExpression') return false;
    if (!callee.property || callee.property.type !== 'Identifier') return false;
    const methodName = callee.property.name;

    if (callee.object && callee.object.type === 'Identifier') {
        const objName = callee.object.name;
        if (bindings.promiseNs.has(objName)) {
            return ALL_FS_METHODS.has(methodName);
        }
        if (bindings.fsNs.has(objName) || objName === 'fs') {
            return FS_METHODS.has(methodName);
        }
        if (objName === 'fsPromises') {
            return ALL_FS_METHODS.has(methodName);
        }
        return false;
    }

    if (
        callee.object && callee.object.type === 'MemberExpression' &&
        callee.object.object && callee.object.object.type === 'Identifier' &&
        (bindings.fsNs.has(callee.object.object.name) || callee.object.object.name === 'fs') &&
        callee.object.property && callee.object.property.type === 'Identifier' &&
        callee.object.property.name === 'promises'
    ) {
        return ASYNC_FS_METHODS.has(methodName);
    }

    return false;
}

function isReqUserDirectories(node) {
    // Match 3-level `request.user.directories` / `req.user.directories`
    // (4-level `.chats` etc. naturally contains the 3-level child node).
    if (!node || node.type !== 'MemberExpression') return false;
    const obj = node.object;
    if (!obj || obj.type !== 'MemberExpression') return false;
    const root = obj.object;
    return (
        root && root.type === 'Identifier' &&
        (root.name === 'request' || root.name === 'req') &&
        obj.property && obj.property.name === 'user' &&
        node.property && node.property.name === 'directories'
    );
}

module.exports = {
    meta: {
        type: 'problem',
        docs: {
            description: 'Endpoints must go through storage Repos, not raw fs on request.user.directories',
        },
        schema: [],
        messages: {
            rawFsInEndpoint:
                'Endpoint handler uses raw fs.* together with request.user.directories.*. ' +
                'Route this through a storage Repo (getChatRepo / getSettingsRepo / etc.) instead. ' +
                'See src/storage/README.md. If this file legitimately stays on disk, add it to eslint-rules/no-raw-fs-allowlist.json.',
        },
    },
    create(context) {
        const filename = context.getFilename();
        const resolved = path.resolve(filename);
        // Rule is scoped to src/endpoints/ — no-ops elsewhere.
        if (!resolved.includes(path.sep + 'src' + path.sep + 'endpoints' + path.sep)) {
            return {};
        }
        if (ALLOWED.has(resolved) || ALLOWED_SUFFIXES.some((s) => resolved.endsWith(s))) return {};

        // Walk each function body; flag when the SAME function body contains
        // both an fs.* call and a request.user.directories.* access.
        const bindings = { fsNs: new Set(), promiseNs: new Set(), namedFs: new Set() };

        return {
            ImportDeclaration(node) {
                const mod = node.source?.value;
                if (typeof mod !== 'string') return;
                const isSyncMod = FS_MODULES.has(mod);
                const isPromiseMod = FS_PROMISE_MODULES.has(mod);
                if (!isSyncMod && !isPromiseMod) return;
                for (const spec of node.specifiers || []) {
                    if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
                        (isPromiseMod ? bindings.promiseNs : bindings.fsNs).add(spec.local.name);
                    } else if (spec.type === 'ImportSpecifier') {
                        const imported = spec.imported?.name || '';
                        if (isSyncMod && imported === 'promises') {
                            bindings.promiseNs.add(spec.local.name);
                        } else if (ALL_FS_METHODS.has(imported)) {
                            bindings.namedFs.add(spec.local.name);
                        }
                    }
                }
            },
            ':function'(node) {
                let hasFs = false;
                let hasReqUserDir = false;
                let firstBadNode = null;
                const stack = [node.body];
                while (stack.length) {
                    const cur = stack.pop();
                    if (!cur || typeof cur !== 'object') continue;
                    // Stop at nested function boundaries — each nested function
                    // gets its own :function visitor call from ESLint, so this
                    // walker must only see code inside the outer function's
                    // own lexical scope. Without this prune, an outer that
                    // touches request.user.directories.* gets falsely credited
                    // with fs.* calls that live inside a nested helper.
                    if (cur !== node && (
                        cur.type === 'FunctionDeclaration' ||
                        cur.type === 'FunctionExpression' ||
                        cur.type === 'ArrowFunctionExpression'
                    )) {
                        continue;
                    }
                    if (cur.type) {
                        if (isFsCall(cur, bindings)) {
                            hasFs = true;
                            firstBadNode = firstBadNode || cur;
                        }
                        if (isReqUserDirectories(cur)) {
                            hasReqUserDir = true;
                            firstBadNode = firstBadNode || cur;
                        }
                    }
                    for (const key of Object.keys(cur)) {
                        if (key === 'parent' || key === 'loc' || key === 'range') continue;
                        const child = cur[key];
                        if (child && typeof child === 'object') {
                            if (Array.isArray(child)) {
                                for (const c of child) stack.push(c);
                            } else {
                                stack.push(child);
                            }
                        }
                    }
                }
                if (hasFs && hasReqUserDir) {
                    context.report({
                        node: firstBadNode || node,
                        messageId: 'rawFsInEndpoint',
                    });
                }
            },
        };
    },
};
