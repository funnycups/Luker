import { checkForUpdates } from '../updater.js';
import { isUpdateCheckDisabled } from './config.js';
import { getVersion } from './version.js';

/**
 * Checks the newest published release and determines if an update is available.
 * Returns immediately, without touching the network, when the check is disabled via
 * the disableUpdateCheck configuration key or its LUKER_ / SILLYTAVERN_ environment
 * override. A failed probe resolves to a failure marker instead of rejecting.
 * @param {{ includePrerelease?: boolean, ring?: 'release' | 'prerelease' | 'dev' }} [options]
 * @returns {Promise<{isLatest: boolean, updateCheckDisabled?: boolean, updateCheckFailed?: boolean, updateCheckError?: string, tagName?: string, htmlUrl?: string}>} Update info
 */
export async function checkRemoteVersion({ includePrerelease = false, ring = undefined } = {}) {
    if (isUpdateCheckDisabled()) {
        return { isLatest: true, updateCheckDisabled: true };
    }

    const versionInfo = await getVersion();
    const resolvedRing = ring ?? (includePrerelease ? 'prerelease' : 'release');
    const result = await checkForUpdates({
        ring: resolvedRing,
        manual: false,
        versionInfo,
        updateCheckDisabled: false,
    });

    if (result.updateCheckDisabled) {
        return { isLatest: true, updateCheckDisabled: true };
    }

    if (result.updateCheckFailed) {
        return {
            isLatest: true,
            updateCheckFailed: true,
            updateCheckError: result.updateCheckError,
        };
    }

    if (!result.target?.tagName) {
        return { isLatest: result.isLatest };
    }

    return {
        isLatest: result.isLatest,
        tagName: result.target.tagName,
        ...(result.target.htmlUrl ? { htmlUrl: result.target.htmlUrl } : {}),
    };
}
