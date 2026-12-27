import { UnreadableResourceError } from '../errors.js';

export function parseChatJson(raw, location) {
    try {
        return JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    } catch {
        throw new UnreadableResourceError('chat', `Unreadable chat data at ${location}: invalid JSON`);
    }
}

export function chatLocation(key, namespace) {
    const address = `${key.handle}/${key.charDir ?? ''}/${key.name ?? key.groupId}`;
    return namespace === undefined ? address : `${address} namespace ${namespace}`;
}

export function parseChatHeader(raw, key) {
    const location = chatLocation(key, 'header');
    const parsed = parseChatJson(raw, location);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new UnreadableResourceError('chat', `Unreadable chat header at ${location}: expected an object`);
    }
    return parsed;
}

export function parseChatDocument(raw, key) {
    const location = chatLocation(key);
    const parsed = parseChatJson(raw, location);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || !parsed.header || typeof parsed.header !== 'object' || Array.isArray(parsed.header)
        || !Array.isArray(parsed.body)) {
        throw new UnreadableResourceError('chat', `Unreadable chat document at ${location}: expected an object header and message array`);
    }
    return parsed;
}

export function chatHeaderWithIntegrity(record) {
    return {
        ...record.header,
        chat_metadata: { ...(record.header.chat_metadata ?? {}), integrity: record.integrity },
    };
}

// Unix epoch range [1e8, 1e11) unambiguously identifies second-precision
// timestamps between 1973-03-03T09:46:40Z (1e8 s) and 5138-11-16T09:46:40Z
// (1e11 s). Multiplying by 1000 maps [1e8, 1e11) onto [1e11, 1e14), which is
// the millisecond representation of the exact same calendar span and does not
// overlap [1e8, 1e11), making normalization deterministic and strictly idempotent.
export const EPOCH_SECONDS_LOWER_BOUND = 100_000_000;
export const EPOCH_SECONDS_UPPER_BOUND = 100_000_000_000;

export function normalizeChatTimestampMs(timestamp) {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
        return timestamp;
    }
    if (timestamp >= EPOCH_SECONDS_LOWER_BOUND && timestamp < EPOCH_SECONDS_UPPER_BOUND) {
        return timestamp * 1000;
    }
    return timestamp;
}
