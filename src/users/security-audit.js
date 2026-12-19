import crypto from 'node:crypto';
import process from 'node:process';

import storage from 'node-persist';

import { color, getConfigValue } from '../util.js';
import { getPasswordHash, getPasswordSalt } from './crypto.js';
import { toKey } from './storage.js';

/**
 * Prints an error message and exits the process if necessary
 * @param {string} message The error message to print
 * @returns {void}
 */
function logSecurityAlert(message) {
    const { basicAuthMode, whitelistMode } = globalThis.COMMAND_LINE_ARGS;
    if (basicAuthMode || whitelistMode) return; // safe!
    console.error(color.red(message));
    if (getConfigValue('securityOverride', false, 'boolean')) {
        console.warn(color.red('Security has been overridden. If it\'s not a trusted network, change the settings.'));
        return;
    }
    process.exit(1);
}

/**
 * Generates a random password for each admin user without one, persists it,
 * and prints the resulting credentials to stderr. Caller is responsible for
 * deciding when this should run (i.e. no other protection layer is active).
 * @param {Array<import('../users.js').User>} adminUsers
 * @returns {Promise<void>}
 */
async function provisionRandomAdminPasswords(adminUsers) {
    const banner = '='.repeat(60);
    const sep = '-'.repeat(60);
    for (const user of adminUsers) {
        const password = crypto.randomBytes(12).toString('base64url');
        const salt = getPasswordSalt();
        user.password = getPasswordHash(password, salt);
        user.salt = salt;
        await storage.setItem(toKey(user.handle), user);
        console.error(color.red(banner));
        console.error(color.red(' Luker generated a random password for an admin account.'));
        console.error(color.red(' Save it now and change it after first login.'));
        console.error(color.red(sep));
        console.error(`   user: ${color.yellow(user.handle)}`);
        console.error(`   pass: ${color.yellow(password)}`);
        console.error(color.red(banner));
    }
}

/**
 * Binds security verification to a module-evaluation config snapshot.
 * @param {{ enableAccounts: boolean }} userConfig Config snapshot
 * @param {{ getAllEnabledUsers: () => Promise<import('../users.js').User[]> }} deps Dependencies
 */
export function createSecurityAudit(userConfig, { getAllEnabledUsers }) {
    const { enableAccounts } = userConfig;

    /**
     * Verifies the security settings and prints warnings if necessary
     * @returns {Promise<void>}
     */
    async function verifySecuritySettings() {
        const { listen, basicAuthMode } = globalThis.COMMAND_LINE_ARGS;

        // Skip all security checks as listen is set to false
        if (!listen) {
            return;
        }

        if (!enableAccounts) {
            logSecurityAlert('Your current Luker configuration is insecure (listening to non-localhost). Enable whitelisting, basic authentication or user accounts.');
        }

        const users = await getAllEnabledUsers();
        const unprotectedUsers = users.filter(x => !x.password);
        const unprotectedAdminUsers = unprotectedUsers.filter(x => x.admin);

        if (unprotectedUsers.length > 0) {
            console.warn(color.blue('A friendly reminder that the following users are not password protected:'));
            unprotectedUsers.map(x => `${color.yellow(x.handle)} ${color.red(x.admin ? '(admin)' : '')}`).forEach(x => console.warn(x));
            console.log();
            console.warn(`Consider setting a password in the admin panel or by using the ${color.blue('recover.js')} script.`);
            console.log();

            if (unprotectedAdminUsers.length > 0) {
                const { basicAuthMode: hasBasicAuth, whitelistMode: hasWhitelist } = globalThis.COMMAND_LINE_ARGS;
                if (!hasBasicAuth && !hasWhitelist) {
                    if (getConfigValue('securityOverride', false, 'boolean')) {
                        console.error(color.red('If you are not using basic authentication or whitelisting, you should set a password for all admin users.'));
                        console.warn(color.red('Security has been overridden. If it\'s not a trusted network, change the settings.'));
                    } else {
                        try {
                            await provisionRandomAdminPasswords(unprotectedAdminUsers);
                        } catch (err) {
                            console.error(color.red(`Failed to auto-provision admin passwords: ${err.message}`));
                            console.error(color.red('Refusing to start with unprotected admin accounts.'));
                            process.exit(1);
                        }
                    }
                }
            }
        }

        if (basicAuthMode) {
            const perUserBasicAuth = getConfigValue('perUserBasicAuth', false, 'boolean');
            if (perUserBasicAuth && !enableAccounts) {
                console.error(color.red(
                    'Per-user basic authentication is enabled, but user accounts are disabled. This configuration may be insecure.',
                ));
            } else if (!perUserBasicAuth) {
                const basicAuthUserName = getConfigValue('basicAuthUser.username', '');
                const basicAuthUserPassword = getConfigValue('basicAuthUser.password', '');
                if (!basicAuthUserName || !basicAuthUserPassword) {
                    console.warn(color.yellow(
                        'Basic Authentication is enabled, but username or password is not set or empty!',
                    ));
                }
            }
        }
    }

    return { verifySecuritySettings };
}
