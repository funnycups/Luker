import { escapeHtml } from './html-escape.js';
import { t } from '../i18n.js';

export const HOST_NOT_WHITELISTED_ERROR = 'host_not_whitelisted';

/**
 * Parses a JSON error body from a non-OK Response if present.
 *
 * @param {Response} response Fetch response
 * @returns {Promise<Record<string, any> | null>} Parsed payload or null
 */
export async function readImportErrorPayload(response) {
    if (!response || response.ok) {
        return null;
    }

    const contentType = response.headers?.get?.('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
        return null;
    }

    try {
        const parsed = await response.json();
        return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Builds the localized HTML confirmation content for an unwhitelisted import host.
 *
 * @param {Record<string, any>} payload Structured 403 error payload from server
 * @returns {string} Escaped HTML markup
 */
function buildApprovalDialogHtml(payload) {
    const hostCode = `<code>${escapeHtml(String(payload.host || ''))}</code>`;
    const parts = [];

    if (payload.isRedirect) {
        parts.push(`<p>${t`This import redirected to ${hostCode}, which is not in the allowed import domains.`}</p>`);
    } else {
        parts.push(`<p>${t`${hostCode} is not in the allowed import domains.`}</p>`);
    }

    if (payload.protocol === 'http:') {
        parts.push(`<p><strong>${t`Warning: This link uses unencrypted HTTP. Content fetched over HTTP can be intercepted or modified in transit.`}</strong></p>`);
    }

    parts.push(`<p>${t`Only approve domains you trust. Third-party extensions can also trigger external import requests.`}</p>`);

    if (payload.envLocked) {
        const envKeyCode = `<code>${escapeHtml(String(payload.envKey || 'whitelistImportDomains'))}</code>`;
        parts.push(`<p><small>${t`Permanent changes are disabled because whitelistImportDomains is controlled by an environment variable (${envKeyCode}). You can still allow this domain once.`}</small></p>`);
    }

    return parts.join('');
}

/**
 * Executes an import fetch with interactive host-whitelist approval when the
 * server responds with 403 `host_not_whitelisted`.
 *
 * @param {(approvedHosts: string[]) => Promise<Response>} performFetch Executes the import request with any one-time approved hosts
 * @param {object} deps
 * @param {(header: string, html: string, options: object) => Promise<number | null>} deps.confirmPopup Popup confirmation function
 * @param {{ AFFIRMATIVE: number, NEGATIVE: number, CANCELLED: null, CUSTOM1: number }} deps.popupResults Popup result enum
 * @param {(message: string, title?: string) => void} deps.notifyError Error toast function
 * @param {typeof fetch} [deps.fetchImpl=fetch] Fetch implementation for admin whitelist save
 * @param {() => Record<string, string>} deps.getRequestHeaders Request headers factory (includes CSRF token)
 * @returns {Promise<{
 *   response: Response,
 *   errorPayload: Record<string, any> | null,
 *   cancelled: boolean,
 *   blocked: boolean,
 *   approvalError: boolean,
 * }>}
 */
export async function fetchWithImportHostApproval(performFetch, {
    confirmPopup,
    popupResults,
    notifyError,
    fetchImpl = fetch,
    getRequestHeaders,
}) {
    /** @type {string[]} */
    const approvedHosts = [];
    /** @type {Set<string>} */
    const previouslyApproved = new Set();

    while (true) {
        const response = await performFetch([...approvedHosts]);
        if (response.ok) {
            return {
                response,
                errorPayload: null,
                cancelled: false,
                blocked: false,
                approvalError: false,
            };
        }

        const errorPayload = await readImportErrorPayload(response);
        if (response.status !== 403 || errorPayload?.error !== HOST_NOT_WHITELISTED_ERROR || !errorPayload.host) {
            return {
                response,
                errorPayload,
                cancelled: false,
                blocked: false,
                approvalError: false,
            };
        }

        const host = String(errorPayload.host);

        if (!errorPayload.canApprove) {
            notifyError(
                t`Import blocked because "${host}" is not in the server's whitelistImportDomains. Ask an administrator to allow this domain.`,
                t`Import domain not allowed`,
            );
            return {
                response,
                errorPayload,
                cancelled: false,
                blocked: true,
                approvalError: false,
            };
        }

        if (previouslyApproved.has(host)) {
            notifyError(
                t`The server still rejected "${host}" after approval.`,
                t`Custom content import failed`,
            );
            return {
                response,
                errorPayload,
                cancelled: false,
                blocked: false,
                approvalError: true,
            };
        }

        const html = buildApprovalDialogHtml(errorPayload);
        const envLocked = Boolean(errorPayload.envLocked);

        const popupOptions = envLocked
            ? {
                okButton: t`Allow once`,
                cancelButton: t`Cancel`,
                customButtons: [],
                defaultResult: popupResults.CANCELLED,
            }
            : {
                okButton: t`Always allow`,
                cancelButton: t`Cancel`,
                customButtons: [
                    {
                        text: t`Allow once`,
                        result: popupResults.CUSTOM1,
                    },
                ],
                defaultResult: popupResults.CANCELLED,
            };

        const choice = await confirmPopup(
            t`Allow importing from this domain?`,
            html,
            popupOptions,
        );

        const choseOnce = envLocked
            ? choice === popupResults.AFFIRMATIVE
            : choice === popupResults.CUSTOM1;
        const choseAlways = !envLocked && choice === popupResults.AFFIRMATIVE;

        if (choseOnce) {
            previouslyApproved.add(host);
            if (!approvedHosts.includes(host)) {
                approvedHosts.push(host);
            }
            continue;
        }

        if (choseAlways) {
            try {
                const saveRes = await fetchImpl('/api/users/import-whitelist/add', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ host }),
                });

                if (!saveRes.ok) {
                    const saveErr = await readImportErrorPayload(saveRes);
                    const message = String(saveErr?.error || saveRes.statusText || 'Failed to save allowed import domain');
                    notifyError(message, t`Failed to save allowed import domain`);
                    return {
                        response,
                        errorPayload,
                        cancelled: false,
                        blocked: false,
                        approvalError: true,
                    };
                }
            } catch (error) {
                notifyError(String(error?.message || error), t`Failed to save allowed import domain`);
                return {
                    response,
                    errorPayload,
                    cancelled: false,
                    blocked: false,
                    approvalError: true,
                };
            }
            previouslyApproved.add(host);
            continue;
        }

        return {
            response,
            errorPayload,
            cancelled: true,
            blocked: false,
            approvalError: false,
        };
    }
}
