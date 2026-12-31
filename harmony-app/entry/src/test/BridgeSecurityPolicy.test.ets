import { describe, it, expect } from '@ohos/hypium';
import {
  DEFAULT_DOWNLOAD_FILE_NAME,
  DiagnosticZipEntry,
  isAllowedAppOrigin,
  isAuthorizedBridgeCaller,
  nextTrackedMainFrameUrl,
  sanitizeDownloadFileName,
  selectDiagnosticZipsToPrune,
} from '../main/ets/BridgeSecurityPolicy';

export default function bridgeSecurityPolicyTest(): void {
  describe('BridgeSecurityPolicy', () => {
    it('authorizes privileged calls only when main frame, live URL, and calling frame match appOrigin', 0, () => {
      const appUrl: string = 'http://127.0.0.1:8003';
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8003/chat', appUrl, 'http://127.0.0.1:8003/chat', 'http://127.0.0.1:8003/chat'))
        .assertTrue();
      expect(isAuthorizedBridgeCaller('https://luker.example:443/app', 'https://luker.example'))
        .assertTrue();

      // Same-host default-port HTTP -> HTTPS redirect upgrade must keep bridge unlocked.
      expect(isAuthorizedBridgeCaller(
        'https://luker.example/chat',
        'http://luker.example',
        'https://luker.example/chat',
        'https://luker.example/chat',
      )).assertTrue();
      expect(isAllowedAppOrigin('https://[::1]', 'http://[::1]')).assertTrue();

      // HTTPS -> HTTP downgrade or explicit non-default port mismatch must be rejected.
      expect(isAuthorizedBridgeCaller('http://luker.example/chat', 'https://luker.example')).assertFalse();
      expect(isAuthorizedBridgeCaller('https://luker.example/chat', 'http://luker.example:8080')).assertFalse();
      expect(isAuthorizedBridgeCaller('https://127.0.0.1:8003/chat', appUrl)).assertFalse();

      // Missing or external main-frame origin must be rejected.
      expect(isAuthorizedBridgeCaller('', appUrl)).assertFalse();
      expect(isAuthorizedBridgeCaller('about:blank', appUrl)).assertFalse();
      expect(isAuthorizedBridgeCaller('https://evil.example/', appUrl)).assertFalse();
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8000/', appUrl)).assertFalse();
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8003/', '')).assertFalse();

      // Live URL or iframe calling frame mismatching appOrigin must be rejected.
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8003/', appUrl, 'https://evil.example/', 'http://127.0.0.1:8003/'))
        .assertFalse();
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8003/', appUrl, 'http://127.0.0.1:8003/', 'https://evil.example/frame'))
        .assertFalse();
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8003/', appUrl, 'http://127.0.0.1:8003/', 'about:srcdoc'))
        .assertFalse();
      expect(isAuthorizedBridgeCaller('http://127.0.0.1:8003/', appUrl, 'http://127.0.0.1:8003/', 'data:text/html,hi'))
        .assertFalse();
    });

    it('keeps active main-frame origin intact across intercepted blob and data downloads', 0, () => {
      const appUrl: string = 'http://127.0.0.1:8000';
      let tracked: string = nextTrackedMainFrameUrl('', 'page_begin', 'http://127.0.0.1:8000/');
      tracked = nextTrackedMainFrameUrl(tracked, 'page_end', 'http://127.0.0.1:8000/');
      expect(isAuthorizedBridgeCaller(tracked, appUrl, 'http://127.0.0.1:8000/', 'http://127.0.0.1:8000/')).assertTrue();

      // Clicking <a download> on blob: or data: hits load_intercept without navigating the document.
      tracked = nextTrackedMainFrameUrl(tracked, 'load_intercept', 'blob:http://127.0.0.1:8000/1234-5678');
      tracked = nextTrackedMainFrameUrl(tracked, 'load_intercept', 'data:application/json;base64,e30=');
      expect(tracked).assertEqual('http://127.0.0.1:8000/');
      expect(isAuthorizedBridgeCaller(tracked, appUrl, 'http://127.0.0.1:8000/', 'http://127.0.0.1:8000/')).assertTrue();

      // Renderer exit or endpoint switch clears tracked URL and revokes bridge access until next page_begin.
      tracked = nextTrackedMainFrameUrl(tracked, 'reset');
      expect(isAuthorizedBridgeCaller(tracked, appUrl)).assertFalse();
    });

    it('sanitizes download filenames against traversal, separators, control chars, and edge dots', 0, () => {
      expect(sanitizeDownloadFileName('backup-2026.zip')).assertEqual('backup-2026.zip');
      expect(sanitizeDownloadFileName('角色卡 (1).png')).assertEqual('角色卡 (1).png');
      expect(sanitizeDownloadFileName('../../etc/passwd')).assertEqual('etcpasswd');
      expect(sanitizeDownloadFileName('..\\..\\evil.json')).assertEqual('evil.json');
      expect(sanitizeDownloadFileName('a....b/c\\d.txt')).assertEqual('abcd.txt');
      expect(sanitizeDownloadFileName('  .hidden.json.  ')).assertEqual('hidden.json');
      expect(sanitizeDownloadFileName('bad\u0000\r\nname.txt')).assertEqual('badname.txt');
      expect(sanitizeDownloadFileName('..')).assertEqual(DEFAULT_DOWNLOAD_FILE_NAME);
      expect(sanitizeDownloadFileName('...')).assertEqual(DEFAULT_DOWNLOAD_FILE_NAME);
      expect(sanitizeDownloadFileName('   ')).assertEqual(DEFAULT_DOWNLOAD_FILE_NAME);
      expect(sanitizeDownloadFileName('')).assertEqual(DEFAULT_DOWNLOAD_FILE_NAME);
      expect(sanitizeDownloadFileName(undefined)).assertEqual(DEFAULT_DOWNLOAD_FILE_NAME);
    });

    it('prunes older diagnostics zips while retaining the 3 newest and protected archive', 0, () => {
      const entries: Array<DiagnosticZipEntry> = [
        { name: 'luker-diagnostics-1.zip', mtime: 100 },
        { name: 'luker-diagnostics-2.zip', mtime: 200 },
        { name: 'luker-diagnostics-3.zip', mtime: 300 },
        { name: 'luker-diagnostics-4.zip', mtime: 400 },
        { name: 'luker-diagnostics-5.zip', mtime: 500 },
        { name: 'unrelated.zip', mtime: 50 },
      ];
      const stale: Array<string> = selectDiagnosticZipsToPrune(entries, 3, 'luker-diagnostics-5.zip');
      expect(stale.join(',')).assertEqual('luker-diagnostics-2.zip,luker-diagnostics-1.zip');

      // Clock skew: freshly written protected archive has an older mtime but must still be kept.
      const skewed: Array<DiagnosticZipEntry> = [
        { name: 'luker-diagnostics-a.zip', mtime: 1000 },
        { name: 'luker-diagnostics-b.zip', mtime: 2000 },
        { name: 'luker-diagnostics-c.zip', mtime: 3000 },
        { name: 'luker-diagnostics-new.zip', mtime: 10 },
      ];
      const skewedStale: Array<string> = selectDiagnosticZipsToPrune(skewed, 3, 'luker-diagnostics-new.zip');
      expect(skewedStale.join(',')).assertEqual('luker-diagnostics-a.zip');
    });
  });
}
