// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';

import {
    askTools,
    readLabel,
    runAsk,
} from '../../public/scripts/extensions/workbench/model/ask.js';
import { BUILTIN_AGENT_TOOL_NAMES } from '../../public/scripts/extensions/workbench/model/custom-tools.js';
import { ZH_CN, ZH_TW } from '../../public/scripts/extensions/workbench/i18n.js';

describe('Workbench wb_perf_report tool', () => {
    test('registers wb_perf_report as built-in tool with snapshot/profile schema and localized read labels', () => {
        expect(BUILTIN_AGENT_TOOL_NAMES).toContain('wb_perf_report');
        const tools = askTools();
        const perfTool = tools.find((t) => t.function?.name === 'wb_perf_report');
        expect(perfTool).toBeDefined();
        expect(perfTool.function.parameters.properties.mode.enum).toEqual(['snapshot', 'profile']);
        expect(perfTool.function.parameters.properties.duration_ms.type).toBe('number');
        expect(perfTool.function.parameters.required).toEqual([]);
        expect(perfTool.function.parameters.additionalProperties).toBe(false);

        const label = readLabel('wb_perf_report');
        expect(label).toBe('Inspect performance');
        expect(ZH_CN['Inspect performance']).toBeTruthy();
        expect(ZH_TW['Inspect performance']).toBeTruthy();
    });

    test('routes wb_perf_report tool calls through Page Bridge perf_report action', async () => {
        const pageActionCalls = [];
        const ac = new AbortController();
        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            }
            if (url === '/api/ai/turns/finalize') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        const script = [
            {
                text: 'Running profile check',
                calls: [{ id: 'perf_1', name: 'wb_perf_report', args: { mode: 'profile', duration_ms: 2000 } }],
            },
            {
                text: 'Profile complete.',
                calls: [],
            },
        ];

        const res = await runAsk({
            question: 'Inspect page performance',
            fetchFn,
            signal: ac.signal,
            context: { getRequestHeaders: () => ({}) },
            runPageAction: async (req) => {
                pageActionCalls.push(req);
                return { ok: true, mode: 'profile', report: { schemaVersion: 1 } };
            },
            request: async () => script.shift(),
        });

        expect(res.answer).toBe('Profile complete.');
        expect(pageActionCalls).toHaveLength(1);
        expect(pageActionCalls[0]).toMatchObject({
            action: 'perf_report',
            params: { mode: 'profile', duration_ms: 2000 },
            signal: ac.signal,
        });
    });
});
