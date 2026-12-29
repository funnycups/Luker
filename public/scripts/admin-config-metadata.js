// Frontend metadata and pure helpers for the visual server config center.
// Browser-only module: must never import from src/.
import { t } from './i18n.js';

/**
 * @typedef {{ value: string | number, label: string }} SelectOptionMeta
 */

/**
 * @typedef {{ id: string, label: string }} ConfigGroupMeta
 */

/**
 * @typedef {{
 *   id: string,
 *   icon: string,
 *   label: string,
 *   description: string,
 *   groups: ConfigGroupMeta[],
 * }} ConfigSectionMeta
 */

/**
 * @typedef {{
 *   key: string,
 *   section: string,
 *   group: string,
 *   label: string,
 *   description: string,
 *   warning?: string,
 *   keywords: string[],
 *   control: string,
 *   applyMode: 'live' | 'restart',
 *   sensitive?: boolean,
 *   defaultValue: unknown,
 *   dependsOn: string[],
 *   visible: (draft: Record<string, unknown>) => boolean,
 *   options?: SelectOptionMeta[],
 *   valueType?: 'number' | 'string',
 *   placeholder?: string,
 *   min?: number,
 *   max?: number,
 *   step?: number,
 *   unit?: string,
 *   allowUrlExtract?: boolean,
 *   modeKey?: string,
 *   modes?: Array<{ value: string, label: string }>,
 *   defaultCustomValue?: number,
 * }} ConfigFieldMeta
 */

/**
 * @typedef {{
 *   key: string,
 *   section: string,
 *   sectionLabel: string,
 *   label: string,
 *   description: string,
 *   applyMode: 'live' | 'restart',
 *   hiddenByKey: string | null,
 *   hiddenByLabel: string | null,
 * }} SearchHit
 */

const ALWAYS_VISIBLE = () => true;

const MODE_DEFINITIONS = Object.freeze({
    sessionTimeout: Object.freeze({
        sentinels: Object.freeze([
            Object.freeze({ value: -1, mode: 'never' }),
            Object.freeze({ value: 0, mode: 'session' }),
        ]),
        customMode: 'custom',
        defaultCustomValue: 3600,
    }),
    'ollama.keepAlive': Object.freeze({
        sentinels: Object.freeze([
            Object.freeze({ value: -1, mode: 'forever' }),
            Object.freeze({ value: 0, mode: 'unload' }),
        ]),
        customMode: 'custom',
        defaultCustomValue: 300,
    }),
    'ollama.batchSize': Object.freeze({
        sentinels: Object.freeze([
            Object.freeze({ value: -1, mode: 'default' }),
        ]),
        customMode: 'custom',
        defaultCustomValue: 512,
    }),
    'claude.cachingAtDepth': Object.freeze({
        sentinels: Object.freeze([
            Object.freeze({ value: -1, mode: 'disabled' }),
        ]),
        customMode: 'custom',
        defaultCustomValue: 0,
    }),
    'browserLaunch.port': Object.freeze({
        sentinels: Object.freeze([
            Object.freeze({ value: -1, mode: 'server' }),
        ]),
        customMode: 'custom',
        defaultCustomValue: 8000,
    }),
});

/**
 * Returns localized section metadata for the config center landing grid.
 * @returns {ConfigSectionMeta[]}
 */
export function getConfigSections() {
    return [
        {
            id: 'imports',
            icon: 'download',
            label: t`Imports & Resources`,
            description: t`Import domain whitelist, downloadable tokenizers, key exposure, and content checks.`,
            groups: [
                { id: 'importWhitelist', label: t`Import Whitelist` },
                { id: 'resources', label: t`Resources & Checks` },
            ],
        },
        {
            id: 'network',
            icon: 'lan',
            label: t`Network & Proxy`,
            description: t`Outbound proxy, listen addresses, ports, browser launch, and forwarded IP headers.`,
            groups: [
                { id: 'proxy', label: t`Outbound Proxy` },
                { id: 'listening', label: t`Server Listening` },
                { id: 'browserLaunch', label: t`Browser Launch` },
                { id: 'forwardedHeaders', label: t`Forwarded IP Headers` },
            ],
        },
        {
            id: 'security',
            icon: 'shield',
            label: t`Security & Access`,
            description: t`User accounts, sessions, IP and Host whitelists, Basic Auth, and SSRF protection.`,
            groups: [
                { id: 'accounts', label: t`Accounts & Sessions` },
                { id: 'ipWhitelist', label: t`IP Whitelist` },
                { id: 'basicAuth', label: t`HTTP Basic Auth` },
                { id: 'hostWhitelist', label: t`Host Whitelist` },
                { id: 'privateAddresses', label: t`Private Address Access` },
            ],
        },
        {
            id: 'extensions',
            icon: 'branch',
            label: t`Extensions & Plugins`,
            description: t`UI extensions, server plugins, Git backend, and update checks.`,
            groups: [
                { id: 'uiExtensions', label: t`UI Extensions` },
                { id: 'serverPlugins', label: t`Server Plugins` },
                { id: 'updates', label: t`Git & Updates` },
            ],
        },
        {
            id: 'providers',
            icon: 'key',
            label: t`AI Providers`,
            description: t`Provider prompt caching, API versions, image policy, and prompt defaults.`,
            groups: [
                { id: 'claude', label: 'Claude' },
                { id: 'gemini', label: 'Gemini' },
                { id: 'ollama', label: 'Ollama' },
                { id: 'otherProviders', label: t`Other Providers & Prompts` },
            ],
        },
        {
            id: 'performance',
            icon: 'gear',
            label: t`Media, Performance & Logs`,
            description: t`Thumbnails, upload limits, character caches, frontend bundling, request compression, and logging.`,
            groups: [
                { id: 'thumbnails', label: t`Thumbnails` },
                { id: 'uploads', label: t`Upload Limits` },
                { id: 'caching', label: t`Caching & Bundling` },
                { id: 'compression', label: t`Request Compression` },
                { id: 'logging', label: t`Logging` },
            ],
        },
    ];
}

function getModeOptions(fieldKey) {
    switch (fieldKey) {
        case 'sessionTimeout':
            return [
                { value: 'never', label: t`Never expire` },
                { value: 'session', label: t`Expire when browser closes` },
                { value: 'custom', label: t`Custom seconds` },
            ];
        case 'ollama.keepAlive':
            return [
                { value: 'forever', label: t`Keep loaded in memory` },
                { value: 'unload', label: t`Unload immediately` },
                { value: 'custom', label: t`Custom seconds` },
            ];
        case 'ollama.batchSize':
            return [
                { value: 'default', label: t`Model default` },
                { value: 'custom', label: t`Custom batch size` },
            ];
        case 'claude.cachingAtDepth':
            return [
                { value: 'disabled', label: t`Disabled` },
                { value: 'custom', label: t`Enabled at depth` },
            ];
        case 'browserLaunch.port':
            return [
                { value: 'server', label: t`Match server port` },
                { value: 'custom', label: t`Custom port` },
            ];
        default:
            return [];
    }
}

