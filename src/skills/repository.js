import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import writeFileAtomic from 'write-file-atomic';
import { parseSkillFrontmatter } from './frontmatter-parser.js';
import { encodeScopePath, isValidScope, scopeLabel } from './scope.js';
import { isPathUnderParent } from '../util.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { swapDirectoryInto } from '../sync/staging.js';

const SKILL_MD = 'SKILL.md';

// downstream-limit(storage): bounds unpacked skill archive and single-file buffers held in memory per repository call
const LIMITS = {
    perFile: 4 * 1024 * 1024,         // 4 MB
    perSkill: 16 * 1024 * 1024,       // 16 MB
    fileCount: 100,
    skillMd: 512 * 1024,              // 512 KB
};

function assertSafeSkillName(n) {
    if (typeof n !== 'string' || !/^[a-z0-9_-]+$/.test(n) || n.length > 128) {
        throw new Error(`illegal skill name: ${n}`);
    }
}

function assertSafeFilePath(p) {
    if (typeof p !== 'string' || !/^[A-Za-z0-9._\-/]+$/.test(p) || p.includes('..') || p.startsWith('/')) {
        throw new Error(`illegal file path: ${p}`);
    }
}

function sha256(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function isBinaryBuffer(buf, sampleSize = 512) {
    const n = Math.min(buf.length, sampleSize);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
    return false;
}

/**
 * Codes on errors that refuse a write or delete because the skill on disk
 * no longer matches what the caller expected. The REST layer forwards them
 * as `code` in the error body.
 */
export const SKILL_REFUSAL_CODES = Object.freeze({
    SHA256_MISMATCH: 'sha256_mismatch',
    INSTALLED_HASH_MISMATCH: 'installed_hash_mismatch',
    FILE_EXISTS: 'file_exists',
    SKILL_EXISTS: 'skill_exists',
});

function refusal(message, code) {
    return Object.assign(new Error(message), { code });
}

import { hashFiles } from './file-hash.js';

export function createSkillRepository(dataRoot) {
    const skillsRoot = join(dataRoot, 'skills');

    async function walkSkillFiles(skillDir) {
        const out = [];
        async function recurse(rel) {
            const abs = rel ? join(skillDir, rel) : skillDir;
            const entries = await fs.readdir(abs, { withFileTypes: true });
            for (const e of entries) {
                const relPath = rel ? `${rel}/${e.name}` : e.name;
                if (e.isDirectory()) await recurse(relPath);
                else if (e.isFile()) {
                    const buf = await fs.readFile(join(abs, e.name));
                    out.push({
                        relPath,
                        sizeBytes: buf.length,
                        sha256: sha256(buf),
                        isBinary: isBinaryBuffer(buf),
                    });
                }
            }
        }
        await recurse('');
        out.sort((a, b) => a.relPath.localeCompare(b.relPath));
        return out;
    }

    async function statIfExists(targetPath) {
        try {
            return await fs.stat(targetPath);
        } catch (err) {
            if (err?.code === 'ENOENT') return null;
            throw err;
        }
    }

    async function readFileIfExists(targetPath, encoding) {
        try {
            return encoding === undefined
                ? await fs.readFile(targetPath)
                : await fs.readFile(targetPath, encoding);
        } catch (err) {
            if (err?.code === 'ENOENT') return null;
            throw err;
        }
    }

    async function readdirIfExists(targetPath) {
        try {
            return await fs.readdir(targetPath);
        } catch (err) {
            if (err?.code === 'ENOENT') return [];
            throw err;
        }
    }

    /**
     * Returns file metadata without reading whole file bodies. The editor
     * needs sizes and binary flags for its tree, while the embed packer keeps
     * using listFiles() because it needs buffers and hashes.
     */
    async function listFileStats({ scope, name }) {
        assertSafeSkillName(name);
        const skillDir = join(skillsRoot, encodeScopePath(scope), name);
        const skillStat = await statIfExists(skillDir);
        if (!skillStat?.isDirectory()) throw new Error(`skill not found: ${scopeLabel(scope)}:${name}`);
        const out = [];
        async function recurse(rel) {
            const abs = rel ? join(skillDir, rel) : skillDir;
            const entries = await fs.readdir(abs, { withFileTypes: true });
            for (const entry of entries) {
                const relPath = rel ? `${rel}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    await recurse(relPath);
                    continue;
                }
                if (!entry.isFile()) continue;
                const stat = await fs.stat(join(abs, entry.name));
                const handle = await fs.open(join(abs, entry.name), 'r');
                let isBinary = false;
                try {
                    // downstream-limit(storage): POSIX 512-byte header probe window avoids reading full multi-megabyte binary assets during directory stat
                    const sample = Buffer.alloc(Math.min(512, stat.size));
                    const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
                    isBinary = isBinaryBuffer(sample.subarray(0, bytesRead));
                } finally {
                    await handle.close();
                }
                out.push({ relPath, sizeBytes: stat.size, isBinary });
            }
        }
        await recurse('');
        out.sort((a, b) => a.relPath.localeCompare(b.relPath));
        return out;
    }

    async function inspectSkillEntry(scope, name) {
        const dir = join(skillsRoot, encodeScopePath(scope), name);
        const stat = await statIfExists(dir);
        if (!stat || !stat.isDirectory()) {
            return { status: 'missing', entry: null };
        }

        const skillMdPath = join(dir, SKILL_MD);
        let skillMdText;
        try {
            skillMdText = await fs.readFile(skillMdPath, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT' || err?.code === 'EISDIR') {
                return {
                    status: 'corrupt',
                    entry: null,
                    reason: err.code === 'ENOENT'
                        ? `missing ${SKILL_MD} in ${scopeLabel(scope)}:${name}`
                        : `${SKILL_MD} is a directory in ${scopeLabel(scope)}:${name}`,
                };
            }
            throw err;
        }

        let front;
        try {
            front = parseSkillFrontmatter(skillMdText);
        } catch (err) {
            return {
                status: 'corrupt',
                entry: null,
                reason: err.message,
            };
        }

        if (front.name !== name) {
            return {
                status: 'corrupt',
                entry: null,
                reason: `name mismatch in ${scopeLabel(scope)}:${name} — frontmatter says ${front.name}`,
            };
        }

        const files = await walkSkillFiles(dir);
        return {
            status: 'valid',
            entry: {
                scope,
                name: front.name,
                description: front.description,
                license: front.license,
                metadata: front.metadata,
                installedHash: hashFiles(files),
                fileCount: files.length,
                totalBytes: files.reduce((s, f) => s + f.sizeBytes, 0),
                hasScripts: files.some(f => f.relPath.startsWith('scripts/')),
                hasBinary: files.some(f => f.isBinary),
                installedAt: stat.mtime.toISOString(),
            },
        };
    }

    async function listScope(scope) {
        const dir = join(skillsRoot, encodeScopePath(scope));
        const names = await readdirIfExists(dir);
        const entries = [];
        for (const name of names) {
            // Skip transient staging directories from in-flight installs.
            if (name.startsWith('.staging-')) continue;
            const inspected = await inspectSkillEntry(scope, name);
            if (inspected.status === 'corrupt') {
                console.warn(`skill skip ${scopeLabel(scope)}:${name}: ${inspected.reason}`);
                continue;
            }
            if (inspected.entry) entries.push(inspected.entry);
        }
        return entries;
    }

    /**
     * Lists skill index entries for a given scope (or 'all').
     *
     * Note: if an individual skill's SKILL.md is malformed (bad YAML, name mismatch, etc.),
     * that skill is silently skipped with a console.warn and excluded from results.
     */
    async function list({ scope }) {
        if (scope === 'all') {
            const all = [];
            all.push(...(await listScope({ kind: 'global' })));
            all.push(...(await listScope({ kind: 'workbench' })));
            const presetRoot = join(skillsRoot, 'preset');
            const presetNames = await readdirIfExists(presetRoot);
            for (const name of presetNames) {
                if (name.startsWith('.')) continue;
                all.push(...(await listScope({ kind: 'preset', name })));
            }
            const charRoot = join(skillsRoot, 'character');
            const chars = await readdirIfExists(charRoot);
            for (const characterFile of chars) {
                all.push(...(await listScope({ kind: 'character', characterFile })));
            }
            const orchPresetRoot = join(skillsRoot, 'orch-preset');
            const orchModes = await readdirIfExists(orchPresetRoot);
            for (const mode of orchModes) {
                if (mode.startsWith('.')) continue;
                const modeRoot = join(orchPresetRoot, mode);
                const orchNames = await readdirIfExists(modeRoot);
                for (const name of orchNames) {
                    if (name.startsWith('.')) continue;
                    all.push(...(await listScope({ kind: 'orch-preset', mode, name })));
                }
            }
            return all;
        }
        return listScope(scope);
    }

    async function inspect(name, scope) {
        assertSafeSkillName(name);
        return await inspectSkillEntry(scope, name);
    }

    async function get(name, scope) {
        const inspected = await inspect(name, scope);
        return inspected.entry;
    }

    // ──────────────────────────── install / preview ────────────────────────────

    function fileBufferFromPayload(file) {
        const enc = String(file.encoding || 'utf8').toLowerCase();
        if (enc === 'utf8' || enc === 'utf-8') return Buffer.from(file.content, 'utf8');
        if (enc === 'base64') return Buffer.from(file.content, 'base64');
        throw new Error(`unsupported file encoding: ${enc}`);
    }

    // Note: this function mutates each file in `files` by attaching a parsed
    // `_buffer` property. Done deliberately so `install` can write the same
    // buffer we already validated without re-decoding the payload twice.
    function validatePayloadFiles(files) {
        if (files.length === 0) throw new Error('payload has no files');
        if (files.length > LIMITS.fileCount) {
            throw new Error(`too many files (${files.length} > ${LIMITS.fileCount})`);
        }
        let total = 0;
        for (const f of files) {
            if (!/^[A-Za-z0-9._\-/]+$/.test(f.path)) throw new Error(`illegal file path: ${f.path}`);
            if (f.path.includes('..') || f.path.startsWith('/')) throw new Error(`path traversal: ${f.path}`);
            const buf = fileBufferFromPayload(f);
            if (buf.length > LIMITS.perFile) throw new Error(`file size limit exceeded for ${f.path}`);
            if (f.path === 'SKILL.md' && buf.length > LIMITS.skillMd) {
                throw new Error('SKILL.md size limit exceeded');
            }
            total += buf.length;
            f._buffer = buf;
        }
        if (total > LIMITS.perSkill) throw new Error(`total skill size > ${LIMITS.perSkill}`);
        if (!files.some(f => f.path === 'SKILL.md')) throw new Error('payload missing SKILL.md');
    }

    function computePayloadHash(files) {
        const h = createHash('sha256');
        const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
        for (const f of sorted) {
            h.update(f.path); h.update('\0');
            h.update(sha256(f._buffer)); h.update('\0');
        }
        return h.digest('hex');
    }

    async function previewInstall({ scope, payload }) {
        const files = (payload && payload.files) || [];
        validatePayloadFiles(files);
        const skillMd = files.find(f => f.path === 'SKILL.md');
        const front = parseSkillFrontmatter(skillMd._buffer.toString('utf8'));
        const incomingHash = computePayloadHash(files);

        const existing = await inspectSkillEntry(scope, front.name);
        let conflict;
        if (existing.status === 'missing') conflict = 'new';
        else if (existing.status === 'corrupt') conflict = 'different';
        else if (existing.entry.installedHash === incomingHash) conflict = 'same';
        else conflict = 'different';

        return {
            name: front.name,
            conflict,
            incomingHash,
            existingHash: existing.entry ? existing.entry.installedHash : null,
        };
    }

    async function install({ scope, payload, conflictStrategy }) {
        assertWritable();
        const preview = await previewInstall({ scope, payload });
        if (preview.conflict === 'same') return { action: 'already_installed', name: preview.name };
        if (preview.conflict === 'different' && conflictStrategy !== 'replace') {
            if (conflictStrategy === 'skip') return { action: 'skipped', name: preview.name };
            throw refusal(`skill ${preview.name} exists with different content; pass conflictStrategy: 'skip' | 'replace'`, SKILL_REFUSAL_CODES.SKILL_EXISTS);
        }

        const targetDir = join(skillsRoot, encodeScopePath(scope), preview.name);
        const stagingDir = join(
            skillsRoot,
            encodeScopePath(scope),
            `.staging-${preview.name}-${Date.now()}-${randomBytes(4).toString('hex')}`,
        );

        try {
            await fs.mkdir(stagingDir, { recursive: true });
            for (const f of payload.files) {
                const abs = join(stagingDir, f.path);
                await fs.mkdir(join(abs, '..'), { recursive: true });
                await fs.writeFile(abs, f._buffer);
            }
            await swapDirectoryInto(stagingDir, targetDir);
            return {
                action: preview.conflict === 'different' ? 'replaced' : 'installed',
                name: preview.name,
            };
        } catch (e) {
            try {
                await fs.rm(stagingDir, { recursive: true, force: true });
            } catch (rmErr) {
                if (rmErr?.code !== 'ENOENT') {
                    console.error(`[skills] Failed to remove staging directory ${stagingDir}:`, rmErr);
                }
            }
            throw e;
        }
    }

    // ──────────────────────────── delete / rename / moveScope ────────────────────────────

    async function deleteSkill(name, scope, { expectedInstalledHash } = {}) {
        assertWritable();
        assertSafeSkillName(name);
        const dir = join(skillsRoot, encodeScopePath(scope), name);
        if (expectedInstalledHash) {
            const st = await statIfExists(dir);
            const currentHash = st?.isDirectory() ? hashFiles(await walkSkillFiles(dir)) : null;
            if (currentHash && currentHash !== expectedInstalledHash) {
                throw refusal(`installedHash mismatch (expected ${expectedInstalledHash}, got ${currentHash})`, SKILL_REFUSAL_CODES.INSTALLED_HASH_MISMATCH);
            }
        }
        await fs.rm(dir, { recursive: true, force: true });
    }

    async function rename({ scope, fromName, toName }) {
        assertWritable();
        assertSafeSkillName(fromName);
        assertSafeSkillName(toName);
        if (!/^[a-z0-9_-]+$/.test(toName) || toName.length > 128) {
            throw new Error(`invalid target name: ${toName}`);
        }
        const fromDir = join(skillsRoot, encodeScopePath(scope), fromName);
        const toDir = join(skillsRoot, encodeScopePath(scope), toName);
        const fromStat = await statIfExists(fromDir);
        if (!fromStat?.isDirectory()) throw new Error(`source skill not found: ${fromName}`);
        if (await statIfExists(toDir)) throw new Error(`rename collision: target ${toName} exists`);

        await fs.rename(fromDir, toDir);
        try {
            const mdPath = join(toDir, SKILL_MD);
            const md = await fs.readFile(mdPath, 'utf8');
            // Match `name: ...` inside the leading frontmatter block for both LF and CRLF.
            const replaced = md.replace(
                /^(---\r?\n(?:.*\r?\n)*?)name:[ \t]*[^\r\n]+/,
                `$1name: ${toName}`,
            );
            const parsed = parseSkillFrontmatter(replaced);
            if (parsed.name !== toName) {
                throw new Error(`failed to update SKILL.md frontmatter name to ${toName}`);
            }
            await writeFileAtomic(mdPath, replaced, 'utf8');
        } catch (err) {
            await fs.rename(toDir, fromDir).catch((rollbackErr) => {
                console.error(`[skills] failed to roll back rename ${toDir} -> ${fromDir}:`, rollbackErr);
            });
            throw err;
        }
    }

    async function moveScope({ name, fromScope, toScope }) {
        assertWritable();
        assertSafeSkillName(name);
        const fromDir = join(skillsRoot, encodeScopePath(fromScope), name);
        const toDir = join(skillsRoot, encodeScopePath(toScope), name);
        const fromStat = await statIfExists(fromDir);
        if (!fromStat?.isDirectory()) throw new Error(`source not found: ${name}`);
        if (await statIfExists(toDir)) throw new Error(`destination already has skill ${name}; resolve conflict first`);
        await fs.mkdir(join(toDir, '..'), { recursive: true });
        await fs.rename(fromDir, toDir);
    }

    // ──────────────────────────── writeFile / editFile ────────────────────────────

    async function writeFile({ scope, name, path: filePath, content, expectedSha256, expectAbsent = false }) {
        assertWritable();
        assertSafeSkillName(name);
        assertSafeFilePath(filePath);
        const skillDir = join(skillsRoot, encodeScopePath(scope), name);
        if (!await statIfExists(skillDir)) throw new Error(`skill not found: ${scopeLabel(scope)}:${name}`);
        const absFile = join(skillDir, filePath);

        if (expectAbsent && await statIfExists(absFile)) {
            throw refusal(`file already exists: ${filePath}`, SKILL_REFUSAL_CODES.FILE_EXISTS);
        }
        if (expectedSha256) {
            const current = await readFileIfExists(absFile);
            const currentHash = current ? sha256(current) : null;
            if (currentHash !== expectedSha256) {
                throw refusal(`sha256 mismatch (expected ${expectedSha256}, got ${currentHash || 'missing'})`, SKILL_REFUSAL_CODES.SHA256_MISMATCH);
            }
        }
        if (filePath === SKILL_MD) {
            const parsed = parseSkillFrontmatter(String(content ?? ''));
            if (parsed.name !== name) {
                throw new Error(`invalid SKILL.md frontmatter or name mismatch (expected ${name})`);
            }
        }

        await fs.mkdir(join(absFile, '..'), { recursive: true });
        await writeFileAtomic(absFile, content, 'utf8');
        return { sha256: sha256(Buffer.from(content)) };
    }

    async function editFile({ scope, name, path: filePath, oldString, newString, replaceAll = false }) {
        assertWritable();
        assertSafeSkillName(name);
        assertSafeFilePath(filePath);
        if (!oldString) throw new Error('oldString must be non-empty');
        const absFile = join(skillsRoot, encodeScopePath(scope), name, filePath);
        const current = await readFileIfExists(absFile, 'utf8');
        if (current === null) throw new Error(`file not found: ${filePath}`);

        const occurrences = current.split(oldString).length - 1;
        if (occurrences === 0) throw new Error(`oldString not found in ${filePath}`);
        if (occurrences > 1 && !replaceAll) {
            throw new Error(`multiple matches (${occurrences}); pass replaceAll: true to apply all`);
        }

        const next = replaceAll
            ? current.split(oldString).join(newString)
            : current.replace(oldString, () => newString);
        if (filePath === SKILL_MD) {
            const parsed = parseSkillFrontmatter(next);
            if (parsed.name !== name) {
                throw new Error(`invalid SKILL.md frontmatter or name mismatch (expected ${name})`);
            }
        }

        await writeFileAtomic(absFile, next, 'utf8');
        return {
            sha256: sha256(Buffer.from(next)),
            changesApplied: replaceAll ? occurrences : 1,
        };
    }

    /**
     * Delete a single file inside a skill. Refuses to delete SKILL.md (the
     * skill's manifest must always exist — use the skill-level `delete()`
     * to remove the whole directory). Empty parent directories are pruned
     * upward to avoid leaving stale folders behind, stopping at the skill
     * root.
     */
    async function deleteFileImpl({ scope, name, path: filePath }) {
        assertWritable();
        assertSafeSkillName(name);
        assertSafeFilePath(filePath);
        if (filePath === SKILL_MD) {
            throw new Error('cannot delete SKILL.md; delete the whole skill instead');
        }
        const skillDir = join(skillsRoot, encodeScopePath(scope), name);
        const absFile = join(skillDir, filePath);
        const exists = Boolean(await statIfExists(absFile));
        if (!exists) throw new Error(`file not found: ${filePath}`);
        await fs.unlink(absFile);

        // Prune empty ancestor directories up to (but not including) skillDir.
        // Use a separator-aware split so on POSIX `references/foo.md` →
        // ['references','foo.md'] and we walk up one level. We stop pruning
        // as soon as a non-empty directory shows up so we never touch siblings.
        const segs = filePath.split('/');
        segs.pop(); // drop the filename
        while (segs.length > 0) {
            const dir = join(skillDir, segs.join('/'));
            try {
                const entries = await fs.readdir(dir);
                if (entries.length === 0) {
                    await fs.rmdir(dir);
                    segs.pop();
                } else {
                    break;
                }
            } catch {
                // Race or missing dir — give up pruning, the file is already gone.
                break;
            }
        }
        return { ok: true };
    }

    /**
     * Rename / move a file within a skill. fromPath and toPath are both
     * skill-relative; if toPath has new parent directories they're created
     * on the fly, and empty source ancestors are pruned (mirrors deleteFile).
     * SKILL.md is excluded from both ends — renaming it would orphan the
     * manifest, and overwriting it via rename would bypass parseSkillFrontmatter.
     * Returns the destination's sha256 so the editor can update its
     * optimistic-lock cache without an extra read round-trip.
     */
    async function renameFile({ scope, name, fromPath, toPath }) {
        assertWritable();
        assertSafeSkillName(name);
        assertSafeFilePath(fromPath);
        assertSafeFilePath(toPath);
        if (fromPath === SKILL_MD) throw new Error('cannot rename SKILL.md');
        if (toPath === SKILL_MD) throw new Error('cannot overwrite SKILL.md via rename');
        if (fromPath === toPath) {
            // No-op rename — still return the current sha256 so callers can
            // refresh their lock cache.
            const skillDir = join(skillsRoot, encodeScopePath(scope), name);
            const buf = await fs.readFile(join(skillDir, fromPath));
            return { ok: true, path: toPath, sha256: sha256(buf) };
        }
        const skillDir = join(skillsRoot, encodeScopePath(scope), name);
        const fromAbs = join(skillDir, fromPath);
        const toAbs = join(skillDir, toPath);
        const fromStat = await statIfExists(fromAbs);
        if (!fromStat?.isFile()) throw new Error(`source file not found: ${fromPath}`);
        if (await statIfExists(toAbs)) throw new Error(`destination already exists: ${toPath}`);

        const toParent = dirname(toAbs);
        if (toParent !== skillDir) await fs.mkdir(toParent, { recursive: true });
        await fs.rename(fromAbs, toAbs);

        // Prune empty source ancestor directories (same logic as deleteFile).
        const fromSegs = fromPath.split('/');
        fromSegs.pop();
        while (fromSegs.length > 0) {
            const dir = join(skillDir, fromSegs.join('/'));
            try {
                const entries = await fs.readdir(dir);
                if (entries.length === 0) {
                    await fs.rmdir(dir);
                    fromSegs.pop();
                } else {
                    break;
                }
            } catch {
                break;
            }
        }

        const buf = await fs.readFile(toAbs);
        return { ok: true, path: toPath, sha256: sha256(buf) };
    }

    // ──────────────────────────── listFiles ────────────────────────────

    /**
     * Returns every file in the skill directory, sorted by relative path.
     * Used by the embed packer to walk a skill's contents for packaging.
     */
    async function listFiles({ scope, name }) {
        assertSafeSkillName(name);
        const skillDir = join(skillsRoot, encodeScopePath(scope), name);
        const skillStat = await statIfExists(skillDir);
        if (!skillStat?.isDirectory()) throw new Error(`skill not found: ${scopeLabel(scope)}:${name}`);
        const files = await walkSkillFiles(skillDir);
        const out = [];
        for (const f of files) {
            const buf = await fs.readFile(join(skillDir, f.relPath));
            out.push({ path: f.relPath, buffer: buf, isBinary: f.isBinary });
        }
        return out;
    }

    // ──────────────────────────── search ────────────────────────────

    /**
     * Substring-search a single file inside a skill, returning matching
     * snippets with surrounding context lines. Used by REST and the
     * skill_search agent tool. Case-insensitive.
     *
     * @param {object} opts
     * @param {object} opts.scope
     * @param {string} opts.name
     * @param {string} opts.query - substring to match (non-empty)
     * @param {string} [opts.path=SKILL.md] - file within the skill to search
     * @param {number} [opts.limit=10] - max number of hits to return
     * @param {number} [opts.contextLines=2] - lines of context above/below
     * @returns {Promise<{hits: Array<{path:string, lineStart:number, lineEnd:number, snippet:string}>}>}
     */
    async function search({ scope, name, query, path: filePath = SKILL_MD, limit = null, contextLines = 2 }) {
        assertSafeSkillName(name);
        if (filePath !== SKILL_MD) assertSafeFilePath(filePath);
        if (typeof query !== 'string' || query.length === 0) throw new Error('query required');
        const hasLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0;
        const result = await readFile({ scope, name, path: filePath });
        const lines = result.content.split('\n');
        const hits = [];
        const ql = query.toLowerCase();
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(ql)) {
                const start = Math.max(0, i - contextLines);
                const end = Math.min(lines.length, i + contextLines + 1);
                hits.push({
                    path: filePath,
                    lineStart: start + 1,
                    lineEnd: end,
                    snippet: lines.slice(start, end).join('\n'),
                });
                if (hasLimit && hits.length >= limit) break;
            }
        }
        return { hits };
    }

    // ──────────────────────────── readFile ────────────────────────────

    async function readFile({ scope, name, path: filePath = SKILL_MD, offset, limit }) {
        assertSafeSkillName(name);
        assertSafeFilePath(filePath);
        if (Number.isInteger(offset) && offset < 1) throw new Error('offset must be ≥1');
        if (Number.isInteger(limit) && limit < 0) throw new Error('limit must be ≥0');
        const absFile = join(skillsRoot, encodeScopePath(scope), name, filePath);
        const buf = await fs.readFile(absFile).catch((e) => {
            throw new Error(`cannot read ${filePath}: ${e.message}`);
        });
        if (isBinaryBuffer(buf)) throw new Error(`file is binary: ${filePath}`);

        const text = buf.toString('utf8');
        const allLines = text.split('\n');
        const totalLines = allLines.length;

        let slice = allLines;
        if (Number.isInteger(offset) || Number.isInteger(limit)) {
            const start = Math.max(0, (offset || 1) - 1);  // 1-based to 0-based
            const end = Number.isInteger(limit) ? start + limit : allLines.length;
            slice = allLines.slice(start, end);
        }
        const content = slice.join('\n');
        return { content, totalLines, sha256: sha256(buf) };
    }

    // ──────────────────────────── scope-level ops ────────────────────────────

    async function deleteScope(scope) {
        assertWritable();
        const scopePath = encodeScopePath(scope);
        const dir = join(skillsRoot, scopePath);
        await fs.rm(dir, { recursive: true, force: true });
    }

    async function assertDirMissing(dir, errMsg) {
        try {
            await fs.access(dir);
        } catch (e) {
            if (e.code === 'ENOENT') return; // good — doesn't exist
            throw e;
        }
        throw new Error(errMsg);
    }

    async function renameScope(scope, newName) {
        assertWritable();
        let toScope;
        if (scope.kind === 'orch-preset') {
            if (!newName || typeof newName !== 'object'
                || typeof newName.mode !== 'string' || typeof newName.name !== 'string') {
                throw new Error('invalid renameScope: orch-preset requires newName={mode, name}');
            }
            if (newName.mode !== scope.mode) {
                throw new Error('unsupported cross-mode rename (mode must match)');
            }
            toScope = { kind: 'orch-preset', mode: newName.mode, name: newName.name };
        } else if (scope.kind === 'preset') {
            if (typeof newName !== 'string' || newName.length === 0) {
                throw new Error('invalid renameScope: preset newName required as string');
            }
            toScope = { kind: 'preset', name: newName };
        } else if (scope.kind === 'character') {
            if (typeof newName !== 'string' || newName.length === 0) {
                throw new Error('invalid renameScope: character newName required as string');
            }
            toScope = { kind: 'character', characterFile: newName };
        } else {
            throw new Error(`unsupported renameScope for scope kind ${scope.kind}`);
        }
        const fromDir = join(skillsRoot, encodeScopePath(scope));
        const toDir = join(skillsRoot, encodeScopePath(toScope));
        await assertDirMissing(toDir, `renameScope: destination scope already exists: ${scopeLabel(toScope)}`);
        try {
            await fs.rename(fromDir, toDir);
        } catch (e) {
            if (e.code === 'ENOENT') {
                throw new Error(`renameScope: source scope not found: ${scopeLabel(scope)}`);
            }
            throw e;
        }
    }

    async function copyScope(fromScope, toScope) {
        assertWritable();
        if (fromScope.kind !== toScope.kind) {
            throw new Error(`invalid copyScope: kind mismatch (from=${fromScope.kind}, to=${toScope.kind})`);
        }
        if (fromScope.kind === 'orch-preset' && fromScope.mode !== toScope.mode) {
            throw new Error('unsupported cross-mode copy (mode must match)');
        }
        const fromDir = join(skillsRoot, encodeScopePath(fromScope));
        const toDir = join(skillsRoot, encodeScopePath(toScope));
        try {
            await fs.access(fromDir);
        } catch (e) {
            if (e.code === 'ENOENT') {
                throw new Error(`copyScope: source scope not found: ${scopeLabel(fromScope)}`);
            }
            throw e;
        }
        await assertDirMissing(toDir, `copyScope: destination scope already exists: ${scopeLabel(toScope)}`);
        await fs.cp(fromDir, toDir, { recursive: true });
    }

    return {
        list,
        inspect,
        get,
        previewInstall,
        install,
        delete: deleteSkill,
        rename,
        moveScope,
        writeFile,
        editFile,
        deleteFile: deleteFileImpl,
        renameFile,
        readFile,
        listFiles,
        listFileStats,
        search,
        deleteScope,
        renameScope,
        copyScope,
    };
}

export function resolveUserSkillScopeDir(userRoot, scope) {
    if (typeof userRoot !== 'string' || !userRoot.trim() || !isValidScope(scope)) {
        return null;
    }
    const skillsRoot = resolve(userRoot, 'skills');
    const dir = resolve(skillsRoot, encodeScopePath(scope));
    if (dir === skillsRoot || !isPathUnderParent(skillsRoot, dir)) {
        return null;
    }
    return dir;
}

export async function inspectUserSkillScope(userRoot, scope) {
    const dir = resolveUserSkillScopeDir(userRoot, scope);
    if (!dir) {
        return { dir: null, exists: false, skillsRepo: null };
    }
    let exists = false;
    try {
        await fs.access(dir);
        exists = true;
    } catch (e) {
        if (e.code !== 'ENOENT') {
            throw e;
        }
    }
    return {
        dir,
        exists,
        skillsRepo: createSkillRepository(userRoot),
    };
}
