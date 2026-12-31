import { DEFAULT_LOCAL_PORT, resolveBaseUrl } from './EndpointUrl';

const DEFAULT_BUNDLE_SCOPE: string = 'com.luker.hmos';

export interface BridgeEndpointInfo {
  baseUrl: string;
  usesLocalRuntime: boolean;
  isLiteBuild: boolean;
}

export function needsInitialEndpointSetup(isLite: boolean, hasConfiguredEndpoint: boolean): boolean {
  return isLite && !hasConfiguredEndpoint;
}

export function shouldAutoOpenEndpointDialog(
  isLite: boolean,
  hasConfiguredEndpoint: boolean,
  hasLaunchAction: boolean,
): boolean {
  if (hasLaunchAction) {
    return false;
  }
  return isLite ? !hasConfiguredEndpoint : hasConfiguredEndpoint;
}

export function shouldStartLocalBackend(isLite: boolean, hasConfiguredEndpoint: boolean): boolean {
  return !isLite && !hasConfiguredEndpoint;
}

export function treatsLoopbackAsLocalRuntime(isLite: boolean): boolean {
  return !isLite;
}

export function clearedEndpointTargetUrl(isLite: boolean, localPort: number = DEFAULT_LOCAL_PORT): string {
  return resolveBaseUrl(null, isLite, localPort);
}

function scopeForBundle(bundleName: string): string {
  const trimmed: string = bundleName.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_BUNDLE_SCOPE;
}

export function notificationRemovedEventForBundle(bundleName: string): string {
  return `${scopeForBundle(bundleName)}.event.NOTIFICATION_REMOVED`;
}

export function openEndpointActionForBundle(bundleName: string): string {
  return `${scopeForBundle(bundleName)}.action.OPEN_ENDPOINT_SETTINGS`;
}

export function reloadWebViewActionForBundle(bundleName: string): string {
  return `${scopeForBundle(bundleName)}.action.RELOAD_WEBVIEW`;
}

export function flavorName(isLite: boolean): string {
  return isLite ? 'lite' : 'full';
}

export function formatDiagnosticsEndpoint(resolvedBaseUrl: string): string {
  const trimmed: string = resolvedBaseUrl.trim();
  return trimmed.length > 0 ? trimmed : '<unconfigured>';
}

export function buildBridgeEndpointInfo(
  baseUrl: string,
  usesLocalRuntime: boolean,
  isLiteBuild: boolean,
): BridgeEndpointInfo {
  return {
    baseUrl: baseUrl,
    usesLocalRuntime: usesLocalRuntime,
    isLiteBuild: isLiteBuild,
  };
}
