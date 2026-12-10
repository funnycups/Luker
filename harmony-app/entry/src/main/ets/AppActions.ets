import BuildProfile from 'BuildProfile';
import {
  notificationRemovedEventForBundle,
  openEndpointActionForBundle,
  reloadWebViewActionForBundle,
} from './LitePolicy';

export const ACTION_OPEN_ENDPOINT_SETTINGS: string =
  openEndpointActionForBundle(BuildProfile.BUNDLE_NAME);
export const ACTION_RELOAD_WEBVIEW: string =
  reloadWebViewActionForBundle(BuildProfile.BUNDLE_NAME);
export const NOTIFICATION_REMOVED_EVENT: string =
  notificationRemovedEventForBundle(BuildProfile.BUNDLE_NAME);

// The Index page uses these exact strings in @StorageLink decorators. Keep
// both sides in sync when renaming one of them.
export const STORAGE_SERVER_URL: string = 'luker.serverUrl';
export const STORAGE_CUSTOM_ENDPOINT: string = 'luker.customEndpoint';
export const STORAGE_PENDING_ACTION: string = 'luker.pendingAction';
