import { describe, it, expect } from '@ohos/hypium';
import {
  assembleEntryParams,
  formatSystemProxyEnv,
  formatSystemProxyStateJson,
  sanitizeCompileCacheVersion,
  SystemProxyEnv
} from '../main/ets/BackendEntryParams';

export default function backendEntryParamsTest(): void {
  describe('BackendEntryParams', () => {
    it('keeps the keys the native launcher already parses', 0, () => {
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000);
      expect(params.includes('dataDir=/data/x')).assertTrue();
      expect(params.includes('script=/bootstrap.js')).assertTrue();
      expect(params.includes('port=8000')).assertTrue();
    });

    it('separates every parameter with a newline', 0, () => {
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000);
      expect(params.split('\n').length).assertEqual(3);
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
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000, proxy);
      expect(params.includes('LUKER_SYSTEM_PROXY_URL=http://127.0.0.1:7890')).assertTrue();
      expect(params.includes('LUKER_SYSTEM_PROXY_BYPASS=localhost,*.internal')).assertTrue();
      expect(params.split('\n').length).assertEqual(5);
    });

    it('forwards NODE_COMPILE_CACHE and sanitizes compile cache version keys', 0, () => {
      expect(sanitizeCompileCacheVersion('sha256:abc/123')).assertEqual('sha256_abc_123');
      expect(sanitizeCompileCacheVersion('   ')).assertEqual('default');

      const params: string = assembleEntryParams(
        '/data/x',
        '/bootstrap.js',
        8000,
        undefined,
        '/cache/node-compile-cache/v1'
      );
      expect(params.includes('NODE_COMPILE_CACHE=/cache/node-compile-cache/v1')).assertTrue();
      expect(params.split('\n').length).assertEqual(4);
    });

    it('serializes live system proxy state JSON and forwards LUKER_SYSTEM_PROXY_FILE', 0, () => {
      expect(formatSystemProxyStateJson(undefined)).assertEqual('{"url":"","bypass":[]}');
      const proxy: SystemProxyEnv = { url: 'http://127.0.0.1:7890', bypass: ['localhost', '*.internal'] };
      expect(formatSystemProxyStateJson(proxy))
        .assertEqual('{"url":"http://127.0.0.1:7890","bypass":["localhost","*.internal"]}');

      const params: string = assembleEntryParams(
        '/data/x',
        '/bootstrap.js',
        8000,
        proxy,
        undefined,
        '/files/system-proxy.json'
      );
      expect(params.includes('LUKER_SYSTEM_PROXY_FILE=/files/system-proxy.json')).assertTrue();
      expect(params.includes('LUKER_SYSTEM_PROXY_URL=')).assertFalse();
      expect(params.split('\n').length).assertEqual(4);
    });

    it('drops proxy exclusion entries containing newlines, control characters, or internal whitespace', 0, () => {
      const proxy: SystemProxyEnv | undefined = formatSystemProxyEnv('127.0.0.1', 7890, [
        'localhost',
        'evil\nNODE_OPTIONS=--eval=1',
        'bad\r\nLD_PRELOAD=/tmp/x.so',
        'has space',
        'ctrl\u0007host',
        '*.ok.local',
      ]);
      expect(proxy !== undefined).assertTrue();
      expect(proxy?.bypass.join(',')).assertEqual('localhost,*.ok.local');

      // Defense-in-depth inside assembleEntryParams even when callers bypass formatSystemProxyEnv.
      const crafted: SystemProxyEnv = {
        url: 'http://127.0.0.1:7890',
        bypass: ['localhost', 'injected\nEVIL=1', 'also\rbad'],
      };
      const params: string = assembleEntryParams('/data/x', '/bootstrap.js', 8000, crafted);
      expect(params.includes('EVIL=1')).assertFalse();
      expect(params.includes('LUKER_SYSTEM_PROXY_BYPASS=localhost')).assertTrue();
      expect(params.split('\n').length).assertEqual(5);
    });
  });
}
