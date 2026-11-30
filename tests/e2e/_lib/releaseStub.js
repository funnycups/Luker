// A real HTTP stand-in for the release host the updater queries. It serves
// release lookups, release lists, branch compare/commit endpoints, and asset
// downloads so server and desktop e2e runs can exercise all update rings
// (`release`, `prerelease`, `dev`) over real sockets without a live network.
//
// Asset `url` values may be absolute or root-relative; a relative one is
// resolved against the stub's own origin, so a run can name the download
// route without knowing the port before the stub starts.

import http from 'node:http';

/**
 * @param {object} [options]
 * @param {string} [options.tag]  Release tag the latest-release lookup reports.
 * @param {Array<string | { tag: string, name?: string, body?: string, publishedAt?: string, prerelease?: boolean, assets?: Array<{ name: string, url: string, size?: number }> }>} [options.releases]  Releases the list endpoint reports; defaults to [tag].
 * @param {string} [options.body]  Default release notes Markdown body when a release entry omits `body`.
 * @param {Array<{ name: string, url: string, size?: number }>} [options.assets]
 * @param {string} [options.assetBody]  Bytes every asset download returns.
 * @param {number} [options.assetStatus]  Status for asset downloads; 200 by default.
 * @param {number} [options.releaseStatus]  Status for release/compare/commits lookups; 200 by default.
 * @param {Array<{ sha: string, message: string, date?: string, url?: string } | object>} [options.commits]  Newest-first commits served by `/commits` and `/compare/...`.
 * @param {number} [options.compareAheadBy]  Optional `ahead_by` count reported by `/compare/...`; defaults to `commits.length`.
 * @param {number} [options.compareStatus]  Status for `/compare/...` lookups; 200 by default (404 triggers `/commits` fallback).
 */
export async function startReleaseStub({
    tag = '9.9.9',
    releases = [],
    body = '',
    assets = [],
    assetBody = '<bytes>',
    assetStatus = 200,
    releaseStatus = 200,
    commits = [],
    compareAheadBy = undefined,
    compareStatus = 200,
} = {}) {
    const requests = [];
    let currentAssetStatus = assetStatus;
    let currentAssets = assets;
    let currentReleaseStatus = releaseStatus;
    let currentCompareStatus = compareStatus;
    let currentCommits = commits;
    let currentCompareAheadBy = compareAheadBy;
    let origin = '';

    const normalizeReleaseEntry = (entry) => {
        if (typeof entry === 'string') {
            return {
                tag: entry,
                name: `Luker ${entry}`,
                body,
                publishedAt: '2026-01-01T00:00:00Z',
                prerelease: entry.includes('-'),
                assets: currentAssets,
            };
        }
        const entryTag = String(entry?.tag || entry?.tagName || entry?.tag_name || '');
        return {
            tag: entryTag,
            name: entry?.name ?? `Luker ${entryTag}`,
            body: entry?.body ?? body,
            publishedAt: entry?.publishedAt ?? entry?.published_at ?? '2026-01-01T00:00:00Z',
            prerelease: entry?.prerelease ?? entryTag.includes('-'),
            assets: entry?.assets ?? currentAssets,
        };
    };

    const releasePayload = (entry) => {
        const release = normalizeReleaseEntry(entry);
        return {
            tag_name: release.tag,
            name: release.name,
            html_url: `${origin}/releases/tag/${release.tag}`,
            published_at: release.publishedAt,
            prerelease: release.prerelease,
            draft: false,
            body: String(release.body ?? ''),
            assets: (release.assets ?? []).map(asset => ({
                name: asset.name,
                size: asset.size ?? 0,
                browser_download_url: /^https?:/i.test(asset.url) ? asset.url : `${origin}${asset.url}`,
            })),
        };
    };

    const commitPayload = (entry) => {
        if (entry?.commit?.message !== undefined) {
            return {
                ...entry,
                html_url: entry.html_url || `${origin}/commit/${entry.sha}`,
            };
        }
        const sha = String(entry?.sha || 'abcdef1234567890abcdef1234567890abcdef12');
        return {
            sha,
            html_url: entry?.url || entry?.html_url || `${origin}/commit/${sha}`,
            commit: {
                message: String(entry?.message || ''),
                committer: {
                    date: entry?.date || '2026-01-01T00:00:00Z',
                },
            },
        };
    };

    const sendJson = (response, status, payload) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
    };

    const server = http.createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        requests.push({ method: request.method, path: url.pathname });

        if (/^\/repos\/[^/]+\/[^/]+\/releases$/.test(url.pathname)) {
            if (currentReleaseStatus !== 200) {
                sendJson(response, currentReleaseStatus, { message: 'release lookup failed' });
                return;
            }
            const entries = releases.length > 0 ? releases : [tag];
            sendJson(response, 200, entries.map(releasePayload));
            return;
        }

        if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url.pathname)) {
            if (currentReleaseStatus !== 200) {
                sendJson(response, currentReleaseStatus, { message: 'release lookup failed' });
                return;
            }
            const latestEntry = releases.find(entry => normalizeReleaseEntry(entry).tag === tag) ?? tag;
            sendJson(response, 200, releasePayload(latestEntry));
            return;
        }

        const compareMatch = url.pathname.match(/^\/repos\/[^/]+\/[^/]+\/compare\/(.+)$/);
        if (compareMatch) {
            if (currentReleaseStatus !== 200) {
                sendJson(response, currentReleaseStatus, { message: 'compare lookup failed' });
                return;
            }
            if (currentCompareStatus !== 200) {
                sendJson(response, currentCompareStatus, { message: 'compare not found' });
                return;
            }
            const compareSpec = compareMatch[1];
            const basePart = decodeURIComponent(compareSpec.split('...')[0] || '');
            const newestFirst = currentCommits.map(commitPayload);
            sendJson(response, 200, {
                ahead_by: currentCompareAheadBy ?? newestFirst.length,
                behind_by: 0,
                html_url: `${origin}/compare/${compareSpec}`,
                merge_base_commit: {
                    sha: basePart || '000000000',
                    commit: { committer: { date: '2026-01-01T00:00:00Z' } },
                },
                commits: [...newestFirst].reverse(),
            });
            return;
        }

        if (/^\/repos\/[^/]+\/[^/]+\/commits$/.test(url.pathname)) {
            if (currentReleaseStatus !== 200) {
                sendJson(response, currentReleaseStatus, { message: 'commits lookup failed' });
                return;
            }
            sendJson(response, 200, currentCommits.map(commitPayload));
            return;
        }

        if (url.pathname.startsWith('/download/')) {
            if (currentAssetStatus !== 200) {
                response.writeHead(currentAssetStatus, { 'content-type': 'text/plain' });
                response.end('asset download failed');
                return;
            }
            response.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': Buffer.byteLength(assetBody),
            });
            response.end(assetBody);
            return;
        }

        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;

    return {
        baseURL: origin,
        requests,
        clearRequests() {
            requests.length = 0;
        },
        setAssetStatus(status) {
            currentAssetStatus = status;
        },
        setAssets(next) {
            currentAssets = next;
        },
        setReleaseStatus(status) {
            currentReleaseStatus = status;
        },
        setCompareStatus(status) {
            currentCompareStatus = status;
        },
        setCommits(nextCommits, aheadBy = undefined) {
            currentCommits = nextCommits;
            currentCompareAheadBy = aheadBy;
        },
        stop: () => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        }),
    };
}
