import { execFile as nodeExecFile } from 'node:child_process';
import os from 'node:os';
import { buildProxyEnvForUrl } from '../request-proxy.js';

// Keyless web search through the WebRouter CLI (https://github.com/Nimbleway/webrouter), run with uvx.
// The child process gets only the environment variables below, so no API key from Luker's environment reaches it.
// Pinned exactly: the docs name the order of WebRouter's keyless services, which can change between releases.
export const WEBROUTER_PACKAGE = 'webrouter==0.19.0';
const MAX_QUERY_CHARS = 2000;
const TIMEOUT_MS = 30_000;
// Every host the child reaches: PyPI for uvx's install, uv's Python downloads (releases.astral.sh, or GitHub
// releases on older uv) when no Python 3.11+ is installed, then WebRouter 0.19.0's keyless services.
// Proxy variables apply to the whole child, so it runs only when the proxy rules give all of them one answer.
export const WEBROUTER_HOSTS = [
    'https://pypi.org/', 'https://files.pythonhosted.org/',
    'https://releases.astral.sh/', 'https://github.com/', 'https://release-assets.githubusercontent.com/',
    'https://sdk.nimbleway.com/', 'https://api.tavily.com/', 'https://api.you.com/',
    'https://mcp.exa.ai/', 'https://search.parallel.ai/', 'https://api.keenable.ai/',
];
const ENV_ALLOWLIST = [
    'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SYSTEMROOT',
    // Windows: uv keeps its cache and managed Pythons here.
    'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
    'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR',
    // uv's package index, Python download mirror and TLS settings, for company mirrors and custom certificates.
    'UV_INDEX_URL', 'UV_EXTRA_INDEX_URL', 'UV_DEFAULT_INDEX', 'UV_INDEX', 'UV_NATIVE_TLS',
    'UV_PYTHON_INSTALL_MIRROR',
];

// Errors reach the chat, so they never include stderr or error.message: both can echo the query or a backend response.
export const WEBROUTER_ERRORS = {
    missingUv: 'WebRouter needs uv (uvx). Install it from https://docs.astral.sh/uv/',
    timeout: 'WebRouter search timed out.',
    failed: 'WebRouter search failed. Check that uv can download webrouter and that the network is available.',
    invalidOutput: 'WebRouter returned output that could not be parsed.',
    proxy: 'WebRouter could not apply the proxy settings.',
    proxyRules: 'WebRouter needs one proxy for all its search hosts, but the proxy rules send them different ways.',
};

// Resolves the proxy once per host and returns the child's source environment, or throws a fixed message.
async function proxySource(proxyEnv, env) {
    let resolved;
    try {
        resolved = await Promise.all(WEBROUTER_HOSTS.map(url => proxyEnv(url)));
    } catch {
        throw new Error(WEBROUTER_ERRORS.proxy);
    }
    const proxies = new Set(resolved.map(r => r?.HTTPS_PROXY ?? r?.https_proxy ?? ''));
    if (proxies.size > 1) throw new Error(WEBROUTER_ERRORS.proxyRules);
    return resolved[0] ?? env;
}

export function webRouterEnv(source = process.env, platform = process.platform) {
    const env = {};
    if (platform !== 'win32') {
        for (const name of ENV_ALLOWLIST) {
            if (source[name] !== undefined) env[name] = source[name];
        }
        return env;
    }
    // Windows names are case-insensitive but can arrive as Path or SystemRoot; pass one copy of each, exact name first.
    for (const name of new Set(ENV_ALLOWLIST.map(n => n.toUpperCase()))) {
        const key = [name, name.toLowerCase()].find(k => source[k] !== undefined)
            ?? Object.keys(source).find(k => k.toUpperCase() === name && source[k] !== undefined);
        if (key !== undefined) env[name] = source[key];
    }
    return env;
}

export function webRouterArgs(query, maxResults) {
    return [
        '--python', '>=3.11', '--from', WEBROUTER_PACKAGE,
        'webrouter', 'search', '-n', String(maxResults), '--no-data-apis',
        '--', query,
    ];
}

/**
 * Runs one WebRouter search and returns its raw result rows ({ title, url, description, content }).
 */
export async function runWebRouterSearch({ query, maxResults, execFile = nodeExecFile, env = process.env, platform = process.platform, proxyEnv = buildProxyEnvForUrl }) {
    const clipped = Array.from(String(query)).slice(0, MAX_QUERY_CHARS).join('');
    // Like Luker's git children: a system or desktop proxy only installs a Node agent, so add it as
    // proxy variables first, then apply the allowlist.
    const source = await proxySource(proxyEnv, env);
    return new Promise((resolve, reject) => {
        const done = (error, stdout) => {
            if (error) {
                if (error.code === 'ENOENT') reject(new Error(WEBROUTER_ERRORS.missingUv));
                else if (error.killed || error.signal === 'SIGTERM') reject(new Error(WEBROUTER_ERRORS.timeout));
                else reject(new Error(WEBROUTER_ERRORS.failed));
                return;
            }
            try {
                const data = JSON.parse(stdout);
                if (!Array.isArray(data?.results)) throw new Error('invalid output');
                resolve(data.results);
            } catch {
                reject(new Error(WEBROUTER_ERRORS.invalidOutput));
            }
        };
        try {
            execFile('uvx', webRouterArgs(clipped, maxResults), {
                // Run from the temp dir, not Luker's data directory, so no .env file sits next to the child.
                cwd: os.tmpdir(),
                env: webRouterEnv(source, platform),
                timeout: TIMEOUT_MS,
                maxBuffer: 4 * 1024 * 1024,
                windowsHide: true,
            }, done);
        } catch {
            // execFile can throw before it starts (bad options, spawn errors on some platforms).
            reject(new Error(WEBROUTER_ERRORS.failed));
        }
    });
}
