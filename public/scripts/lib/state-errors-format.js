export function formatHttpErrorHint(status, statusText, bodyExcerpt) {
    const head = `HTTP ${Number(status) || '?'}: ${String(statusText || '').trim()}`;
    const body = String(bodyExcerpt || '');
    return body ? `${head} - ${body}` : head;
}

export function formatTransportErrorHint(errorMessage) {
    const msg = errorMessage == null ? 'unknown' : String(errorMessage);
    return `fetch failed: ${msg}`;
}

export function formatConflictHint(retries) {
    const n = Number(retries) || 0;
    return `HTTP 409 after ${n} retry — another writer raced; re-read and try again`;
}

export function formatValidationArgsHint(field, detail) {
    return `${String(field || 'arg').trim()} ${String(detail || 'invalid').trim()}`;
}

export function formatValidationTargetHint(detail) {
    return String(detail || 'target unresolvable').trim();
}
