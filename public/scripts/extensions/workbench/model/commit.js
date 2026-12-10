// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AI 迭代保存与撤销规则（不依赖 Luker DOM）：部分提交冲突汇报、世界书读写校验。

import { i18nFormat } from '../i18n.js';
import { BOOK_META, applyBookOps, bookUnits } from './adapters.js';
import { SourceError } from '../../../lens-shared/model/errors.js';
import { conflictsLeftAlone, requireApplied, writeFields } from '../../../lens-shared/model/patch.js';

const parseBookKey = (key) => key.match(/^wi:(.*):([^:]+)$/)?.[2];

/** Throws unless a book read back as a real book with entries to work on. */
function requireBook(book, name, count) {
    if (!book || typeof book.entries !== 'object' || book.entries === null) {
        throw new SourceError('read-failed', i18nFormat('Could not read "${0}", so nothing was changed', name));
    }
    if (count > 0 && !Object.keys(book.entries).length) {
        throw new SourceError('book-empty', i18nFormat('"${0}" reads as empty but had entries before, so nothing was written', name));
    }
    return book;
}

async function commitBook(name, ops, baseCount, io) {
    let lastCount = 0;
    let requiredCount = baseCount;
    const result = await writeFields({
        async read() {
            const book = requireBook(await io.readBook(name), name, requiredCount);
            lastCount = Object.keys(book.entries).length;
            return book;
        },
        units: (book) => bookUnits(name, book),
        apply: applyBookOps,
        write: (next) => io.saveBook(name, next),
    }, ops);
    // What undo may expect to find: entries this record did not touch.
    const touched = result.written.filter(op => op.kind !== 'add' && parseBookKey(op.key) !== BOOK_META).length;
    requiredCount = Math.max(0, lastCount - touched) + result.written.filter(op => op.kind === 'change' && parseBookKey(op.key) !== BOOK_META).length;
    return result;
}

/**
 * Saves card edits, then each book's field changes. The outcome is tracked
 * per unit, and only writes that reached storage count as applied.
 * @param {{ cardEdits: object[], bookOps: Record<string, object[]>, baseCounts: Record<string, number>, keyOf: Map<object, string> }} batch
 * @param {{ commitCard, readBook, saveBook }} io
 * @returns {Promise<{ applied: string[], skipped: { key: string, reason: string }[], failure: string, undo: () => Promise<void> }>}
 */
export async function commitCardAndBooks({ cardEdits, bookOps, baseCounts = {}, keyOf }, io) {
    const applied = [];
    const skipped = [];
    const steps = [];
    let failure = null;

    if (cardEdits.length) {
        try {
            const res = await io.commitCard(cardEdits);
            const conflicts = new Map((res?.conflicts || []).map(c => [c.edit, c.reason]));
            const done = new Set(res?.alreadyDone || []);
            const written = [];
            for (const e of cardEdits) {
                if (conflicts.has(e)) skipped.push({ key: keyOf.get(e), reason: conflicts.get(e) });
                // Luker's character list can hold a failed write, so "already
                // there" does not prove the value was saved.
                else if (!res?.persisted || done.has(e)) skipped.push({ key: keyOf.get(e), reason: 'not-saved' });
                else { applied.push(keyOf.get(e)); written.push(e); }
            }
            if (written.length) {
                const inverse = written.map(e => ({ op: 'set', path: e.path, oldValue: e.newValue, newValue: e.oldValue }));
                let pending = inverse;
                steps.push(async () => {
                    const result = await io.commitCard(pending);
                    const unresolved = new Set([...(result.conflicts || []).map(c => c.edit), ...(result.alreadyDone || [])]);
                    if (result.persisted) pending = pending.filter(e => unresolved.has(e));
                    return pending.length;
                });
            }
        } catch (err) {
            failure = err;
            for (const e of cardEdits) skipped.push({ key: keyOf.get(e), reason: 'failed' });
        }
    }
    for (const [book, ops] of Object.entries(bookOps)) {
        if (!ops.length) continue;
        if (failure) {
            for (const op of ops) skipped.push({ key: op.key, reason: 'failed' });
            continue;
        }
        try {
            const result = await commitBook(book, ops, baseCounts[book] || 0, io);
            applied.push(...result.applied);
            skipped.push(...result.skipped);
            if (result.written.length) steps.push(() => result.revert());
        } catch (err) {
            failure = err;
            for (const op of ops) skipped.push({ key: op.key, reason: 'failed' });
        }
    }

    if (!applied.length) {
        if (failure) throw failure;
        requireApplied({ applied, skipped });
    }
    return {
        applied,
        skipped,
        failure: failure ? String(failure.message || failure) : '',
        async undo() {
            let conflicts = 0;
            let error = null;
            for (const step of [...steps].reverse()) {
                try { conflicts += await step(); } catch (err) { error ||= err; }
            }
            if (error) throw error;
            if (conflicts) throw conflictsLeftAlone(conflicts);
        },
    };
}
