import { describe, test, expect, beforeEach, jest } from '@jest/globals';

describe('debug-export bridge routing and startup diagnostics', () => {
    beforeEach(() => {
        jest.resetModules();
        delete globalThis.window;
        delete globalThis.fetch;
        delete globalThis.toastr;
        delete globalThis.document;
        delete globalThis.URL;
        delete globalThis.navigator;
    });

    test('downloadDebugBundle flushes startup diagnostics before calling native exportDiagnosticsBundle', async () => {
        const callOrder = [];
        const writeStartupDiagnostics = jest.fn((json) => {
            callOrder.push(['write', JSON.parse(json)]);
        });
        const exportDiagnosticsBundle = jest.fn(() => {
            callOrder.push(['export']);
        });
        globalThis.window = {
            LukerAndroid: { writeStartupDiagnostics, exportDiagnosticsBundle },
        };
        globalThis.toastr = { success: jest.fn(), error: jest.fn() };
        globalThis.fetch = jest.fn(() => { throw new Error('should not call fetch'); });

        jest.unstable_mockModule('../public/script.js', () => ({
            getRequestHeaders: () => ({}),
        }));
        jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
            t: (strings) => strings[0],
        }));
        jest.unstable_mockModule('../public/scripts/frontend-log-manager.js', () => ({
            getFrontendLogsSnapshot: () => ({ entries: [], latestId: 0 }),
        }));

        const { startupDiagnostics } = await import('../public/scripts/lib/startup-diagnostics.js');
        startupDiagnostics.begin();
        startupDiagnostics.enterStage('core-ui');

        const mod = await import('../public/scripts/debug-export.js');
        callOrder.length = 0;
        await mod.downloadDebugBundle();

        expect(exportDiagnosticsBundle).toHaveBeenCalledTimes(1);
        expect(callOrder[0][0]).toBe('write');
        expect(callOrder[0][1]).toEqual(expect.objectContaining({
            schemaVersion: 1,
            currentStage: 'core-ui',
        }));
        expect(callOrder[1][0]).toBe('export');
        expect(globalThis.toastr.success).toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    test('downloadDebugBundle includes startupDiagnostics when falling through to /api/debug/export', async () => {
        globalThis.window = {};
        globalThis.toastr = { success: jest.fn(), error: jest.fn() };
        globalThis.navigator = { userAgent: 'ua', platform: 'p', language: 'en', onLine: true };
        globalThis.performance = { getEntriesByType: () => [] };
        const blob = { type: 'application/octet-stream' };
        const response = {
            ok: true,
            blob: jest.fn(() => Promise.resolve(blob)),
        };
        globalThis.fetch = jest.fn(() => Promise.resolve(response));
        const click = jest.fn();
        const removeChild = jest.fn();
        const anchor = { href: '', download: '', click };
        globalThis.document = {
            createElement: jest.fn(() => anchor),
            body: { appendChild: jest.fn(), removeChild },
        };
        globalThis.URL = { createObjectURL: jest.fn(() => 'blob:fake'), revokeObjectURL: jest.fn() };

        jest.unstable_mockModule('../public/script.js', () => ({
            getRequestHeaders: () => ({}),
        }));
        jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
            t: (strings) => strings[0],
        }));
        const getFrontendLogsSnapshot = jest.fn(() => ({ entries: [{ id: 1 }, { id: 301 }], latestId: 301 }));
        jest.unstable_mockModule('../public/scripts/frontend-log-manager.js', () => ({
            getFrontendLogsSnapshot,
        }));

        const { startupDiagnostics } = await import('../public/scripts/lib/startup-diagnostics.js');
        startupDiagnostics.begin();
        startupDiagnostics.enterStage('extensions');

        const mod = await import('../public/scripts/debug-export.js');
        await mod.downloadDebugBundle();

        expect(getFrontendLogsSnapshot).toHaveBeenCalledWith({ limit: Infinity });
        expect(globalThis.fetch).toHaveBeenCalledWith('/api/debug/export', expect.objectContaining({ method: 'POST' }));
        const sentPayload = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
        expect(sentPayload.frontendLogs).toEqual([{ id: 1 }, { id: 301 }]);
        expect(sentPayload.startupDiagnostics).toEqual(expect.objectContaining({
            schemaVersion: 1,
            currentStage: 'extensions',
        }));
        expect(click).toHaveBeenCalledTimes(1);
    });

    test('downloadDebugBundle routes to LukerHarmony.exportDiagnosticsBundle when present', async () => {
        const exportDiagnosticsBundle = jest.fn();
        globalThis.window = {
            LukerHarmony: { exportDiagnosticsBundle },
        };
        globalThis.toastr = { success: jest.fn(), error: jest.fn() };
        globalThis.fetch = jest.fn(() => { throw new Error('should not call fetch'); });

        jest.unstable_mockModule('../public/script.js', () => ({
            getRequestHeaders: () => ({}),
        }));
        jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
            t: (strings) => strings[0],
        }));
        jest.unstable_mockModule('../public/scripts/frontend-log-manager.js', () => ({
            getFrontendLogsSnapshot: () => ({ entries: [], latestId: 0 }),
        }));

        const mod = await import('../public/scripts/debug-export.js');
        await mod.downloadDebugBundle();

        expect(exportDiagnosticsBundle).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.success).toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
});
