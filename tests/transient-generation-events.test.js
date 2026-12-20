// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { appendDeliveryEvent, releaseTaskPayloadBuffers } from '../src/ws-delivery/task-store.js';

describe('delivery event retention', () => {
    test.each([false, true])('private=%s retains full in-flight event stream without head truncation', isPrivate => {
        const task = {
            id: 'event-retention',
            events: [],
            lastSeq: 0,
            _payloadBytes: 0,
            ...(isPrivate ? { transientSessionId: 'owned-attempt' } : {}),
        };
        try {
            for (let sequence = 1; sequence <= 8001; sequence++) {
                appendDeliveryEvent(task, { kind: 'chunk', data: `event-${sequence}` });
            }
            expect(task.lastSeq).toBe(8001);
            expect(task.events).toHaveLength(8001);
            expect(task.events[0]).toMatchObject({ seq: 1 });
            expect(task.events.at(-1)).toMatchObject({ seq: 8001, data: { kind: 'chunk', data: 'event-8001' } });
        } finally {
            releaseTaskPayloadBuffers(task);
        }
    });
});