/**
 * Returns localized presentation metadata for all 80 managed runtime config fields.
 * Parity with `src/runtime-config-schema.js` is enforced by `tests/admin-config-metadata.test.js`.
 * @returns {ConfigFieldMeta[]}
 */
export function getConfigFields() {
    return [
        // ---------- imports (4) ----------
        {
            key: 'whitelistImportDomains',
            section: 'imports',
            group: 'importWhitelist',
            label: t`Import domain whitelist`,
            description: t`Allowed hostnames for importing characters, presets, and assets from URLs. Paste full http(s) URLs to extract the domain automatically.`,
            keywords: ['import', 'domain', 'whitelist', 'url', 'host', 'character', 'preset', 'cdn'],
            control: 'hostList',
            applyMode: 'live',
            defaultValue: ['cdn.discordapp.com', 'files.catbox.moe', 'raw.githubusercontent.com'],
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            allowUrlExtract: true,
            placeholder: t`example.com or https://example.com/...`,
        },
        {
            key: 'enableDownloadableTokenizers',
            section: 'imports',
            group: 'resources',
            label: t`Allow downloadable tokenizers`,
            description: t`Download model tokenizer files on demand when counting tokens locally.`,
            keywords: ['tokenizer', 'download', 'tokens', 'huggingface'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'allowKeysExposure',
            section: 'imports',
            group: 'resources',
            label: t`Allow API key exposure`,
            description: t`Allow the server API to return saved API keys in plaintext.`,
            warning: t`Enabling this exposes stored API keys to authenticated clients and extensions.`,
            keywords: ['api', 'key', 'secret', 'exposure', 'plaintext', 'security'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'skipContentCheck',
            section: 'imports',
            group: 'resources',
            label: t`Skip default content check`,
            description: t`Skip initializing missing default content files on startup.`,
            keywords: ['content', 'check', 'startup', 'default', 'skip'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },

        // ---------- network (17) ----------
        {
            key: 'requestProxy.enabled',
            section: 'network',
            group: 'proxy',
            label: t`Enable outbound proxy`,
            description: t`Route outbound HTTP and API requests from the server through a proxy.`,
            keywords: ['proxy', 'http', 'socks', 'outbound', 'network'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'requestProxy.url',
            section: 'network',
            group: 'proxy',
            label: t`Proxy URL`,
            description: t`Supported schemes include http, https, socks, socks4, socks4a, socks5, socks5h, and pac+http(s)/file/data/ftp.`,
            keywords: ['proxy', 'url', 'socks5', 'http', 'pac', 'password'],
            control: 'password',
            applyMode: 'restart',
            sensitive: true,
            defaultValue: 'socks5://username:password@example.com:1080',
            dependsOn: ['requestProxy.enabled'],
            visible: d => d['requestProxy.enabled'] === true,
            placeholder: 'socks5://user:pass@127.0.0.1:1080',
        },
        {
            key: 'requestProxy.bypass',
            section: 'network',
            group: 'proxy',
            label: t`Proxy bypass list`,
            description: t`Hostnames, IP addresses, or wildcards that bypass the outbound proxy.`,
            keywords: ['proxy', 'bypass', 'no_proxy', 'localhost', 'direct'],
            control: 'stringList',
            applyMode: 'restart',
            defaultValue: ['localhost', '127.0.0.1'],
            dependsOn: ['requestProxy.enabled'],
            visible: d => d['requestProxy.enabled'] === true,
            placeholder: 'localhost, 127.0.0.1',
        },
        {
            key: 'listen',
            section: 'network',
            group: 'listening',
            label: t`Listen on external interfaces`,
            description: t`Allow access from LAN or external networks instead of localhost only.`,
            keywords: ['listen', 'lan', 'external', 'remote', 'bind', 'network'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'port',
            section: 'network',
            group: 'listening',
            label: t`Server port`,
            description: t`TCP port the HTTP server listens on.`,
            keywords: ['port', 'http', 'listen', 'server'],
            control: 'number',
            applyMode: 'restart',
            defaultValue: 8000,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            min: 1,
            max: 65535,
            step: 1,
        },
        {
            key: 'protocol.ipv4',
            section: 'network',
            group: 'listening',
            label: t`IPv4 protocol`,
            description: t`Enable, disable, or auto-detect IPv4 binding. At least one of IPv4 or IPv6 must remain enabled.`,
            keywords: ['ipv4', 'protocol', 'network', 'bind', 'auto'],
            control: 'tribool',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 'true', label: t`Enabled` },
                { value: 'false', label: t`Disabled` },
                { value: 'auto', label: t`Auto` },
            ],
        },
        {
            key: 'protocol.ipv6',
            section: 'network',
            group: 'listening',
            label: t`IPv6 protocol`,
            description: t`Enable, disable, or auto-detect IPv6 binding. At least one of IPv4 or IPv6 must remain enabled.`,
            keywords: ['ipv6', 'protocol', 'network', 'bind', 'auto'],
            control: 'tribool',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 'true', label: t`Enabled` },
                { value: 'false', label: t`Disabled` },
                { value: 'auto', label: t`Auto` },
            ],
        },
        {
            key: 'listenAddress.ipv4',
            section: 'network',
            group: 'listening',
            label: t`IPv4 listen address`,
            description: t`Bind address used for IPv4 connections when external listening is enabled.`,
            keywords: ['listen', 'address', 'ipv4', 'bind', '0.0.0.0'],
            control: 'text',
            applyMode: 'restart',
            defaultValue: '0.0.0.0',
            dependsOn: ['listen', 'protocol.ipv4'],
            visible: d => d.listen === true && d['protocol.ipv4'] !== false,
            placeholder: '0.0.0.0',
        },
        {
            key: 'listenAddress.ipv6',
            section: 'network',
            group: 'listening',
            label: t`IPv6 listen address`,
            description: t`Bind address used for IPv6 connections when external listening is enabled.`,
            keywords: ['listen', 'address', 'ipv6', 'bind', '::'],
            control: 'text',
            applyMode: 'restart',
            defaultValue: '[::]',
            dependsOn: ['listen', 'protocol.ipv6'],
            visible: d => d.listen === true && d['protocol.ipv6'] !== false,
            placeholder: '[::]',
        },
        {
            key: 'browserLaunch.enabled',
            section: 'network',
            group: 'browserLaunch',
            label: t`Open browser on startup`,
            description: t`Automatically open the web UI in a browser when the server starts.`,
            keywords: ['browser', 'launch', 'autorun', 'open', 'startup'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'browserLaunch.browser',
            section: 'network',
            group: 'browserLaunch',
            label: t`Browser choice`,
            description: t`Browser executable launched on startup.`,
            keywords: ['browser', 'chrome', 'firefox', 'edge', 'default'],
            control: 'select',
            applyMode: 'restart',
            defaultValue: 'default',
            dependsOn: ['browserLaunch.enabled'],
            visible: d => d['browserLaunch.enabled'] === true,
            options: [
                { value: 'default', label: t`System default` },
                { value: 'chrome', label: 'Chrome' },
                { value: 'firefox', label: 'Firefox' },
                { value: 'edge', label: 'Edge' },
            ],
        },
        {
            key: 'browserLaunch.hostname',
            section: 'network',
            group: 'browserLaunch',
            label: t`Browser launch hostname`,
            description: t`Hostname opened in the browser URL. Use auto to detect automatically.`,
            keywords: ['browser', 'hostname', 'autorun', 'auto', 'localhost'],
            control: 'text',
            applyMode: 'restart',
            defaultValue: 'auto',
            dependsOn: ['browserLaunch.enabled'],
            visible: d => d['browserLaunch.enabled'] === true,
            placeholder: 'auto',
        },
        {
            key: 'browserLaunch.port',
            section: 'network',
            group: 'browserLaunch',
            label: t`Browser launch port`,
            description: t`Match the server port or override the port opened in the browser URL.`,
            keywords: ['browser', 'port', 'autorun', 'override'],
            control: 'modeNumber',
            modeKey: 'browserLaunch.port',
            modes: getModeOptions('browserLaunch.port'),
            defaultCustomValue: MODE_DEFINITIONS['browserLaunch.port'].defaultCustomValue,
            applyMode: 'restart',
            defaultValue: -1,
            dependsOn: ['browserLaunch.enabled'],
            visible: d => d['browserLaunch.enabled'] === true,
            min: 1,
            max: 65535,
            step: 1,
        },
        {
            key: 'browserLaunch.avoidLocalhost',
            section: 'network',
            group: 'browserLaunch',
            label: t`Avoid localhost in launch URL`,
            description: t`Use 127.0.0.1 instead of localhost when automatically opening the browser.`,
            keywords: ['browser', 'localhost', '127.0.0.1', 'avoid'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: ['browserLaunch.enabled'],
            visible: d => d['browserLaunch.enabled'] === true,
        },
        {
            key: 'forwardedHeaders.xRealIp',
            section: 'network',
            group: 'forwardedHeaders',
            label: t`Trust X-Real-IP header`,
            description: t`Read the client IP from the X-Real-IP reverse proxy header.`,
            keywords: ['forwarded', 'header', 'x-real-ip', 'proxy', 'nginx', 'ip'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'forwardedHeaders.xForwardedFor',
            section: 'network',
            group: 'forwardedHeaders',
            label: t`Trust X-Forwarded-For header`,
            description: t`Read the client IP from the X-Forwarded-For reverse proxy header.`,
            keywords: ['forwarded', 'header', 'x-forwarded-for', 'proxy', 'ip'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'forwardedHeaders.cfConnectingIp',
            section: 'network',
            group: 'forwardedHeaders',
            label: t`Trust CF-Connecting-IP header`,
            description: t`Read the client IP from the Cloudflare CF-Connecting-IP header.`,
            keywords: ['forwarded', 'header', 'cloudflare', 'cf-connecting-ip', 'proxy', 'ip'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'forwardedHeaders.requireTrustedProxy',
            section: 'network',
            group: 'forwardedHeaders',
            label: t`Require trusted proxy for forwarded headers`,
            description: t`Only read forwarded client IP headers when the request comes from one of the trusted proxies.`,
            keywords: ['forwarded', 'header', 'proxy', 'trusted', 'ip'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'forwardedHeaders.trustedProxies',
            section: 'network',
            group: 'forwardedHeaders',
            label: t`Trusted proxies`,
            description: t`IP addresses or CIDR ranges allowed to supply forwarded client IP headers. Use * to trust every proxy.`,
            keywords: ['forwarded', 'header', 'proxy', 'trusted', 'ip', 'cidr', 'wildcard'],
            control: 'ipPatternList',
            applyMode: 'live',
            defaultValue: ['::1', '127.0.0.1'],
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            placeholder: '127.0.0.1, ::1, 10.0.0.0/8, *',
        },

        // ---------- security (18) ----------
        {
            key: 'enableUserAccounts',
            section: 'security',
            group: 'accounts',
            label: t`Enable multi-user accounts`,
            description: t`Enable login accounts with separate user data folders and roles.`,
            keywords: ['accounts', 'users', 'login', 'multi-user', 'auth'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'enableDiscreetLogin',
            section: 'security',
            group: 'accounts',
            label: t`Discreet login`,
            description: t`Hide the user account list on the login page so handles must be typed manually.`,
            keywords: ['discreet', 'login', 'hide', 'users', 'privacy'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: ['enableUserAccounts'],
            visible: d => d.enableUserAccounts === true,
        },
        {
            key: 'sessionTimeout',
            section: 'security',
            group: 'accounts',
            label: t`Session timeout`,
            description: t`Control how long sign-in cookies remain valid.`,
            keywords: ['session', 'timeout', 'cookie', 'expire', 'login'],
            control: 'modeNumber',
            modeKey: 'sessionTimeout',
            modes: getModeOptions('sessionTimeout'),
            defaultCustomValue: MODE_DEFINITIONS.sessionTimeout.defaultCustomValue,
            applyMode: 'restart',
            defaultValue: -1,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            min: 1,
            step: 1,
            unit: 's',
        },
        {
            key: 'whitelistMode',
            section: 'security',
            group: 'ipWhitelist',
            label: t`Enable IP whitelist`,
            description: t`Restrict server access to client IPs matching the whitelist below.`,
            keywords: ['ip', 'whitelist', 'allowlist', 'access', 'firewall'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'whitelist',
            section: 'security',
            group: 'ipWhitelist',
            label: t`Allowed IP patterns`,
            description: t`Allowed client IP addresses, CIDR ranges, intervals, or wildcards.`,
            keywords: ['ip', 'whitelist', 'cidr', 'range', 'allowlist'],
            control: 'ipPatternList',
            applyMode: 'restart',
            defaultValue: ['::1', '127.0.0.1'],
            dependsOn: ['whitelistMode'],
            visible: d => d.whitelistMode === true,
            placeholder: '127.0.0.1, ::1, 192.168.0.0/16',
        },
        {
            key: 'enableForwardedWhitelist',
            section: 'security',
            group: 'ipWhitelist',
            label: t`Check forwarded IPs against whitelist`,
            description: t`Validate client IP addresses carried in trusted reverse proxy headers against the IP whitelist.`,
            keywords: ['ip', 'whitelist', 'forwarded', 'proxy', 'header'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: ['whitelistMode'],
            visible: d => d.whitelistMode === true,
        },
        {
            key: 'whitelistDockerHosts',
            section: 'security',
            group: 'ipWhitelist',
            label: t`Allow Docker bridge hosts`,
            description: t`Automatically allow private Docker bridge host addresses when IP whitelist mode is active.`,
            keywords: ['docker', 'whitelist', 'bridge', 'container', 'ip'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: ['whitelistMode'],
            visible: d => d.whitelistMode === true,
        },
        {
            key: 'basicAuthMode',
            section: 'security',
            group: 'basicAuth',
            label: t`Enable HTTP Basic Auth`,
            description: t`Require an HTTP Basic Authentication prompt before accessing the server.`,
            keywords: ['basic', 'auth', 'password', 'http', 'security'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'perUserBasicAuth',
            section: 'security',
            group: 'basicAuth',
            label: t`Per-user Basic Auth`,
            description: t`Match HTTP Basic Auth credentials against each Luker user handle and password.`,
            keywords: ['basic', 'auth', 'per-user', 'accounts', 'password'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: ['basicAuthMode', 'enableUserAccounts'],
            visible: d => d.basicAuthMode === true && d.enableUserAccounts === true,
        },
        {
            key: 'basicAuthUser.username',
            section: 'security',
            group: 'basicAuth',
            label: t`Basic Auth username`,
            description: t`Shared username required by HTTP Basic Auth.`,
            keywords: ['basic', 'auth', 'username', 'user', 'login'],
            control: 'text',
            applyMode: 'live',
            defaultValue: 'user',
            dependsOn: ['basicAuthMode', 'perUserBasicAuth'],
            visible: d => d.basicAuthMode === true && d.perUserBasicAuth !== true,
        },
        {
            key: 'basicAuthUser.password',
            section: 'security',
            group: 'basicAuth',
            label: t`Basic Auth password`,
            description: t`Shared password required by HTTP Basic Auth.`,
            keywords: ['basic', 'auth', 'password', 'secret', 'login'],
            control: 'password',
            applyMode: 'live',
            sensitive: true,
            defaultValue: 'password',
            dependsOn: ['basicAuthMode', 'perUserBasicAuth'],
            visible: d => d.basicAuthMode === true && d.perUserBasicAuth !== true,
        },
        {
            key: 'hostWhitelist.enabled',
            section: 'security',
            group: 'hostWhitelist',
            label: t`Enforce Host header whitelist`,
            description: t`Reject HTTP requests whose Host header is not listed below.`,
            keywords: ['host', 'header', 'whitelist', 'dns', 'rebinding', 'security'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'hostWhitelist.scan',
            section: 'security',
            group: 'hostWhitelist',
            label: t`Scan suspicious Host headers`,
            description: t`Log warnings for unexpected Host headers even when enforcement is turned off.`,
            keywords: ['host', 'header', 'scan', 'warn', 'log', 'security'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'hostWhitelist.hosts',
            section: 'security',
            group: 'hostWhitelist',
            label: t`Allowed Host patterns`,
            description: t`Bare hostnames or leading-dot subdomain suffixes such as .example.com without protocol, port, or path.`,
            keywords: ['host', 'header', 'whitelist', 'domains', 'subdomain'],
            control: 'hostPatternList',
            applyMode: 'restart',
            defaultValue: [],
            dependsOn: ['hostWhitelist.enabled', 'hostWhitelist.scan'],
            visible: d => d['hostWhitelist.enabled'] === true || d['hostWhitelist.scan'] === true,
            placeholder: 'example.com, .example.com',
        },
        {
            key: 'privateAddressWhitelist.mode',
            section: 'security',
            group: 'privateAddresses',
            label: t`Block private outbound addresses`,
            description: t`Enable SSRF protection to block server outbound requests targeting private or loopback IP ranges unless allowed below. Auto enables filtering when listening on the network or when user accounts are active.`,
            keywords: ['ssrf', 'private', 'address', 'whitelist', 'outbound', 'loopback', 'security', 'mode'],
            control: 'tribool',
            applyMode: 'restart',
            defaultValue: 'auto',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 'auto', label: t`Auto` },
                { value: 'true', label: t`Enabled` },
                { value: 'false', label: t`Disabled` },
            ],
        },
        {
            key: 'privateAddressWhitelist.allowUnresolvedHosts',
            section: 'security',
            group: 'privateAddresses',
            label: t`Allow unresolved hostnames`,
            description: t`Allow outbound requests to continue when DNS lookup fails during private-address checks.`,
            keywords: ['ssrf', 'dns', 'unresolved', 'private', 'address'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: ['privateAddressWhitelist.mode'],
            visible: d => d['privateAddressWhitelist.mode'] !== false,
        },
        {
            key: 'privateAddressWhitelist.allowedRanges',
            section: 'security',
            group: 'privateAddresses',
            label: t`Allowed private IP ranges`,
            description: t`Private IP addresses or CIDR ranges permitted when SSRF protection is enabled.`,
            keywords: ['ssrf', 'private', 'cidr', 'ranges', 'ip', 'whitelist'],
            control: 'ipPatternList',
            applyMode: 'restart',
            defaultValue: ['127.0.0.0/8', '::1/128'],
            dependsOn: ['privateAddressWhitelist.mode'],
            visible: d => d['privateAddressWhitelist.mode'] !== false,
            placeholder: '127.0.0.0/8, ::1/128',
        },
        {
            key: 'sync.allowPrivateAddressesForUsers',
            section: 'security',
            group: 'privateAddresses',
            label: t`Allow private sync targets for non-admins`,
            description: t`Allow non-admin users to point outbound sync targets at private network addresses.`,
            keywords: ['sync', 'private', 'lan', 'ssrf', 'users', 'non-admin'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },

        // ---------- extensions (7) ----------
        {
            key: 'extensions.enabled',
            section: 'extensions',
            group: 'uiExtensions',
            label: t`Enable UI extensions`,
            description: t`Load browser UI extensions. Refresh the browser page after saving to apply changes.`,
            keywords: ['extensions', 'ui', 'frontend', 'addons', 'refresh'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'extensions.autoUpdate',
            section: 'extensions',
            group: 'uiExtensions',
            label: t`Auto-update UI extensions`,
            description: t`Check and update installed UI extensions automatically. Refresh the page after saving.`,
            keywords: ['extensions', 'auto', 'update', 'git'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: ['extensions.enabled'],
            visible: d => d['extensions.enabled'] === true,
        },
        {
            key: 'extensions.models.autoDownload',
            section: 'extensions',
            group: 'uiExtensions',
            label: t`Auto-download extension models`,
            description: t`Allow extensions to download required model files from HuggingFace automatically.`,
            keywords: ['extensions', 'models', 'huggingface', 'download'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'enableServerPlugins',
            section: 'extensions',
            group: 'serverPlugins',
            label: t`Enable server plugins`,
            description: t`Load backend plugins on server startup.`,
            warning: t`Server plugins execute arbitrary backend code. Enable only with plugins you trust.`,
            keywords: ['server', 'plugins', 'backend', 'code', 'execution'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'enableServerPluginsAutoUpdate',
            section: 'extensions',
            group: 'serverPlugins',
            label: t`Auto-update server plugins`,
            description: t`Automatically pull updates for installed server plugins on startup.`,
            keywords: ['server', 'plugins', 'auto', 'update', 'git'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: ['enableServerPlugins'],
            visible: d => d.enableServerPlugins === true,
        },
        {
            key: 'git.backend',
            section: 'extensions',
            group: 'updates',
            label: t`Git backend`,
            description: t`Choose whether extension and plugin operations use system git or the built-in implementation.`,
            keywords: ['git', 'backend', 'system', 'builtin', 'plugins', 'extensions'],
            control: 'select',
            applyMode: 'live',
            defaultValue: 'auto',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 'auto', label: t`Auto` },
                { value: 'system', label: t`System git` },
                { value: 'builtin', label: t`Built-in git` },
            ],
        },
        {
            key: 'disableUpdateCheck',
            section: 'extensions',
            group: 'updates',
            label: t`Disable update check`,
            description: t`Turn off startup and client checks for new Luker versions.`,
            keywords: ['update', 'check', 'version', 'disable'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },

        // ---------- providers (18) ----------
        {
            key: 'claude.enableSystemPromptCache',
            section: 'providers',
            group: 'claude',
            label: t`Claude system prompt cache`,
            description: t`Cache the system prompt prefix for supported Claude requests.`,
            keywords: ['claude', 'anthropic', 'cache', 'system', 'prompt'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'claude.extendedTTL',
            section: 'providers',
            group: 'claude',
            label: t`Claude extended cache TTL`,
            description: t`Use a 1-hour prompt cache TTL instead of the default 5 minutes.`,
            keywords: ['claude', 'anthropic', 'cache', 'ttl', 'hour'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'claude.cachingAtDepth',
            section: 'providers',
            group: 'claude',
            label: t`Claude history cache depth`,
            description: t`Place a prompt cache breakpoint at a non-negative message depth from the end of history.`,
            keywords: ['claude', 'anthropic', 'cache', 'depth', 'history'],
            control: 'modeToggleNumber',
            modeKey: 'claude.cachingAtDepth',
            modes: getModeOptions('claude.cachingAtDepth'),
            defaultCustomValue: MODE_DEFINITIONS['claude.cachingAtDepth'].defaultCustomValue,
            applyMode: 'live',
            defaultValue: -1,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            min: 0,
            step: 1,
        },
        {
            key: 'claude.enableAdaptiveThinking',
            section: 'providers',
            group: 'claude',
            label: t`Claude adaptive thinking`,
            description: t`Enable adaptive thinking mode on supported Claude models.`,
            keywords: ['claude', 'anthropic', 'adaptive', 'thinking', 'reasoning'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'gemini.apiVersion',
            section: 'providers',
            group: 'gemini',
            label: t`Gemini API version`,
            description: t`API version segment used for Gemini requests.`,
            keywords: ['gemini', 'google', 'api', 'version', 'v1beta', 'v1alpha'],
            control: 'select',
            applyMode: 'live',
            defaultValue: 'v1beta',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 'v1beta', label: 'v1beta' },
                { value: 'v1alpha', label: 'v1alpha' },
            ],
        },
        {
            key: 'gemini.thoughtSignatures',
            section: 'providers',
            group: 'gemini',
            label: t`Gemini thought signatures`,
            description: t`Attach thought signature tokens when converting Gemini requests.`,
            keywords: ['gemini', 'google', 'thought', 'signature', 'thinking'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'gemini.enableSystemPromptCache',
            section: 'providers',
            group: 'gemini',
            label: t`Gemini system prompt cache`,
            description: t`Cache the system prompt prefix for Gemini requests routed through OpenRouter.`,
            keywords: ['gemini', 'openrouter', 'cache', 'system', 'prompt'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'gemini.enableHistoryCache',
            section: 'providers',
            group: 'gemini',
            label: t`Gemini history breakpoint cache`,
            description: t`Enable chat history cache breakpoints for Gemini requests routed through OpenRouter.`,
            keywords: ['gemini', 'openrouter', 'cache', 'history', 'breakpoint'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'gemini.cacheKeepRecentTurns',
            section: 'providers',
            group: 'gemini',
            label: t`Gemini uncached recent turns`,
            description: t`Number of recent turns kept after the history cache breakpoint.`,
            keywords: ['gemini', 'openrouter', 'cache', 'turns', 'recent'],
            control: 'number',
            applyMode: 'live',
            defaultValue: 2,
            dependsOn: ['gemini.enableHistoryCache'],
            visible: d => d['gemini.enableHistoryCache'] === true,
            min: 1,
            step: 1,
        },
        {
            key: 'gemini.image.personGeneration',
            section: 'providers',
            group: 'gemini',
            label: t`Gemini image person policy`,
            description: t`Control whether Gemini image generation may depict people.`,
            keywords: ['gemini', 'image', 'person', 'generation', 'policy'],
            control: 'select',
            applyMode: 'live',
            defaultValue: 'allow_adult',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: '', label: t`API default` },
                { value: 'allow_adult', label: 'allow_adult' },
                { value: 'allow_all', label: 'allow_all' },
                { value: 'dont_allow', label: 'dont_allow' },
            ],
        },
        {
            key: 'ollama.keepAlive',
            section: 'providers',
            group: 'ollama',
            label: t`Ollama keep-alive`,
            description: t`Choose how long Ollama keeps loaded models in memory after a request.`,
            keywords: ['ollama', 'keep', 'alive', 'memory', 'unload'],
            control: 'modeNumber',
            modeKey: 'ollama.keepAlive',
            modes: getModeOptions('ollama.keepAlive'),
            defaultCustomValue: MODE_DEFINITIONS['ollama.keepAlive'].defaultCustomValue,
            applyMode: 'live',
            defaultValue: -1,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            min: 1,
            step: 1,
            unit: 's',
        },
        {
            key: 'ollama.batchSize',
            section: 'providers',
            group: 'ollama',
            label: t`Ollama batch size`,
            description: t`Use the model default or set a positive custom batch size, usually a power of two.`,
            keywords: ['ollama', 'batch', 'size', 'num_batch'],
            control: 'modeNumber',
            modeKey: 'ollama.batchSize',
            modes: getModeOptions('ollama.batchSize'),
            defaultCustomValue: MODE_DEFINITIONS['ollama.batchSize'].defaultCustomValue,
            applyMode: 'live',
            defaultValue: -1,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            min: 1,
            step: 1,
        },
        {
            key: 'openai.randomizeUserId',
            section: 'providers',
            group: 'otherProviders',
            label: t`Randomize OpenAI user ID`,
            description: t`Send a randomized user identifier with OpenAI requests.`,
            keywords: ['openai', 'user', 'id', 'random', 'privacy'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'openai.captionSystemPrompt',
            section: 'providers',
            group: 'otherProviders',
            label: t`OpenAI caption system prompt`,
            description: t`Optional system prompt prepended to OpenAI image captioning requests.`,
            keywords: ['openai', 'caption', 'image', 'system', 'prompt'],
            control: 'textarea',
            applyMode: 'live',
            defaultValue: '',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'mistral.enablePrefix',
            section: 'providers',
            group: 'otherProviders',
            label: t`Mistral assistant prefix`,
            description: t`Enable prefix prefill for the trailing assistant message in Mistral requests.`,
            keywords: ['mistral', 'prefix', 'prefill', 'assistant'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'nanogpt.useDirectApi',
            section: 'providers',
            group: 'otherProviders',
            label: t`NanoGPT direct API host`,
            description: t`Use api.nano-gpt.com instead of nano-gpt.com for larger requests and longer inference. Keep disabled in IPv6-only environments.`,
            keywords: ['nanogpt', 'nano-gpt', 'direct', 'api', 'host', 'ipv6'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'deepl.formality',
            section: 'providers',
            group: 'otherProviders',
            label: t`DeepL formality`,
            description: t`Tone preference sent to the DeepL translation API.`,
            keywords: ['deepl', 'translate', 'formality', 'tone'],
            control: 'select',
            applyMode: 'live',
            defaultValue: 'default',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 'default', label: t`Default` },
                { value: 'more', label: 'more' },
                { value: 'less', label: 'less' },
                { value: 'prefer_more', label: 'prefer_more' },
                { value: 'prefer_less', label: 'prefer_less' },
            ],
        },
        {
            key: 'promptPlaceholder',
            section: 'providers',
            group: 'otherProviders',
            label: t`Prompt placeholder text`,
            description: t`Fallback message inserted when strict prompt post-processing requires a placeholder turn.`,
            keywords: ['prompt', 'placeholder', 'post-processing', 'strict'],
            control: 'text',
            applyMode: 'live',
            defaultValue: '[Start a new chat]',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            placeholder: '[Start a new chat]',
        },

        // ---------- performance (14) ----------
        {
            key: 'uploads.maxFileSizeMb',
            section: 'performance',
            group: 'uploads',
            label: t`Maximum upload file size`,
            description: t`Largest single uploaded file in megabytes. Set to 0 for no limit.`,
            keywords: ['upload', 'file', 'size', 'limit', 'megabytes'],
            control: 'number',
            applyMode: 'restart',
            defaultValue: 500,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            min: 0,
            step: 1,
            unit: 'MB',
        },
        {
            key: 'thumbnails.enabled',
            section: 'performance',
            group: 'thumbnails',
            label: t`Enable thumbnails`,
            description: t`Generate resized thumbnail images for avatars and media previews.`,
            keywords: ['thumbnails', 'images', 'avatar', 'media', 'resize'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'thumbnails.format',
            section: 'performance',
            group: 'thumbnails',
            label: t`Thumbnail format`,
            description: t`Output file format for newly generated thumbnails.`,
            keywords: ['thumbnails', 'format', 'webp', 'jpg', 'png', 'image'],
            control: 'select',
            applyMode: 'live',
            defaultValue: 'webp',
            dependsOn: ['thumbnails.enabled'],
            visible: d => d['thumbnails.enabled'] === true,
            options: [
                { value: 'webp', label: 'WebP' },
                { value: 'jpg', label: 'JPG' },
                { value: 'png', label: 'PNG' },
            ],
        },
        {
            key: 'thumbnails.quality',
            section: 'performance',
            group: 'thumbnails',
            label: t`Thumbnail quality`,
            description: t`Compression quality from 1 to 100 for WebP and JPG thumbnails.`,
            keywords: ['thumbnails', 'quality', 'webp', 'jpg', 'compression'],
            control: 'number',
            applyMode: 'live',
            defaultValue: 95,
            dependsOn: ['thumbnails.enabled', 'thumbnails.format'],
            visible: d => d['thumbnails.enabled'] === true && (d['thumbnails.format'] === 'webp' || d['thumbnails.format'] === 'jpg'),
            min: 1,
            max: 100,
            step: 1,
        },
        {
            key: 'performance.lazyLoadCharacters',
            section: 'performance',
            group: 'caching',
            label: t`Lazy-load characters`,
            description: t`Defer loading full character card details to speed up large libraries.`,
            keywords: ['performance', 'lazy', 'load', 'characters', 'memory'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'performance.memoryCacheCapacity',
            section: 'performance',
            group: 'caching',
            label: t`Memory cache capacity`,
            description: t`Maximum memory used for character card caching, such as auto or 100mb. Set to 0 to disable.`,
            keywords: ['performance', 'memory', 'cache', 'capacity', 'bytes'],
            control: 'text',
            applyMode: 'restart',
            defaultValue: 'auto',
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            placeholder: 'auto',
        },
        {
            key: 'performance.useDiskCache',
            section: 'performance',
            group: 'caching',
            label: t`Enable disk cache`,
            description: t`Cache parsed character card metadata on disk across restarts.`,
            keywords: ['performance', 'disk', 'cache', 'characters'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'performance.bundleFrontend',
            section: 'performance',
            group: 'caching',
            label: t`Bundle frontend assets`,
            description: t`Serve bundled and hashed frontend static assets selected during server startup.`,
            keywords: ['performance', 'bundle', 'frontend', 'webpack', 'assets'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'performance.requestCompression.enabled',
            section: 'performance',
            group: 'compression',
            label: t`Enable request compression`,
            description: t`Gzip-compress large client-to-server request payloads before sending them.`,
            keywords: ['performance', 'request', 'compression', 'gzip', 'payload'],
            control: 'toggle',
            applyMode: 'live',
            defaultValue: false,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'performance.requestCompression.minPayloadSize',
            section: 'performance',
            group: 'compression',
            label: t`Minimum payload size`,
            description: t`Smallest request body size eligible for gzip compression, such as 256kb.`,
            keywords: ['compression', 'min', 'payload', 'size', 'gzip'],
            control: 'text',
            applyMode: 'live',
            defaultValue: '256kb',
            dependsOn: ['performance.requestCompression.enabled'],
            visible: d => d['performance.requestCompression.enabled'] === true,
            placeholder: '256kb',
        },
        {
            key: 'performance.requestCompression.maxPayloadSize',
            section: 'performance',
            group: 'compression',
            label: t`Maximum payload size`,
            description: t`Largest request body size eligible for gzip compression, such as 8mb.`,
            keywords: ['compression', 'max', 'payload', 'size', 'gzip'],
            control: 'text',
            applyMode: 'live',
            defaultValue: '8mb',
            dependsOn: ['performance.requestCompression.enabled'],
            visible: d => d['performance.requestCompression.enabled'] === true,
            placeholder: '8mb',
        },
        {
            key: 'performance.requestCompression.timeout',
            section: 'performance',
            group: 'compression',
            label: t`Compression timeout`,
            description: t`Maximum time in milliseconds spent compressing a request payload.`,
            keywords: ['compression', 'timeout', 'ms', 'gzip'],
            control: 'number',
            applyMode: 'live',
            defaultValue: 4000,
            dependsOn: ['performance.requestCompression.enabled'],
            visible: d => d['performance.requestCompression.enabled'] === true,
            min: 1,
            step: 1,
            unit: 'ms',
        },
        {
            key: 'logging.enableAccessLog',
            section: 'performance',
            group: 'logging',
            label: t`Enable access log`,
            description: t`Write incoming HTTP requests to access.log and the server console.`,
            keywords: ['logging', 'access', 'log', 'http', 'file'],
            control: 'toggle',
            applyMode: 'restart',
            defaultValue: true,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
        },
        {
            key: 'logging.minLogLevel',
            section: 'performance',
            group: 'logging',
            label: t`Minimum log level`,
            description: t`Lowest severity level written to terminal logs.`,
            keywords: ['logging', 'level', 'debug', 'info', 'warn', 'error'],
            control: 'select',
            valueType: 'number',
            applyMode: 'live',
            defaultValue: 0,
            dependsOn: [],
            visible: ALWAYS_VISIBLE,
            options: [
                { value: 0, label: 'DEBUG' },
                { value: 1, label: 'INFO' },
                { value: 2, label: 'WARN' },
                { value: 3, label: 'ERROR' },
            ],
        },
    ];
}

function normalizeBareWhitelistHost(rawHost) {
    if (typeof rawHost !== 'string') return '';
    const trimmed = rawHost.trim();
    if (!trimmed || /[\s/?#@\\]/.test(trimmed)) return '';

    if (trimmed.startsWith('[')) {
        if (!trimmed.endsWith(']')) return '';
    } else if (trimmed.includes(':')) {
        return '';
    }

    const candidate = trimmed.startsWith('[') ? trimmed : trimmed.replace(/\.+$/, '');
    if (!candidate) return '';

    try {
        const parsed = new URL(`http://${candidate}`);
        if (parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
            return '';
        }
        return parsed.hostname.replace(/\.+$/, '').toLowerCase();
    } catch {
        return '';
    }
}

/**
 * Extracts a canonical lowercase hostname for `whitelistImportDomains` from
 * either a bare hostname or an `http://`/`https://` URL. Rejects explicit ports
 * (including default `:80` and `:443`), credentials, non-HTTP(S) schemes, and
 * paths/queries on bare hosts.
 * @param {string} raw Candidate host or URL
 * @returns {{ ok: true, host: string } | { ok: false, error: string }}
 */
export function extractImportWhitelistHost(raw) {
    if (typeof raw !== 'string') {
        return { ok: false, error: t`Enter a valid domain name or http(s) URL.` };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        return { ok: false, error: t`Enter a domain name or http(s) URL.` };
    }

    const schemeMatch = trimmed.match(/^(https?):\/\//i);
    if (schemeMatch) {
        const afterScheme = trimmed.slice(schemeMatch[0].length);
        const authorityEnd = afterScheme.search(/[/?#]/);
        const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
        if (!authority || authority.includes('@') || authority.includes('\\') || /\s/.test(authority)) {
            return { ok: false, error: t`Invalid import URL. Enter a domain or an http(s) URL without credentials.` };
        }
        const hasExplicitPort = authority.startsWith('[')
            ? /\]:/.test(authority)
            : authority.includes(':');
        if (hasExplicitPort) {
            return { ok: false, error: t`Ports are not allowed in import domain whitelist entries.` };
        }

        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            return { ok: false, error: t`Invalid import URL. Enter a domain or an http(s) URL.` };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { ok: false, error: t`Only http and https URLs can be extracted.` };
        }
        if (parsed.port) {
            return { ok: false, error: t`Ports are not allowed in import domain whitelist entries.` };
        }
        if (parsed.username || parsed.password) {
            return { ok: false, error: t`Credentials are not allowed in import domain whitelist entries.` };
        }
        const host = normalizeBareWhitelistHost(parsed.hostname);
        if (!host) {
            return { ok: false, error: t`Could not extract a valid hostname from the URL.` };
        }
        return { ok: true, host };
    }

    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
        return { ok: false, error: t`Only bare hostnames or http(s) URLs are supported.` };
    }

    const host = normalizeBareWhitelistHost(trimmed);
    if (!host) {
        return { ok: false, error: t`Enter a bare hostname without protocol, port, path, or spaces.` };
    }
    return { ok: true, host };
}

/**
 * Splits multi-line or comma-separated list input into trimmed, deduplicated entries.
 * @param {string} raw Raw text pasted or typed by the user
 * @returns {string[]}
 */
export function parseBatchListInput(raw) {
    if (typeof raw !== 'string') return [];
    const seen = new Set();
    const items = [];
    for (const part of raw.split(/[\r\n,]+/)) {
        const trimmed = part.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            items.push(trimmed);
        }
    }
    return items;
}

function resolveDraftWithDefaults(fields, draftValues) {
    const input = draftValues && typeof draftValues === 'object' ? draftValues : {};
    /** @type {Record<string, unknown>} */
    const resolved = {};
    for (const field of fields) {
        resolved[field.key] = input[field.key] === undefined ? field.defaultValue : input[field.key];
    }
    return resolved;
}

function getCandidateToggleValues(depField) {
    if (!depField) return [true, false];
    if (depField.control === 'select' && Array.isArray(depField.options)) {
        return depField.options.map(option => option.value);
    }
    if (depField.control === 'tribool') {
        return [true, false, 'auto'];
    }
    return [true, false];
}

function findHiddenAncestor(fieldKey, fieldMap, resolvedDraft, visited) {
    if (visited.has(fieldKey)) return null;
    const field = fieldMap.get(fieldKey);
    if (!field || field.visible(resolvedDraft)) {
        return null;
    }
    visited.add(fieldKey);

    for (const depKey of field.dependsOn) {
        const depField = fieldMap.get(depKey);
        if (depField && !depField.visible(resolvedDraft)) {
            continue;
        }
        const candidates = getCandidateToggleValues(depField);
        if (candidates.some(candidate => field.visible({ ...resolvedDraft, [depKey]: candidate }))) {
            return depKey;
        }
    }

    for (const depKey of field.dependsOn) {
        const depField = fieldMap.get(depKey);
        if (depField && !depField.visible(resolvedDraft)) {
            const ancestor = findHiddenAncestor(depKey, fieldMap, resolvedDraft, visited);
            if (ancestor) return ancestor;
        }
    }

    return field.dependsOn[0] ?? null;
}

/**
 * Returns the controlling visible ancestor field key when `fieldKey` is hidden
 * under `draftValues`, or `null` if the field is currently visible.
 * @param {string} fieldKey Target config key
 * @param {Record<string, unknown>} draftValues Current draft values (missing keys fall back to defaults)
 * @returns {string | null}
 */
export function resolveHiddenAncestor(fieldKey, draftValues = {}) {
    const fields = getConfigFields();
    const fieldMap = new Map(fields.map(field => [field.key, field]));
    const resolvedDraft = resolveDraftWithDefaults(fields, draftValues);
    return findHiddenAncestor(fieldKey, fieldMap, resolvedDraft, new Set());
}

/**
 * Searches managed config fields across sections by raw key, label, description,
 * and keywords, annotating hits whose parent toggle currently hides them.
 * @param {string} query User search query
 * @param {Record<string, unknown>} draftValues Current draft values (missing keys fall back to defaults)
 * @returns {SearchHit[]}
 */
export function searchConfigFields(query, draftValues = {}) {
    const normalized = String(query ?? '').trim().toLowerCase();
    if (!normalized) return [];

    const tokens = normalized.split(/\s+/).filter(Boolean);
    const sections = getConfigSections();
    const sectionLabels = new Map(sections.map(section => [section.id, section.label]));
    const fields = getConfigFields();
    const fieldMap = new Map(fields.map(field => [field.key, field]));
    const resolvedDraft = resolveDraftWithDefaults(fields, draftValues);

    /** @type {Array<{ score: number, hit: SearchHit }>} */
    const matches = [];

    for (const field of fields) {
        const keyLower = field.key.toLowerCase();
        const labelLower = field.label.toLowerCase();
        const descriptionLower = field.description.toLowerCase();
        const keywordsText = field.keywords.join(' ').toLowerCase();
        const sectionLabel = sectionLabels.get(field.section) ?? field.section;
        const haystack = `${keyLower} ${labelLower} ${descriptionLower} ${keywordsText} ${sectionLabel.toLowerCase()}`;

        if (!tokens.every(token => haystack.includes(token))) {
            continue;
        }

        let score = 3;
        if (keyLower === normalized) {
            score = 0;
        } else if (keyLower.includes(normalized)) {
            score = 1;
        } else if (labelLower.includes(normalized)) {
            score = 2;
        }

        const hiddenByKey = findHiddenAncestor(field.key, fieldMap, resolvedDraft, new Set());
        matches.push({
            score,
            hit: {
                key: field.key,
                section: field.section,
                sectionLabel,
                label: field.label,
                description: field.description,
                applyMode: field.applyMode,
                hiddenByKey,
                hiddenByLabel: hiddenByKey ? (fieldMap.get(hiddenByKey)?.label ?? hiddenByKey) : null,
            },
        });
    }

    matches.sort((a, b) => a.score - b.score || a.hit.key.localeCompare(b.hit.key));
    return matches.map(entry => entry.hit);
}

function resolveBool(rawValue, defaultValue) {
    if (rawValue === undefined || rawValue === null) return defaultValue;
    const lower = String(rawValue).trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    return rawValue;
}

function readBool(rawValue, defaultValue) {
    const resolved = resolveBool(rawValue, defaultValue);
    return typeof resolved === 'boolean' ? resolved : defaultValue;
}

/**
 * Mirrors `src/config-safety.js#validateConfigSafety` for live client-side
 * feedback across the Network and Security sections.
 * @param {Record<string, unknown>} mergedValues Flat dot-keyed config values
 * @param {{ securityOverride?: boolean }} [safetyContext] Read-only flags from `/structured/get`
 * @returns {{ codes: string[], messages: string[] }}
 */
export function evaluateConfigSafety(mergedValues, safetyContext = {}) {
    const values = mergedValues && typeof mergedValues === 'object' ? mergedValues : {};
    const codes = [];
    const messages = [];

    const listen = readBool(values.listen, false);
    if (listen) {
        const whitelistMode = readBool(values.whitelistMode, true);
        const basicAuthMode = readBool(values.basicAuthMode, false);
        const enableUserAccounts = readBool(values.enableUserAccounts, false);
        const securityOverride = readBool(safetyContext?.securityOverride, false);
        if (!whitelistMode && !basicAuthMode && !enableUserAccounts && !securityOverride) {
            codes.push('CONFIG_UNSAFE_NO_AUTH');
            messages.push(t`Cannot save: with "listen" on, you must enable one of whitelistMode, basicAuthMode, or enableUserAccounts (or set securityOverride: true). Otherwise the server will refuse to start.`);
        }
    }

    const ipv4 = resolveBool(values['protocol.ipv4'], true);
    const ipv6 = resolveBool(values['protocol.ipv6'], false);
    if (ipv4 === false && ipv6 === false) {
        codes.push('CONFIG_UNSAFE_NO_PROTOCOL');
        messages.push(t`Cannot save: at least one of protocol.ipv4 or protocol.ipv6 must be enabled (or set to "auto"). Otherwise the server will refuse to start.`);
    }

    return { codes, messages };
}

function getModeDefinition(fieldKey) {
    const def = MODE_DEFINITIONS[fieldKey];
    if (!def) {
        throw new Error(`Unsupported mode field: "${fieldKey}".`);
    }
    return def;
}

function parseModeCustomNumber(raw) {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : null;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/**
 * Converts a raw numeric config value into a semantic UI mode state.
 * @param {string} fieldKey One of the supported magic-number config keys
 * @param {number} value Raw config value
 * @returns {{ mode: string, value: number | null }}
 */
export function toModeState(fieldKey, value) {
    const def = getModeDefinition(fieldKey);
    for (const sentinel of def.sentinels) {
        if (value === sentinel.value) {
            return { mode: sentinel.mode, value: null };
        }
    }
    return { mode: def.customMode, value: parseModeCustomNumber(value) };
}

/**
 * Converts a semantic UI mode state back into its raw config integer value.
 * @param {string} fieldKey One of the supported magic-number config keys
 * @param {{ mode: string, value?: number | string | null }} modeState Current mode state
 * @returns {number | null}
 */
export function fromModeState(fieldKey, modeState) {
    const def = getModeDefinition(fieldKey);
    const mode = modeState?.mode;
    for (const sentinel of def.sentinels) {
        if (mode === sentinel.mode) {
            return sentinel.value;
        }
    }
    if (mode === def.customMode) {
        return parseModeCustomNumber(modeState?.value);
    }
    throw new Error(`Unsupported mode "${String(mode)}" for field "${fieldKey}".`);
}
