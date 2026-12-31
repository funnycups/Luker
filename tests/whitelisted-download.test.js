import { describe, test, expect, jest, beforeAll, beforeEach } from '@jest/globals';

// The whitelist is read at module load. The env var override takes precedence over config.yaml.
process.env.SILLYTAVERN_WHITELISTIMPORTDOMAINS = JSON.stringify(['files.example.com', 'cdn.example.com']);

const fetchMock = jest.fn();
jest.unstable_mockModule('../src/net/fetch.js', () => ({
    default: fetchMock,
}));

/** @type {import('../src/import-whitelist.js').fetchFromWhitelistedHost} */
let fetchFromWhitelistedHost;

beforeAll(async () => {
    ({ fetchFromWhitelistedHost } = await import('../src/import-whitelist.js'));
});

beforeEach(() => {
    fetchMock.mockReset();
});

function mockResponse(status, location = null) {
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: (name) => (name.toLowerCase() === 'location' ? location : null) },
        body: { resume: jest.fn() },
    };
}

function requestedUrls() {
    return fetchMock.mock.calls.map(([url]) => String(url));
}

describe('fetchFromWhitelistedHost', () => {
    const fetchWithMock = (url) => fetchFromWhitelistedHost(url, { fetchImpl: fetchMock, maxRedirects: 5 });

    test('downloads from a whitelisted host without following redirects automatically', async () => {
        const final = mockResponse(200);
        fetchMock.mockResolvedValueOnce(final);

        await expect(fetchWithMock('https://files.example.com/card.png')).resolves.toMatchObject({ response: final, finalUrl: 'https://files.example.com/card.png' });
        expect(requestedUrls()).toEqual(['https://files.example.com/card.png']);
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    });

    test('rejects a host that is not whitelisted before requesting it', async () => {
        await expect(fetchWithMock('https://other.example.org/card.png')).rejects.toThrow('not in whitelistImportDomains');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('follows redirects between whitelisted hosts, including relative locations', async () => {
        const final = mockResponse(200);
        fetchMock
            .mockResolvedValueOnce(mockResponse(302, 'https://cdn.example.com/a/card.png'))
            .mockResolvedValueOnce(mockResponse(301, '../b/card.png'))
            .mockResolvedValueOnce(final);

        await expect(fetchWithMock('https://files.example.com/card.png')).resolves.toMatchObject({ response: final, finalUrl: 'https://cdn.example.com/b/card.png' });
        expect(requestedUrls()).toEqual([
            'https://files.example.com/card.png',
            'https://cdn.example.com/a/card.png',
            'https://cdn.example.com/b/card.png',
        ]);
    });

    test('stops when a redirect leads to a host that is not whitelisted', async () => {
        fetchMock.mockResolvedValueOnce(mockResponse(302, 'https://other.example.org/card.png'));

        await expect(fetchWithMock('https://files.example.com/card.png')).rejects.toThrow('not in whitelistImportDomains');
        expect(requestedUrls()).toEqual(['https://files.example.com/card.png']);
    });

    test('stops after too many redirects', async () => {
        fetchMock.mockImplementation(async () => mockResponse(302, 'https://files.example.com/again'));

        await expect(fetchWithMock('https://files.example.com/start')).rejects.toThrow('redirects');
        expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    test('returns a 3xx response without a location as the final response', async () => {
        const notModified = mockResponse(304);
        fetchMock.mockResolvedValueOnce(notModified);

        await expect(fetchWithMock('https://files.example.com/card.png')).resolves.toMatchObject({ response: notModified, finalUrl: 'https://files.example.com/card.png' });
    });
});
