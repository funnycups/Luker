import { CONNECT_API_MAP } from '../../../script.js';
import { extension_settings } from '../../extensions.js';
import { proxies } from '../../openai.js';
import { getProfileCustomConnection } from '../../custom-providers.js';
import { createProfileResolver } from './profile-resolver-core.js';

export { createProfileResolver };

const defaultResolver = createProfileResolver({
    getConnectionManagerSettings: () => extension_settings?.connectionManager,
    getConnectApiMap: () => CONNECT_API_MAP,
    getProxies: () => proxies,
    getProfileCustomConnection,
});

export const {
    getChatCompletionConnectionProfiles,
    getChatCompletionConnectionProfileByName,
    resolveChatSourceFromApiAlias,
    resolveChatCompletionRequestProfile,
} = defaultResolver;
