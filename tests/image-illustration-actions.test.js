// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import { collectChatIllustrations } from '../public/scripts/extensions/stable-diffusion/illustration/actions-core.js';
import { buildImageTag } from '../public/scripts/extensions/stable-diffusion/illustration/message.js';
import { createIllustrationRecord, appendIllustrationRecords } from '../public/scripts/extensions/stable-diffusion/illustration/records.js';

function buildChatFixture() {
    const recOldParent = createIllustrationRecord({
        id: 'ill_A_old',
        prompt: 'old ancestor version not rendered',
        imageUrl: '/user/images/a_old.png',
        createdAt: 10,
    });
    const recA = createIllustrationRecord({
        id: 'ill_A',
        prompt: 'harbor lantern at dusk',
        imageUrl: '/user/images/a1.png',
        parentId: 'ill_A_old',
        anchorAfter: 'Intro',
        anchorBefore: 'Middle',
        createdAt: 20,
    });
    const recB = createIllustrationRecord({
        id: 'ill_B',
        prompt: 'moonlit pier in fog',
        imageUrl: '/user/images/b1.png',
        anchorAfter: 'Middle',
        anchorBefore: 'End',
        createdAt: 30,
    });
    const recFailed = createIllustrationRecord({
        id: 'fail_X',
        prompt: 'broken storm clouds',
        status: 'failed',
        error: 'timeout',
        anchorAfter: 'Storm',
        anchorBefore: 'Clears',
        createdAt: 40,
    });
    const recCPrev = createIllustrationRecord({
        id: 'ill_C_v1',
        prompt: 'sunlit courtyard v1',
        imageUrl: '/user/images/c0.png',
        createdAt: 50,
    });
    const recC = createIllustrationRecord({
        id: 'ill_C',
        prompt: 'sunlit courtyard v2',
        imageUrl: '/user/images/c1.png',
        parentId: 'ill_C_v1',
        anchorAfter: 'Morning',
        anchorBefore: 'Arrives',
        createdAt: 60,
    });

    const tagA = buildImageTag({ id: recA.id, imageUrl: recA.imageUrl, prompt: recA.prompt, width: 100 });
    const tagB = buildImageTag({ id: recB.id, imageUrl: recB.imageUrl, prompt: recB.prompt, width: 100 });
    const tagC = buildImageTag({ id: recC.id, imageUrl: recC.imageUrl, prompt: recC.prompt, width: 100 });

    const mes0 = `Intro ${tagA} Middle ${tagB} End`;
    const msg0 = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 1,
        original_avatar: 'n.png',
        mes: mes0,
        swipe_id: 0,
        swipes: [mes0],
        swipe_info: [{ extra: { illustrations: [recOldParent, recA, recB] } }],
        extra: { illustrations: [recOldParent, recA, recB] },
    };
    const msg1 = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 2,
        original_avatar: 'n.png',
        mes: 'Storm Clears',
        swipe_id: 0,
        swipes: ['Storm Clears'],
        swipe_info: [{ extra: {} }],
        extra: {},
    };
    appendIllustrationRecords(msg1, [recFailed]);

    const mes2 = `Morning ${tagC} Arrives`;
    const msg2 = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 3,
        original_avatar: 'n.png',
        mes: mes2,
        swipe_id: 0,
        swipes: [mes2],
        swipe_info: [{ extra: { illustrations: [recCPrev, recC] } }],
        extra: { illustrations: [recCPrev, recC] },
    };

    return { chat: [msg0, msg1, msg2], msg0 };
}

describe('collectChatIllustrations', () => {
    test('collectChatIllustrations returns only currently displayed ready illustrations in chat and inline order', () => {
        const fx = buildChatFixture();
        // Inject a duplicate tag for ill_A inside message 0 to confirm deduplication.
        fx.msg0.mes = `${fx.msg0.mes} <img src="/user/images/a1.png" data-illustration-id="ill_A">`;

        const items = collectChatIllustrations(fx.chat);

        expect(items.map(item => ({ messageId: item.messageId, id: item.record.id }))).toEqual([
            { messageId: 0, id: 'ill_A' },
            { messageId: 0, id: 'ill_B' },
            { messageId: 2, id: 'ill_C' },
        ]);
    });
});
