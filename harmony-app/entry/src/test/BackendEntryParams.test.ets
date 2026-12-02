import { describe, it, expect } from '@ohos/hypium';
import { assembleEntryParams, formatSystemProxyEnv, SystemProxyEnv } from '../main/ets/BackendEntryParams';

export default function backendEntryParamsTest(): void {
  describe('BackendEntryParams', () => {
    it('carries the host pid so the capture client can name the devtools socket', 0, () => {
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000, 4321);
      expect(params.includes('LUKER_HOST_PID=4321')).assertTrue();
    });

    it('keeps the keys the native launcher already parses', 0, () => {
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000, 4321);
      expect(params.includes('dataDir=/data/x')).assertTrue();
      expect(params.includes('script=/bootstrap.js')).assertTrue();
      expect(params.includes('port=8000')).assertTrue();
    });

    it('separates every parameter with a newline', 0, () => {
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000, 4321);
      expect(params.split('\n').length).assertEqual(4);
    });

    it('formats valid IPv4 and IPv6 system HTTP proxies and rejects invalid entries', 0, () => {
      const ipv4: SystemProxyEnv | undefined = formatSystemProxyEnv('127.0.0.1', 7890, ['localhost', ' *.local ']);
      expect(ipv4 !== undefined).assertTrue();
      expect(ipv4?.url).assertEqual('http://127.0.0.1:7890');
      expect(ipv4?.bypass.join(',')).assertEqual('localhost,*.local');

      const ipv6: SystemProxyEnv | undefined = formatSystemProxyEnv('::1', 7890, []);
      expect(ipv6?.url).assertEqual('http://[::1]:7890');

      expect(formatSystemProxyEnv('', 7890, []) === undefined).assertTrue();
      expect(formatSystemProxyEnv('127.0.0.1', 0, []) === undefined).assertTrue();
      expect(formatSystemProxyEnv('127.0.0.1', 70000, []) === undefined).assertTrue();
    });

    it('forwards system proxy url and bypass env vars when configured', 0, () => {
      const proxy: SystemProxyEnv = { url: 'http://127.0.0.1:7890', bypass: ['localhost', '*.internal'] };
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000, 4321, proxy);
      expect(params.includes('LUKER_SYSTEM_PROXY_URL=http://127.0.0.1:7890')).assertTrue();
      expect(params.includes('LUKER_SYSTEM_PROXY_BYPASS=localhost,*.internal')).assertTrue();
      expect(params.split('\n').length).assertEqual(6);
    });
  });
}
