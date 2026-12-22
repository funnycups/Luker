function resolveYamlBool(rawValue, defaultValue) {
    if (rawValue === undefined || rawValue === null) {
        return defaultValue;
    }
    const lower = String(rawValue).trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    return rawValue;
}

function readYamlBool(rawValue, defaultValue) {
    const resolved = resolveYamlBool(rawValue, defaultValue);
    return typeof resolved === 'boolean' ? resolved : defaultValue;
}

/**
 * Reject configs whose resolved values would crash the server on next startup.
 * Mirrors the exit-on-bad-config checks in src/users.js (verifySecuritySettings)
 * and src/server-main.js (IPv4/IPv6 guard) so a save in the admin UI cannot
 * leave the instance in a state that refuses to boot.
 * @param {unknown} parsed Parsed YAML root
 * @returns {{ codes: string[], errors: string[] }} Machine-readable codes for the
 *   frontend i18n layer, plus English fallback messages for non-UI clients.
 */
export function validateConfigSafety(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
            codes: ['CONFIG_UNSAFE_INVALID_ROOT'],
            errors: ['Refusing to save: config.yaml root must be a YAML mapping object.'],
        };
    }
    const codes = [];
    const errors = [];

    const listen = readYamlBool(parsed.listen, false);
    if (listen) {
        const whitelistMode = readYamlBool(parsed.whitelistMode, true);
        const basicAuthMode = readYamlBool(parsed.basicAuthMode, false);
        const enableUserAccounts = readYamlBool(parsed.enableUserAccounts, false);
        const securityOverride = readYamlBool(parsed.securityOverride, false);
        if (!whitelistMode && !basicAuthMode && !enableUserAccounts && !securityOverride) {
            codes.push('CONFIG_UNSAFE_NO_AUTH');
            errors.push(
                'Refusing to save: "listen" is enabled but every auth layer is off. ' +
                'Enable at least one of "whitelistMode", "basicAuthMode", or "enableUserAccounts" ' +
                '(or set "securityOverride: true" to opt out). ' +
                'Saving this config would cause the server to exit on next startup.',
            );
        }
    }

    const protocol = parsed.protocol;
    const ipv4Raw = protocol && typeof protocol === 'object' ? protocol.ipv4 : undefined;
    const ipv6Raw = protocol && typeof protocol === 'object' ? protocol.ipv6 : undefined;
    const ipv4 = resolveYamlBool(ipv4Raw, true);
    const ipv6 = resolveYamlBool(ipv6Raw, false);
    if (ipv4 === false && ipv6 === false) {
        codes.push('CONFIG_UNSAFE_NO_PROTOCOL');
        errors.push(
            'Refusing to save: both "protocol.ipv4" and "protocol.ipv6" are disabled. ' +
            'At least one must be enabled (or set to "auto") or the server will exit on next startup.',
        );
    }

    return { codes, errors };
}
