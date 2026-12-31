import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { createRendererCaptureClient } from '../public/scripts/renderer-capture-client-core.js';

describe('renderer capture client', () => {
    let fetchMock;
    let headers;
    let client;

    beforeEach(() => {
        fetchMock = jest.fn();
        headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'token' };
        client = createRendererCaptureClient({
            getRequestHeaders: () => headers,
            fetchImpl: fetchMock,
        });
    });

    test('reads the capture status with the request headers', async () => {
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ nodeHeapAvailable: true }) });

        const status = await client.readCaptureStatus();

        expect(status).toEqual({ nodeHeapAvailable: true });
        expect(fetchMock).toHaveBeenCalledWith('/api/debug/capture/status', { headers });
    });

    test('posts a backend node heap capture and reads node memory stats', async () => {
        fetchMock
            .mockResolvedValueOnce({ ok: true, json: async () => ({ name: 'luker-node-heap-1.heapsnapshot', bytes: 100 }) })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ memoryUsage: { rss: 1024 } }) });

        const snap = await client.requestNodeHeapSnapshot();
        const mem = await client.readNodeMemoryStats();

        expect(snap).toEqual({ name: 'luker-node-heap-1.heapsnapshot', bytes: 100 });
        expect(mem).toEqual({ memoryUsage: { rss: 1024 } });
        expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/debug/capture/node-heap', { method: 'POST', headers });
        expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/debug/capture/memory', { headers });
    });

    test('surfaces the server error message', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'a snapshot is already running' }) });

        await expect(client.requestNodeHeapSnapshot()).rejects.toThrow('a snapshot is already running');
    });

    test('reports the status code when the body carries no error', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

        await expect(client.requestNodeHeapSnapshot()).rejects.toThrow('backend capture request failed: 500');
    });
});
