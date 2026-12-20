import { describe, it, expect } from '@ohos/hypium';
import {
  VIDEO_CAPTURE_RESOURCE,
  filterAllowedCameraResources,
  isAllowedCameraOrigin,
} from '../main/ets/MediaPermissionPolicy';

const APP_URL: string = 'http://127.0.0.1:8000';

export default function mediaPermissionPolicyTest(): void {
  describe('MediaPermissionPolicy', () => {
    it('allows exact http and https origin matches', 0, () => {
      expect(isAllowedCameraOrigin('http://127.0.0.1:8000/', APP_URL)).assertTrue();
      expect(isAllowedCameraOrigin('HTTP://127.0.0.1:8000', APP_URL)).assertTrue();
      expect(isAllowedCameraOrigin('https://luker.example:443', 'https://luker.example')).assertTrue();
      expect(isAllowedCameraOrigin('https://LUKER.EXAMPLE:8443/chat', 'https://luker.example:8443')).assertTrue();
    });

    it('denies mismatched host, port, scheme, and invalid origins', 0, () => {
      expect(isAllowedCameraOrigin('http://127.0.0.1:8001', APP_URL)).assertFalse();
      expect(isAllowedCameraOrigin('https://127.0.0.1:8000', APP_URL)).assertFalse();
      expect(isAllowedCameraOrigin('http://localhost:8000', APP_URL)).assertFalse();
      expect(isAllowedCameraOrigin('https://evil.example', APP_URL)).assertFalse();
      expect(isAllowedCameraOrigin('https://evil.example', 'https://luker.example')).assertFalse();
      expect(isAllowedCameraOrigin('file:///data/index.html', 'file:///data/index.html')).assertFalse();
      expect(isAllowedCameraOrigin('', APP_URL)).assertFalse();
      expect(isAllowedCameraOrigin(APP_URL, '')).assertFalse();
    });

    it('filters requested resources to camera capture on matching origin only', 0, () => {
      const requested: Array<string> = [VIDEO_CAPTURE_RESOURCE, 'TYPE_AUDIO_CAPTURE', 'TYPE_MIDI_SYSEX'];
      const allowed: Array<string> = filterAllowedCameraResources(APP_URL, APP_URL, requested);
      expect(allowed.length).assertEqual(1);
      expect(allowed[0]).assertEqual(VIDEO_CAPTURE_RESOURCE);

      expect(filterAllowedCameraResources(APP_URL, APP_URL, ['TYPE_AUDIO_CAPTURE']).length).assertEqual(0);
      expect(filterAllowedCameraResources('https://evil.example', APP_URL, requested).length).assertEqual(0);
    });
  });
}
