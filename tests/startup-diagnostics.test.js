import { describe, test, expect, jest } from '@jest/globals';
import { createStartupDiagnostics } from '../public/scripts/lib/startup-diagnostics.js';
import { runStartupTasks } from '../public/scripts/lib/startup-runner.js';

describe('startup-diagnostics state machine', () => {
    test('tracks stages, tasks, extension steps, and persists snapshots for crash/hang recovery', () => {
        let clock = 1_700_000_000_000;
        const snapshots = [];
        const trail = [];

        const diagnostics = createStartupDiagnostics({
            now: () => clock,
            persistSnapshot: (json) => snapshots.push(JSON.parse(json)),
            pushTrail: (category, text) => trail.push({ category, text }),
        });

        diagnostics.begin();
        clock += 50;
        diagnostics.enterStage('core-ui');
        diagnostics.taskStart('core-ui', 'initWorldInfo');
        clock += 12;
        diagnostics.taskDone('core-ui', 'initWorldInfo');
        diagnostics.completeStage('core-ui');

        diagnostics.enterStage('extensions');
        diagnostics.recordExtensionDiscovery({ discoveredCount: 2, manifestCount: 2, missingManifests: [] });
        diagnostics.extensionStart('third-party/ext-a', 10);
        diagnostics.extensionStep('third-party/ext-a', 'style');
        clock += 20;
        diagnostics.extensionDone('third-party/ext-a');

        diagnostics.extensionStart('third-party/ext-b', 100);
        diagnostics.extensionStep('third-party/ext-b', 'script');
        clock += 15;
        diagnostics.extensionFailed('third-party/ext-b', new Error('syntax boom'));

        diagnostics.markExtensionSettingsLoaded();
        diagnostics.completeStage('extensions');
        diagnostics.markAppInitialized();
        diagnostics.markAppReady();
        diagnostics.complete();

        const final = diagnostics.getSnapshot();
        expect(final.schemaVersion).toBe(1);
        expect(final.status).toBe('completed_with_errors');
        expect(final.appInitialized).toBe(true);
        expect(final.appReady).toBe(true);
        expect(final.completedAt).toBeTruthy();

        expect(final.tasks).toEqual([
            expect.objectContaining({
                stage: 'core-ui',
                name: 'initWorldInfo',
                status: 'done',
                durationMs: 12,
                error: null,
            }),
        ]);

        expect(final.extensions.discoveredCount).toBe(2);
        expect(final.extensions.settingsLoadedEmitted).toBe(true);
        expect(final.extensions.items).toEqual([
            expect.objectContaining({
                name: 'third-party/ext-a',
                loadingOrder: 10,
                status: 'done',
                step: 'done',
                durationMs: 20,
                error: null,
            }),
            expect.objectContaining({
                name: 'third-party/ext-b',
                loadingOrder: 100,
                status: 'failed',
                step: 'failed',
                durationMs: 15,
                error: expect.stringContaining('syntax boom'),
            }),
        ]);

        // Snapshots persisted during extension step before completion so hangs are diagnosable
        expect(snapshots.some((snap) =>
            snap.extensions.items.some((item) => item.name === 'third-party/ext-b' && item.status === 'running' && item.step === 'script'),
        )).toBe(true);
        expect(snapshots[snapshots.length - 1]).toEqual(final);

        // Trail receives startup milestones and failures
        expect(trail.some((entry) => entry.category === 'startup' && entry.text.includes('ext-b') && entry.text.includes('syntax boom'))).toBe(true);
        expect(trail.some((entry) => entry.category === 'startup' && entry.text.includes('APP_READY'))).toBe(true);
    });

    test('records clean completed status when no task or extension failed', () => {
        const diagnostics = createStartupDiagnostics({ now: () => 1_700_000_000_000 });
        diagnostics.begin();
        diagnostics.markAppInitialized();
        diagnostics.markAppReady();
        diagnostics.complete();

        const snap = diagnostics.getSnapshot();
        expect(snap.status).toBe('completed');
        expect(snap.fatalError).toBeNull();
    });
});

describe('startup-runner task error isolation', () => {
    test('continues executing remaining tasks when one task throws synchronously or rejects asynchronously', async () => {
        const executed = [];
        const errors = [];
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const diagnostics = createStartupDiagnostics({ now: () => 1_700_000_000_000 });
        diagnostics.begin();

        const result = await runStartupTasks('core-ui', [
            {
                name: 'firstTask',
                run: () => { executed.push('first'); },
            },
            {
                name: 'syncBoom',
                run: () => {
                    executed.push('syncBoom');
                    throw new Error('sync exploded');
                },
            },
            {
                name: 'asyncBoom',
                run: async () => {
                    executed.push('asyncBoom');
                    throw new TypeError('async exploded');
                },
            },
            {
                name: 'initWorldInfo',
                run: () => { executed.push('initWorldInfo'); },
            },
        ], {
            diagnostics,
            onTaskError: (failure) => errors.push(failure),
        });

        consoleErrorSpy.mockRestore();

        expect(executed).toEqual(['first', 'syncBoom', 'asyncBoom', 'initWorldInfo']);
        expect(result.failures).toHaveLength(2);
        expect(result.failures.map((f) => f.name)).toEqual(['syncBoom', 'asyncBoom']);
        expect(errors).toHaveLength(2);

        const snap = diagnostics.getSnapshot();
        expect(snap.tasks.find((t) => t.name === 'syncBoom')).toEqual(
            expect.objectContaining({ status: 'failed', error: expect.stringContaining('sync exploded') }),
        );
        expect(snap.tasks.find((t) => t.name === 'asyncBoom')).toEqual(
            expect.objectContaining({ status: 'failed', error: expect.stringContaining('async exploded') }),
        );
        expect(snap.tasks.find((t) => t.name === 'initWorldInfo')).toEqual(
            expect.objectContaining({ status: 'done', error: null }),
        );
    });
});
