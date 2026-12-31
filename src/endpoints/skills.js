import express from 'express';
import { decodeScopePath, encodeScopePath } from '../skills/scope.js';
import {
    packEmbedPayload,
    parseEmbedPayload,
    materializeFromEmbed,
    computeEmbedItemHash,
} from '../skills/embed.js';
import { importBundledSkills, buildBundledManifest } from '../skills/bundled.js';
import { importFromUrl } from '../skills/url-import.js';
import { SKILL_REFUSAL_CODES } from '../skills/repository.js';
import { listEnabledExtensionSkills } from '../ai/vfs/extension-skills.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { createDisconnectAbortController, isAbortError } from '../net/read-response-body.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';

const REFUSAL_CODES = new Set(Object.values(SKILL_REFUSAL_CODES));

/**
 * REST router for Skill management.
 *
 * URL scheme:
 *   GET    /api/skills?scope=<global|preset/api/name|character/file|all>
 *   GET    /api/skills/<scope>/<name>/file?path=...&offset=...&limit=...
 *   GET    /api/skills/<scope>/<name>/files
 *   POST   /api/skills/<scope>                              (install)
 *   DELETE /api/skills/<scope>/<name>
 *   DELETE /api/skills/<scope>/<name>/file?path=...
 *   POST   /api/skills/<scope>/<name>/rename
 *   POST   /api/skills/<scope>/<name>/move-scope
 *   POST   /api/skills/<scope>/<name>/file/write
 *   POST   /api/skills/<scope>/<name>/file/edit
 *   GET    /api/skills/<scope>/<name>/search?q=...&path=...&limit=...&context_lines=...
 *   POST   /api/skills/pack-for-embed
 *   POST   /api/skills/extract-embed/preview
 *   POST   /api/skills/extract-embed/execute
 *   POST   /api/skills/import-bundled
 *   GET    /api/skills/bundled-manifest
 *   POST   /api/skills/import-from-url
 *
 * The `<scope>` segment must be URL-encoded by callers (preset/character
 * scopes contain slashes; encodeURIComponent collapses them into a single
 * Express path parameter that decodeScopePath can parse back).
 *
 * Repository resolution is injected per-request via getRepository(req) so the
 * server can scope skills to the authenticated user's data directory, while
 * tests can substitute a fixed-root repo for isolation.
 *
 * @param {object} options
 * @param {(req:import('express').Request) => object} options.getRepository
 *        Called per-request to resolve the per-user SkillRepository.
 * @param {(req:import('express').Request) => (object|null)} [options.getMemoryIndex]
 *        Optional per-request resolver for a memory index whose
 *        `invalidate()` is called after writes. Returning `null` (or omitting
 *        the option entirely) is treated as no-op. The resolver runs once per
 *        write handler so each user's index can be looked up from the
 *        authenticated request rather than sharing one global instance —
 *        without this indirection a write by user A would either invalidate
 *        nothing or invalidate every user's cache.
 * @returns {import('express').Router}
 */
