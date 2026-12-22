import { originOf } from './ExternalLinkPolicy';

export const VIDEO_CAPTURE_RESOURCE: string = 'TYPE_VIDEO_CAPTURE';

function httpOriginOf(raw: string): string {
  const origin: string = originOf(raw);
  return (origin.startsWith('http://') || origin.startsWith('https://')) ? origin : '';
}

/**
 * Returns true only when `requestOrigin` and `activeEndpointUrl` share the
 * exact normalized `http`/`https` scheme, host, and effective port.
 */
export function isAllowedCameraOrigin(requestOrigin: string, activeEndpointUrl: string): boolean {
  const activeOrigin: string = httpOriginOf(activeEndpointUrl);
  if (activeOrigin.length === 0) {
    return false;
  }
  return httpOriginOf(requestOrigin) === activeOrigin;
}

/**
 * Returns only camera capture resources when the requesting origin matches the
 * active Luker endpoint origin; returns an empty list otherwise.
 */
export function filterAllowedCameraResources(
  requestOrigin: string,
  activeEndpointUrl: string,
  requestedResources: Array<string>,
  topLevelUrl?: string,
): Array<string> {
  if (!isAllowedCameraOrigin(requestOrigin, activeEndpointUrl)) {
    return [];
  }
  if (topLevelUrl !== undefined && !isAllowedCameraOrigin(topLevelUrl, activeEndpointUrl)) {
    return [];
  }
  const allowed: Array<string> = [];
  for (let i = 0; i < requestedResources.length; i++) {
    if (requestedResources[i] === VIDEO_CAPTURE_RESOURCE) {
      allowed.push(requestedResources[i]);
    }
  }
  return allowed;
}
