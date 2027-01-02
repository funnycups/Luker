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

export {
    EPOCH_SECONDS_LOWER_BOUND,
    EPOCH_SECONDS_UPPER_BOUND,
    normalizeChatTimestampMs,
} from '../../../public/scripts/lib/chat-timestamp.js';
