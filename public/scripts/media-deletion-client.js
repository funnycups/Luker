// SPDX-License-Identifier: AGPL-3.0-or-later

export const MEDIA_GC_ACTION = {
    DELETE: 'delete',
    SKIP: 'skip',
    CANCEL: 'cancel',
};

/**
 * Pure transport client factory for `/api/media/*` candidate discovery and deletion.
 *
 * @param {{
 *   getRequestHeaders?: () => Record<string, string>,
 *   fetchImpl?: typeof fetch,
 * }} [deps]
 */
export function createMediaDeletionClient({
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
    /**
     * Fetch associated media and bound lorebook candidates for a chat, character, or batch character deletion.
     * @param {{
     *   scope: 'chat'|'character'|'characters',
     *   avatars?: string[],
     *   includeChats?: boolean,
     *   avatar?: string,
     *   char_dir?: string,
     *   chat_name?: string,
     *   is_group?: boolean,
     * } & Record<string, unknown>} payload
     * @returns {Promise<{
     *   groups: Array<{kind: string, items: Array<{path: string, size: number}>}>,
     *   notes: string[],
     *   byAvatar?: Record<string, string[]>,
     *   boundLorebooks?: {
     *     chatBound: Array<{name: string, chats: string[], avatar: string}>,
     *     characterImported: Array<{name: string, avatar: string}>,
     *   },
     * }>}
     */
    async function fetchMediaDeletionCandidates(payload) {
        if (payload?.scope === 'characters' && Array.isArray(payload.avatars) && payload.avatars.length === 0) {
            return {
                groups: [],
                notes: [],
                byAvatar: {},
                boundLorebooks: {
                    chatBound: [],
                    characterImported: [],
                },
            };
        }
        const response = await fetchImpl('/api/media/deletion-candidates', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            throw new Error(`deletion-candidates failed with status ${response.status}`);
        }
        const data = await response.json();
        const result = {
            ...data,
            groups: Array.isArray(data?.groups) ? data.groups : [],
            notes: Array.isArray(data?.notes) ? data.notes : [],
        };
        if (payload?.scope === 'characters' || data?.byAvatar !== undefined) {
            result.byAvatar = (data?.byAvatar && typeof data.byAvatar === 'object' && !Array.isArray(data.byAvatar))
                ? data.byAvatar
                : {};
        }
        if (payload?.scope === 'characters' || data?.boundLorebooks !== undefined) {
            result.boundLorebooks = {
                chatBound: Array.isArray(data?.boundLorebooks?.chatBound) ? data.boundLorebooks.chatBound : [],
                characterImported: Array.isArray(data?.boundLorebooks?.characterImported) ? data.boundLorebooks.characterImported : [],
            };
        }
        return result;
    }

    /**
     * Delete explicitly selected media files.
     * @param {string[]} paths Client-relative paths returned by the candidate endpoint
     */
    async function deleteMediaFiles(paths) {
        const response = await fetchImpl('/api/media/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ paths }),
        });
        if (!response.ok) {
            throw new Error(`media delete failed with status ${response.status}`);
        }
        return response.json();
    }

    return {
        fetchMediaDeletionCandidates,
        deleteMediaFiles,
    };
}
