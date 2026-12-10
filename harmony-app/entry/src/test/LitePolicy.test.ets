import { describe, it, expect } from '@ohos/hypium';
import { DEFAULT_LOCAL_BASE_URL } from '../main/ets/EndpointUrl';
import {
  BridgeEndpointInfo,
  buildBridgeEndpointInfo,
  clearedEndpointTargetUrl,
  flavorName,
  formatDiagnosticsEndpoint,
  needsInitialEndpointSetup,
  notificationRemovedEventForBundle,
  openEndpointActionForBundle,
  reloadWebViewActionForBundle,
  shouldAutoOpenEndpointDialog,
  shouldStartLocalBackend,
  treatsLoopbackAsLocalRuntime,
} from '../main/ets/LitePolicy';

export default function litePolicyTest(): void {
  describe('LitePolicy', () => {
    it('requires initial endpoint setup only for unconfigured lite builds', 0, () => {
      expect(needsInitialEndpointSetup(false, false)).assertFalse();
      expect(needsInitialEndpointSetup(false, true)).assertFalse();
      expect(needsInitialEndpointSetup(true, false)).assertTrue();
      expect(needsInitialEndpointSetup(true, true)).assertFalse();
    });

    it('auto-opens endpoint dialog only on initial unconfigured lite launch', 0, () => {
      expect(shouldAutoOpenEndpointDialog(true, false, false)).assertTrue();
      expect(shouldAutoOpenEndpointDialog(true, true, false)).assertFalse();
      expect(shouldAutoOpenEndpointDialog(true, false, true)).assertFalse();

      expect(shouldAutoOpenEndpointDialog(false, false, false)).assertFalse();
      expect(shouldAutoOpenEndpointDialog(false, true, false)).assertTrue();
      expect(shouldAutoOpenEndpointDialog(false, true, true)).assertFalse();
    });

    it('gates local backend startup strictly to unconfigured full builds', 0, () => {
      expect(shouldStartLocalBackend(false, false)).assertTrue();
      expect(shouldStartLocalBackend(false, true)).assertFalse();
      expect(shouldStartLocalBackend(true, false)).assertFalse();
      expect(shouldStartLocalBackend(true, true)).assertFalse();
    });

    it('treats loopback as local runtime reset only in full builds', 0, () => {
      expect(treatsLoopbackAsLocalRuntime(false)).assertTrue();
      expect(treatsLoopbackAsLocalRuntime(true)).assertFalse();
    });

    it('clears endpoint to empty string in lite and loopback in full', 0, () => {
      expect(clearedEndpointTargetUrl(false)).assertEqual(DEFAULT_LOCAL_BASE_URL);
      const liteTarget: string = clearedEndpointTargetUrl(true);
      expect(liteTarget).assertEqual('');
      expect(liteTarget.includes('127.0.0.1')).assertFalse();
    });

    it('scopes notification removal event and action names by bundleName', 0, () => {
      const fullRemoved: string = notificationRemovedEventForBundle('com.luker.hmos');
      const liteRemoved: string = notificationRemovedEventForBundle('com.luker.hmos.lite');
      expect(fullRemoved).assertEqual('com.luker.hmos.event.NOTIFICATION_REMOVED');
      expect(liteRemoved).assertEqual('com.luker.hmos.lite.event.NOTIFICATION_REMOVED');
      expect(fullRemoved === liteRemoved).assertFalse();

      expect(openEndpointActionForBundle('com.luker.hmos.lite'))
        .assertEqual('com.luker.hmos.lite.action.OPEN_ENDPOINT_SETTINGS');
      expect(reloadWebViewActionForBundle('com.luker.hmos.lite'))
        .assertEqual('com.luker.hmos.lite.action.RELOAD_WEBVIEW');
      expect(notificationRemovedEventForBundle(''))
        .assertEqual('com.luker.hmos.event.NOTIFICATION_REMOVED');
    });

    it('formats diagnostics and bridge endpoint payloads', 0, () => {
      expect(flavorName(false)).assertEqual('full');
      expect(flavorName(true)).assertEqual('lite');
      expect(formatDiagnosticsEndpoint('')).assertEqual('<unconfigured>');
      expect(formatDiagnosticsEndpoint('   ')).assertEqual('<unconfigured>');
      expect(formatDiagnosticsEndpoint('https://remote.example')).assertEqual('https://remote.example');

      const liteUnconfigured: BridgeEndpointInfo = buildBridgeEndpointInfo('', false, true);
      expect(liteUnconfigured.baseUrl).assertEqual('');
      expect(liteUnconfigured.usesLocalRuntime).assertFalse();
      expect(liteUnconfigured.isLiteBuild).assertTrue();

      const fullLocal: BridgeEndpointInfo = buildBridgeEndpointInfo(DEFAULT_LOCAL_BASE_URL, true, false);
      expect(fullLocal.baseUrl).assertEqual(DEFAULT_LOCAL_BASE_URL);
      expect(fullLocal.usesLocalRuntime).assertTrue();
      expect(fullLocal.isLiteBuild).assertFalse();
    });
  });
}
