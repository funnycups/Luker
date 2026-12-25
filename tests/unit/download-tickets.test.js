import { afterEach, describe, expect, test } from '@jest/globals';

import { createDownloadTicketStore } from '../../src/download-tickets.js';

describe('createDownloadTicketStore', () => {
    /** @type {Array<{ dispose: () => void }>} */
    const stores = [];

    function makeStore(options = {}) {
        const store = createDownloadTicketStore({ cleanupIntervalMs: 0, ...options });
        stores.push(store);
        return store;
    }

    afterEach(() => {
        while (stores.length > 0) {
            stores.pop().dispose();
        }
    });

    test('creates a 64-hex ticket and transitions pending -> streaming -> done', () => {
        let clock = 1_000;
        const store = makeStore({ now: () => clock });

        const created = store.create({
            ownerHandle: 'alice',
            fileName: 'alice-backup.zip',
            payload: { handle: 'alice', selection: { settings: true } },
        });

        expect(created.ticket).toMatch(/^[a-f0-9]{64}$/);
        expect(created.fileName).toBe('alice-backup.zip');

        const initial = store.getStatus(created.ticket, 'alice');
        expect(initial).toEqual({
            ok: true,
            status: {
                status: 'pending',
                bytesWritten: 0,
                fileName: 'alice-backup.zip',
                error: null,
            },
        });

        const claimed = store.claim(created.ticket, 'alice');
        expect(claimed.ok).toBe(true);
        expect(claimed.entry.payload).toEqual({ handle: 'alice', selection: { settings: true } });

        clock += 500;
        store.updateProgress(created.ticket, 4096);
        expect(store.getStatus(created.ticket, 'alice')).toEqual({
            ok: true,
            status: {
                status: 'streaming',
                bytesWritten: 4096,
                fileName: 'alice-backup.zip',
                error: null,
            },
        });

        clock += 500;
        store.markDone(created.ticket, 8192);
        expect(store.getStatus(created.ticket, 'alice')).toEqual({
            ok: true,
            status: {
                status: 'done',
                bytesWritten: 8192,
                fileName: 'alice-backup.zip',
                error: null,
            },
        });

        // Terminal state cannot be overwritten by late abort/error callbacks.
        store.markAborted(created.ticket, 100);
        store.markError(created.ticket, 'late error');
        expect(store.getStatus(created.ticket, 'alice').status.status).toBe('done');
    });

    test('enforces single-use claim and owner isolation', () => {
        const store = makeStore();
        const { ticket } = store.create({
            ownerHandle: 'alice',
            fileName: 'alice.zip',
            payload: { handle: 'alice' },
        });

        expect(store.getStatus(ticket, 'bob')).toMatchObject({ ok: false, status: 403 });
        expect(store.peek(ticket, 'bob')).toMatchObject({ ok: false, status: 403 });
        expect(store.claim(ticket, 'bob')).toMatchObject({ ok: false, status: 403 });

        const peeked = store.peek(ticket, 'alice');
        expect(peeked.ok).toBe(true);
        expect(peeked.entry.status).toBe('pending');

        expect(store.claim(ticket, 'alice').ok).toBe(true);
        expect(store.peek(ticket, 'alice')).toMatchObject({ ok: false, status: 410 });
        expect(store.claim(ticket, 'alice')).toMatchObject({ ok: false, status: 410 });
        expect(store.claim('not-a-valid-ticket', 'alice')).toMatchObject({ ok: false, status: 404 });
    });

    test('expires unclaimed pending tickets after pendingTtlMs', () => {
        let clock = 10_000;
        const store = makeStore({ now: () => clock, pendingTtlMs: 5_000 });
        const { ticket } = store.create({
            ownerHandle: 'alice',
            fileName: 'alice.zip',
            payload: {},
        });

        clock += 5_001;
        expect(store.getStatus(ticket, 'alice')).toMatchObject({ ok: false, status: 410 });

        const second = store.create({
            ownerHandle: 'alice',
            fileName: 'alice-2.zip',
            payload: {},
        });
        clock += 5_001;
        expect(store.claim(second.ticket, 'alice')).toMatchObject({ ok: false, status: 410 });
    });

    test('never expires or sweeps an actively streaming download regardless of duration', () => {
        let clock = 10_000;
        const store = makeStore({ now: () => clock, pendingTtlMs: 5_000, completedTtlMs: 2_000 });
        const { ticket } = store.create({
            ownerHandle: 'alice',
            fileName: 'huge-backup.zip',
            payload: {},
        });

        expect(store.claim(ticket, 'alice').ok).toBe(true);

        // Advance well past both pendingTtlMs and completedTtlMs to mirror a multi-hour archive.
        clock += 3_600_000;
        store.sweep();
        store.updateProgress(ticket, 500_000_000);

        expect(store.getStatus(ticket, 'alice')).toEqual({
            ok: true,
            status: {
                status: 'streaming',
                bytesWritten: 500_000_000,
                fileName: 'huge-backup.zip',
                error: null,
            },
        });

        store.markDone(ticket, 900_000_000);
        clock += 2_001;
        store.sweep();
        expect(store.getStatus(ticket, 'alice')).toMatchObject({ ok: false, status: 404 });
    });

    test('records error and aborted states cleanly', () => {
        const store = makeStore();

        const t1 = store.create({ ownerHandle: 'alice', fileName: 'a.zip', payload: {} });
        store.claim(t1.ticket, 'alice');
        store.markError(t1.ticket, 'disk read failed');
        expect(store.getStatus(t1.ticket, 'alice').status).toEqual({
            status: 'error',
            bytesWritten: 0,
            fileName: 'a.zip',
            error: 'disk read failed',
        });

        const t2 = store.create({ ownerHandle: 'alice', fileName: 'b.zip', payload: {} });
        store.claim(t2.ticket, 'alice');
        store.updateProgress(t2.ticket, 1024);
        store.markAborted(t2.ticket, 1024);
        expect(store.getStatus(t2.ticket, 'alice').status).toEqual({
            status: 'aborted',
            bytesWritten: 1024,
            fileName: 'b.zip',
            error: null,
        });
    });

    test('cancels pending and streaming tickets, enforces owner isolation, and invokes abortHandler once', () => {
        const store = makeStore();

        // Pending ticket cancellation prevents subsequent claim.
        const pending = store.create({ ownerHandle: 'alice', fileName: 'pending.zip', payload: {} });
        expect(store.cancel(pending.ticket, 'bob')).toMatchObject({ ok: false, status: 403 });
        expect(store.cancel(pending.ticket, 'alice')).toEqual({
            ok: true,
            status: {
                status: 'aborted',
                bytesWritten: 0,
                fileName: 'pending.zip',
                error: null,
            },
        });
        expect(store.claim(pending.ticket, 'alice')).toMatchObject({ ok: false, status: 410 });

        // Streaming ticket cancellation invokes the registered abortHandler exactly once.
        const streaming = store.create({ ownerHandle: 'alice', fileName: 'stream.zip', payload: {} });
        expect(store.claim(streaming.ticket, 'alice').ok).toBe(true);
        let abortCount = 0;
        expect(store.setAbortHandler(streaming.ticket, () => { abortCount += 1; })).toBe(true);
        store.updateProgress(streaming.ticket, 2048);

        expect(store.cancel(streaming.ticket, 'bob')).toMatchObject({ ok: false, status: 403 });
        expect(abortCount).toBe(0);

        expect(store.cancel(streaming.ticket, 'alice')).toEqual({
            ok: true,
            status: {
                status: 'aborted',
                bytesWritten: 2048,
                fileName: 'stream.zip',
                error: null,
            },
        });
        expect(abortCount).toBe(1);

        // Idempotent second cancel does not re-invoke abortHandler.
        expect(store.cancel(streaming.ticket, 'alice').status.status).toBe('aborted');
        expect(abortCount).toBe(1);

        // Registering an abortHandler after cancellation invokes it immediately.
        let lateAbortCount = 0;
        expect(store.setAbortHandler(streaming.ticket, () => { lateAbortCount += 1; })).toBe(false);
        expect(lateAbortCount).toBe(1);

        // Done tickets keep their terminal state on late cancel.
        const finished = store.create({ ownerHandle: 'alice', fileName: 'done.zip', payload: {} });
        store.claim(finished.ticket, 'alice');
        store.markDone(finished.ticket, 512);
        expect(store.cancel(finished.ticket, 'alice')).toEqual({
            ok: true,
            status: {
                status: 'done',
                bytesWritten: 512,
                fileName: 'done.zip',
                error: null,
            },
        });
    });
});