// Factory export (not `export const router = ...`) because each request needs
// the per-user SkillRepository — resolved through `getRepository(req)` — and
// optionally a per-user memory-index handle for write-side invalidation
// (resolved through `getMemoryIndex(req)`). Both dependencies are injected at
// construction time so server.js can wire the real auth/data path while tests
// substitute fixed-root fakes via supertest.
export function createSkillsRouter({ getRepository, getMemoryIndex, getExtensionSkills } = {}) {
    const router = express.Router();

    // Express auto-decodes %2F in path params, so req.params.scope arrives
    // as the original `preset/openai/foo` string. decodeScopePath does the
    // structural validation.
    function parseScope(scopeParam) {
        return decodeScopePath(scopeParam);
    }

    // Map repository / scope errors to HTTP status codes. Repository throws
    // plain Errors with descriptive messages; we pattern-match those messages
    // here rather than introducing a typed error hierarchy that would
    // duplicate the same information. Order matters: more specific patterns
    // come first because a single message can match multiple buckets
    // ("rename collision: target xxx exists" matches both 404-flavored
    // wording and 409-flavored "exists/collision" — collision wins).
    function httpStatusForError(err) {
        if (REFUSAL_CODES.has(err?.code)) return 409;
        if (err?.status === 413 || err?.statusCode === 413) return 413;
        const msg = String(err && err.message || '');

        // 413 Payload Too Large: explicit size/count violations.
        // 'total skill size' matches repository.validatePayloadFiles when the
        // sum of all file sizes exceeds LIMITS.perSkill.
        if (/size limit|exceeds|too many|too large|exceeded|total skill size/i.test(msg)) return 413;

        // 409 Conflict: existing target blocks the write. (`already_installed`
        // is a SUCCESS action surfaced as r.action, never a thrown message,
        // so it isn't part of this pattern.)
        if (/collision|already has|exists with|exists.*content|already installed|already exists/i.test(msg)) return 409;

        // Malformed ZIP archive structures from yauzl ("End of central directory record signature not found")
        // are client payload errors (400), never missing server resources (404).
        if (/end of central directory|corrupt zip|invalid zip/i.test(msg)) return 400;

        // 404 Not Found: source resource missing (read or write).
        // Includes ENOENT wrapped by readFile ("cannot read X: ENOENT...").
        if (/not found|file not found|source not found|cannot read.*ENOENT|cannot read.*no such/i.test(msg)) return 404;

        // 400 Bad Request: every other validation failure. The `must (?:include|start|be)`
        // alternation covers frontmatter-parser messages
        // ("SKILL.md must start with...", "must include name", "must include description").
        // `frontmatter` and `file is binary` cover the same parser + readFile
        // user-input failures that previously fell through to 500.
        if (/illegal|invalid|path traversal|unknown scope|unsupported|missing|must (?:include|start|be)|required|frontmatter|file is binary|no sub-path|scope path|only https?|did not return|no YAML|name mismatch|oldString not found|multiple matches|empty|not.*frontmatter|has no files|fetch failed|cannot (?:delete|rename|overwrite) SKILL\.md/i.test(msg)) return 400;

        return 500;
    }

    function handleError(err, res, next) {
        if (isForwardedStorageError(err)) {
            if (typeof next === 'function') {
                return next(err);
            }
            return res.status(503).json({ error: 'storage_read_only', message: err.message });
        }
        const status = httpStatusForError(err);
        const code = REFUSAL_CODES.has(err?.code) ? { code: err.code } : {};
        res.status(status).json({ error: err.message, ...code });
    }

    async function invalidateIndex(req) {
        if (!getMemoryIndex) return;
        const idx = getMemoryIndex(req);
        if (idx && typeof idx.invalidate === 'function') {
            await idx.invalidate();
        }
    }

    // ─────────────── pack-for-embed / extract / bundled / url-import ───────────────
    // These literal-prefix routes must register BEFORE the `:scope` routes
    // below; otherwise Express greedily matches `pack-for-embed` as a scope
    // segment and fails decodeScopePath with "unknown scope kind".

    router.post('/pack-for-embed', async (req, res) => {
        try {
            const repo = getRepository(req);
            const { scope, names, mode } = req.body || {};
            const payload = await packEmbedPayload({ repository: repo, scope, names, mode: mode || 'auto' });
            res.json(payload);
        } catch (e) { handleError(e, res); }
    });

    router.post('/extract-embed/preview', async (req, res) => {
        try {
            const repo = getRepository(req);
            const { payload, targetScope } = req.body || {};
            const items = await parseEmbedPayload(payload);
            const out = [];
            for (const item of items) {
                const name = item && item.name;
                if (!name) {
                    out.push({ name: null, conflict: 'invalid' });
                    continue;
                }
                const incomingHash = await computeEmbedItemHash(item);
                const inspected = await repo.inspect(name, targetScope);
                let conflict;
                if (inspected.status === 'missing') {
                    conflict = 'new';
                } else if (inspected.status === 'corrupt') {
                    conflict = 'different';
                } else {
                    // Compare by computed install-hash so 'same' verdict here
                    // round-trips to repository.install's `already_installed`
                    // action on execute. See computeEmbedItemHash in embed.js
                    // for the hash algorithm contract.
                    conflict = inspected.entry.installedHash === incomingHash ? 'same' : 'different';
                }
                out.push({ name, conflict });
            }
            res.json({ items: out });
        } catch (e) { handleError(e, res); }
    });

    router.post('/extract-embed/execute', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const { payload, targetScope, conflictStrategies } = req.body || {};
            const result = await materializeFromEmbed({
                repository: repo, payload, targetScope, conflictStrategies,
            });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/import-bundled', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const defaultRoot = req.app.get('lukerDefaultRoot');
            if (!defaultRoot) throw new Error('lukerDefaultRoot not configured');
            const { scope = null, name = null } = req.body || {};
            const result = await importBundledSkills({
                defaultRoot,
                repository: repo,
                scope,
                name,
            });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) { handleError(e, res, next); }
    });

    // Manifest of what's available in default/skills/{global,workbench}/, including the
    // install hash and target scope each skill would produce — read-only. The "Browse bundled"
    // tab uses this to mark each row installed_match / installed_differ /
    // not_installed by comparing against the live skill index.
    router.get('/bundled-manifest', async (req, res) => {
        try {
            const defaultRoot = req.app.get('lukerDefaultRoot');
            if (!defaultRoot) throw new Error('lukerDefaultRoot not configured');
            const manifest = await buildBundledManifest({ defaultRoot });
            res.json(manifest);
        } catch (e) { handleError(e, res); }
    });

    router.post('/import-from-url', async (req, res, next) => {
        const { signal, cleanup } = createDisconnectAbortController(res);
        try {
            assertWritable();
            const repo = getRepository(req);
            const { url, targetScope } = req.body || {};
            // The download holds no write-gate slot; only the install writes synced data.
            const userRoot = req.user?.directories?.root;
            const owner = { handle: req.user?.profile?.handle ?? null, userRoot };
            const repository = userRoot
                ? { install: args => runGatedWrite(owner, () => repo.install(args)) }
                : repo;
            const result = await importFromUrl({ url, targetScope, repository, signal });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) {
            if (signal.aborted || isAbortError(e)) {
                if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                    res.status(499).end();
                }
                return;
            }
            handleError(e, res, next);
        } finally {
            cleanup();
        }
    });

    router.post('/rename-scope', async (req, res, next) => {
        try {
            assertWritable();
            const { scope, newName } = req.body || {};
            if (!scope || typeof scope !== 'object') {
                return res.status(400).json({ error: 'scope required in body' });
            }
            if (scope.kind === 'global' || scope.kind === 'workbench') {
                return res.status(400).json({ error: `cannot rename ${scope.kind} scope` });
            }
            // Round-trip through encode+decode to reject unknown kinds /
            // invalid orch-preset modes at the endpoint boundary before
            // touching the repository.
            parseScope(encodeScopePath(scope));
            const repo = getRepository(req);
            await repo.renameScope(scope, newName);
            await invalidateIndex(req);
            res.status(204).end();
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/copy-scope', async (req, res, next) => {
        try {
            assertWritable();
            const { fromScope, toScope } = req.body || {};
            if (!fromScope || typeof fromScope !== 'object') {
                return res.status(400).json({ error: 'fromScope required in body' });
            }
            if (!toScope || typeof toScope !== 'object') {
                return res.status(400).json({ error: 'toScope required in body' });
            }
            if (fromScope.kind === 'global' || toScope.kind === 'global'
                || fromScope.kind === 'workbench' || toScope.kind === 'workbench') {
                return res.status(400).json({ error: 'cannot copy from/to global or workbench scope' });
            }
            parseScope(encodeScopePath(fromScope));
            parseScope(encodeScopePath(toScope));
            const repo = getRepository(req);
            await repo.copyScope(fromScope, toScope);
            await invalidateIndex(req);
            res.status(204).end();
        } catch (e) { handleError(e, res, next); }
    });

    // ────────────────────────────── list ──────────────────────────────

    router.get('/', async (req, res) => {
        try {
            const repo = getRepository(req);
            const scopeParam = String(req.query.scope || 'all');
            const scope = scopeParam === 'all' ? 'all' : decodeScopePath(scopeParam);
            const entries = await repo.list({ scope });
            const includeExtensions = req.query.includeExtensions === '1' || req.query.includeExtensions === 'true';
            if (includeExtensions && scope === 'all') {
                const extSkills = typeof getExtensionSkills === 'function'
                    ? await getExtensionSkills(req)
                    : await listEnabledExtensionSkills({
                        owner: req.user
                            ? { handle: req.user.profile?.handle, directories: req.user.directories }
                            : null,
                    });
                const normalizedExtEntries = (Array.isArray(extSkills) ? extSkills : []).map((skill) => ({
                    name: skill.name,
                    description: skill.description,
                    license: skill.license ?? null,
                    metadata: skill.metadata ?? { author: null, version: null, tags: [] },
                    scope: { kind: 'extension', extension: skill.extension },
                    extension: skill.extension,
                    readOnly: true,
                    vfsPath: skill.vfsPath || `/skills/extensions/${skill.extension}/${skill.name}/SKILL.md`,
                    dir: skill.dir || `/skills/extensions/${skill.extension}/${skill.name}`,
                    files: Array.isArray(skill.files) ? skill.files : ['SKILL.md'],
                    fileCount: Array.isArray(skill.files) ? skill.files.length : 1,
                }));
                return res.json([...entries, ...normalizedExtEntries]);
            }
            res.json(entries);
        } catch (e) { handleError(e, res); }
    });

    // ─────────────────────── scoped operations ────────────────────────

    router.get('/:scope/:name/file', async (req, res) => {
        try {
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const { path: filePath, offset, limit } = req.query;
            const result = await repo.readFile({
                scope,
                name: req.params.name,
                path: filePath || 'SKILL.md',
                offset: offset !== undefined ? Number(offset) : undefined,
                limit: limit !== undefined ? Number(limit) : undefined,
            });
            res.json(result);
        } catch (e) { handleError(e, res); }
    });

    // List file metadata for the skill editor. Returns `{ files: [{path,
    // size, isBinary}] }` rather than reusing the internal listFiles
    // (which returns full buffers used by the embed packer) — the browser
    // doesn't need contents, only a directory listing for the file tree.
    // Sort SKILL.md to the top because it's the skill's root manifest;
    // the rest follow in localeCompare order from the repository.
    router.get('/:scope/:name/files', async (req, res) => {
        try {
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const entries = await repo.listFileStats({ scope, name: req.params.name });
            const files = entries.map(e => ({
                path: e.relPath,
                size: e.sizeBytes,
                isBinary: Boolean(e.isBinary),
            }));
            files.sort((a, b) => {
                if (a.path === 'SKILL.md') return -1;
                if (b.path === 'SKILL.md') return 1;
                return a.path.localeCompare(b.path);
            });
            res.json({ files });
        } catch (e) { handleError(e, res); }
    });

    // Per-file delete used by the inline skill editor. SKILL.md cannot be
    // deleted (the repository enforces this); deleting the whole skill
    // goes through the existing DELETE /:scope/:name route.
    router.delete('/:scope/:name/file', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const filePath = String(req.query.path || '');
            await repo.deleteFile({ scope, name: req.params.name, path: filePath });
            await invalidateIndex(req);
            res.status(204).end();
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/:scope/:name/file/rename', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const { fromPath, toPath } = req.body || {};
            const result = await repo.renameFile({
                scope,
                name: req.params.name,
                fromPath,
                toPath,
            });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) { handleError(e, res, next); }
    });

    router.get('/:scope/:name/search', async (req, res) => {
        try {
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const result = await repo.search({
                scope,
                name: req.params.name,
                query: String(req.query.q || ''),
                path: req.query.path,
                limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
                contextLines: req.query.context_lines !== undefined ? Number(req.query.context_lines) : undefined,
            });
            res.json(result);
        } catch (e) { handleError(e, res); }
    });

    router.post('/:scope/:name/rename', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            await repo.rename({
                scope,
                fromName: req.params.name,
                toName: req.body && req.body.toName,
            });
            await invalidateIndex(req);
            res.json({ ok: true });
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/:scope/:name/move-scope', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const fromScope = parseScope(req.params.scope);
            await repo.moveScope({
                name: req.params.name,
                fromScope,
                toScope: req.body && req.body.toScope,
            });
            await invalidateIndex(req);
            res.json({ ok: true });
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/:scope/:name/file/write', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const { path, content, expectedSha256, expectAbsent } = req.body || {};
            const result = await repo.writeFile({
                scope,
                name: req.params.name,
                path,
                content,
                expectedSha256,
                expectAbsent: expectAbsent === true,
            });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/:scope/:name/file/edit', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const { path, oldString, newString, replaceAll } = req.body || {};
            const result = await repo.editFile({
                scope,
                name: req.params.name,
                path,
                oldString,
                newString,
                replaceAll,
            });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) { handleError(e, res, next); }
    });

    router.post('/:scope', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const { payload, conflictStrategy } = req.body || {};
            const result = await repo.install({ scope, payload, conflictStrategy });
            await invalidateIndex(req);
            res.json(result);
        } catch (e) { handleError(e, res, next); }
    });

    router.delete('/:scope/:name', async (req, res, next) => {
        try {
            assertWritable();
            const repo = getRepository(req);
            const scope = parseScope(req.params.scope);
            const { expectedInstalledHash } = req.query;
            await repo.delete(req.params.name, scope, {
                expectedInstalledHash: typeof expectedInstalledHash === 'string' ? expectedInstalledHash : undefined,
            });
            await invalidateIndex(req);
            res.status(204).end();
        } catch (e) { handleError(e, res, next); }
    });

    router.delete('/:scope', async (req, res, next) => {
        try {
            assertWritable();
            const scope = parseScope(req.params.scope);
            if (scope.kind === 'global' || scope.kind === 'workbench') {
                return res.status(400).json({ error: `cannot delete ${scope.kind} scope` });
            }
            const repo = getRepository(req);
            await repo.deleteScope(scope);
            await invalidateIndex(req);
            res.status(204).end();
        } catch (e) { handleError(e, res, next); }
    });

    return router;
}
