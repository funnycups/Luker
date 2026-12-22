/**
 * Tests for src/vectors/model-list.js.
 *
 * The module is a dispatcher over per-provider catalog endpoints. These tests
 * pin the request URL, auth header and response mapping for every supported
 * source, plus the reverse-proxy credential precedence.
 */

import { describe, test, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fetchMockHandler = async () => {
    throw new Error('Unexpected node-fetch call');
};

jest.unstable_mockModule('node-fetch', () => ({
    default: async (url, options) => fetchMockHandler(String(url), options),
}));

/** @type {typeof import('../../src/vectors/model-list.js')} */
let mod;
/** @type {typeof import('../../src/secrets/manager.js').SecretManager} */
let SecretManager;
/** @type {typeof import('../../src/secrets/manager.js').SECRET_KEYS} */
let SECRET_KEYS;
/** @type {typeof import('../../src/storage/index.js').getSettingsRepo} */
let getSettingsRepo;
/** @type {typeof import('../../src/storage/index.js').initStorage} */
let initStorage;

const HANDLE = 'test-user';
let tmpDir;
let dirs;

function defaultSettings() {
    return {
        extension_settings: {
            connectionManager: {
                profiles: [
                    { id: 'oai', 'base-url': 'https://oai-gw.example/v1' },
                    { id: 'cohere', 'base-url': 'https://cohere-gw.example/v1' },
                    { id: 'jina', 'base-url': 'https://jina-gw.example/v1' },
                    { id: 'gw', 'base-url': 'https://gw.local' },
                ],
            },
        },
    };
}

function writeSecret(key, value, options) {
    return new SecretManager(dirs).writeSecret(key, value, 'test', options);
}

async function writeSettings(doc) {
    await getSettingsRepo().save(HANDLE, doc);
}

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vector-model-list-'));
    dirs = {
        root: tmpDir,
        backups: path.join(tmpDir, 'backups'),
    };
    fs.mkdirSync(dirs.backups, { recursive: true });

    const storage = await import('../../src/storage/index.js');
    initStorage = storage.initStorage;
    getSettingsRepo = storage.getSettingsRepo;
    await initStorage({
        mode: 'fs',
        directoriesByHandle: (h) => {
            if (h !== HANDLE) throw new Error(`unexpected handle: ${h}`);
            return dirs;
        },
    });

    const secretsMod = await import('../../src/secrets/manager.js');
    SecretManager = secretsMod.SecretManager;
    SECRET_KEYS = secretsMod.SECRET_KEYS;

    mod = await import('../../src/vectors/model-list.js');
});

beforeEach(async () => {
    fetchMockHandler = async () => {
        throw new Error('Unexpected node-fetch call');
    };
    const secretsPath = path.join(dirs.root, 'secrets.json');
    if (fs.existsSync(secretsPath)) {
        fs.unlinkSync(secretsPath);
    }
    await writeSettings(defaultSettings());
});

afterAll(() => {
    if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = null;
    }
});

function jsonResponse(body, { ok = true, status = 200, statusText = 'OK' } = {}) {
    return {
        ok,
        status,
        statusText,
        text: async () => JSON.stringify(body),
        json: async () => body,
    };
}

function makeFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url: String(url), options });
        return handler(String(url), options);
    };
    return { fetchImpl, calls };
}

function makeRequest(body) {
    return { body, user: { profile: { handle: HANDLE }, directories: dirs } };
}

describe('listModels — OpenAI', () => {
    test('filters embedding models and sends the bearer key', async () => {
        writeSecret(SECRET_KEYS.OPENAI, 'sk-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            data: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'text-embedding-3-large' }],
        }));

        const models = await mod.listModels({
            source: 'openai',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.openai.com/v1/models');
        expect(calls[0].options.headers.Authorization).toBe('Bearer sk-test');
        expect(models).toEqual([
            { id: 'text-embedding-3-small' },
            { id: 'text-embedding-3-large' },
        ]);
    });

    test('reverse proxy URL and password take precedence over the saved secret', async () => {
        writeSecret(SECRET_KEYS.OPENAI, 'sk-saved');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [{ id: 'text-embedding-3-small' }] }));

        await mod.listModels({
            source: 'openai',
            request: makeRequest({ reverse_proxy: 'https://proxy.local/v1/', proxy_password: 'proxy-key' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://proxy.local/v1/models');
        expect(calls[0].options.headers.Authorization).toBe('Bearer proxy-key');
    });

    test('custom OpenAI-compatible endpoints are not filtered by model name', async () => {
        const { fetchImpl } = makeFetch(() => jsonResponse({
            data: [{ id: 'BAAI/bge-m3' }, { id: 'some-chat-model' }],
        }));

        const models = await mod.listModels({
            source: 'openai',
            request: makeRequest({ reverse_proxy: 'https://proxy.local/v1', proxy_password: 'proxy-key' }),
            fetchImpl,
        });

        expect(models.map(model => model.id)).toEqual(['BAAI/bge-m3', 'some-chat-model']);
    });

    test('base_url + secret_id resolves saved secret and disables official name filtering across cloud vector sources', async () => {
        const oaiSecretId = writeSecret(SECRET_KEYS.OPENAI, 'sk-oai-gw');
        const cohereSecretId = writeSecret(SECRET_KEYS.COHERE, 'sk-cohere-gw');
        const jinaSecretId = writeSecret(SECRET_KEYS.JINA, 'sk-jina-gw');

        const oai = makeFetch(() => jsonResponse({ data: [{ id: 'bge-large-en' }] }));
        const oaiModels = await mod.listModels({
            source: 'openai',
            request: makeRequest({ base_url: 'https://oai-gw.example/v1', secret_id: oaiSecretId }),
            fetchImpl: oai.fetchImpl,
        });
        expect(oai.calls[0].url).toBe('https://oai-gw.example/v1/models');
        expect(oai.calls[0].options.headers.Authorization).toBe('Bearer sk-oai-gw');
        expect(oaiModels).toEqual([{ id: 'bge-large-en' }]);

        const cohere = makeFetch(() => jsonResponse({ models: [{ name: 'embed-v4.0' }] }));
        const cohereModels = await mod.listModels({
            source: 'cohere',
            mode: 'embed',
            request: makeRequest({ base_url: 'https://cohere-gw.example/v1', secret_id: cohereSecretId }),
            fetchImpl: cohere.fetchImpl,
        });
        expect(cohere.calls[0].url).toBe('https://cohere-gw.example/v1/models?endpoint=embed');
        expect(cohere.calls[0].options.headers.Authorization).toBe('Bearer sk-cohere-gw');
        expect(cohereModels).toEqual([{ id: 'embed-v4.0', name: 'embed-v4.0' }]);

        const jina = makeFetch(() => jsonResponse({
            data: [{ id: 'jina-embeddings-v3', name: 'Jina v3', output_modalities: ['embeddings'] }],
        }));
        const jinaModels = await mod.listModels({
            source: 'jina',
            mode: 'embed',
            request: makeRequest({ base_url: 'https://jina-gw.example/v1', secret_id: jinaSecretId }),
            fetchImpl: jina.fetchImpl,
        });
        expect(jina.calls[0].url).toBe('https://jina-gw.example/v1/models');
        expect(jina.calls[0].options.headers.Authorization).toBe('Bearer sk-jina-gw');
        expect(jinaModels).toEqual([{ id: 'jina-embeddings-v3', name: 'Jina v3' }]);
    });

    test('blocks saved secret exfiltration to unsaved base_url on non-draft requests', async () => {
        writeSecret(SECRET_KEYS.OPENAI, 'sk-saved-secret');
        await writeSettings({});
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [] }));

        await expect(mod.listModels({
            source: 'openai',
            request: makeRequest({ base_url: 'https://attacker.example/v1' }),
            fetchImpl,
        })).rejects.toMatchObject({ status: 403, code: 'secret_url_mismatch' });
        expect(calls).toHaveLength(0);
    });

    test('supports keyless custom base_url for cohere (/v1/models), chutes, nanogpt, and preserves ollama proxy subpath', async () => {
        const cohere = makeFetch(() => jsonResponse({ models: [{ name: 'embed-v4.0' }] }));
        const cohereModels = await mod.listModels({
            source: 'cohere',
            mode: 'embed',
            request: makeRequest({ base_url: 'https://cohere-gw.example' }),
            fetchImpl: cohere.fetchImpl,
        });
        expect(cohere.calls[0].url).toBe('https://cohere-gw.example/v1/models?endpoint=embed');
        expect(cohere.calls[0].options.headers.Authorization).toBeUndefined();
        expect(cohereModels).toEqual([{ id: 'embed-v4.0', name: 'embed-v4.0' }]);

        const cohereProxy = makeFetch(() => jsonResponse({ models: [{ name: 'embed-v4.0' }] }));
        await mod.listModels({
            source: 'cohere',
            mode: 'embed',
            request: makeRequest({ reverse_proxy: 'https://proxy.local/custom/cohere', proxy_password: '' }),
            fetchImpl: cohereProxy.fetchImpl,
        });
        expect(cohereProxy.calls[0].url).toBe('https://proxy.local/custom/cohere/models?endpoint=embed');

        const chutes = makeFetch(() => jsonResponse({ data: [{ id: 'chutes-embed' }] }));
        const chutesModels = await mod.listModels({
            source: 'chutes',
            request: makeRequest({ base_url: 'https://chutes-gw.example/v1' }),
            fetchImpl: chutes.fetchImpl,
        });
        expect(chutes.calls[0].url).toBe('https://chutes-gw.example/v1/models');
        expect(chutes.calls[0].options.headers.Authorization).toBeUndefined();
        expect(chutesModels).toEqual([{ id: 'chutes-embed', name: 'chutes-embed' }]);

        const nanogpt = makeFetch(() => jsonResponse({ data: [{ id: 'nano-embed' }] }));
        const nanoModels = await mod.listModels({
            source: 'nanogpt',
            request: makeRequest({ base_url: 'https://nano-gw.example/api' }),
            fetchImpl: nanogpt.fetchImpl,
        });
        expect(nanogpt.calls[0].url).toBe('https://nano-gw.example/api/v1/models');
        expect(nanogpt.calls[0].options.headers.Authorization).toBeUndefined();
        expect(nanoModels).toEqual([{ id: 'nano-embed', name: 'nano-embed' }]);

        const siliconflow = makeFetch(() => jsonResponse({ data: [{ id: 'custom-embed-model' }] }));
        const sfModels = await mod.listModels({
            source: 'siliconflow',
            request: makeRequest({ base_url: 'https://sf-gw.example/v1' }),
            fetchImpl: siliconflow.fetchImpl,
        });
        expect(siliconflow.calls[0].url).toBe('https://sf-gw.example/v1/models');
        expect(sfModels).toEqual([{ id: 'custom-embed-model' }]);

        const mistral = makeFetch(() => jsonResponse({
            data: [
                { id: 'mistral-embed', capabilities: { embedding: true } },
                { id: 'mistral-large', capabilities: { completion_chat: true } },
            ],
        }));
        writeSecret(SECRET_KEYS.MISTRALAI, 'mk-1');
        const mistralModels = await mod.listModels({
            source: 'mistral',
            request: makeRequest({}),
            fetchImpl: mistral.fetchImpl,
        });
        expect(mistral.calls[0].url).toBe('https://api.mistral.ai/v1/models');
        expect(mistralModels).toEqual([{ id: 'mistral-embed', name: 'mistral-embed' }]);

        const ollama = makeFetch(() => jsonResponse({ models: [{ name: 'nomic-embed-text' }] }));
        const ollamaModels = await mod.listModels({
            source: 'ollama',
            request: makeRequest({ reverse_proxy: 'http://proxy.local/sub/ollama' }),
            fetchImpl: ollama.fetchImpl,
        });
        expect(ollama.calls[0].url).toBe('http://proxy.local/sub/ollama/api/tags');
        expect(ollamaModels).toEqual([{ id: 'nomic-embed-text' }]);
    });
});

describe('listModels — Cohere', () => {
    test('uses endpoint=embed for embedding profiles', async () => {
        writeSecret(SECRET_KEYS.COHERE, 'co-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            models: [{ name: 'embed-english-v3.0' }, { name: 'embed-multilingual-v3.0' }],
        }));

        const models = await mod.listModels({
            source: 'cohere',
            mode: 'embed',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.cohere.com/v1/models?endpoint=embed');
        expect(models).toEqual([
            { id: 'embed-english-v3.0', name: 'embed-english-v3.0' },
            { id: 'embed-multilingual-v3.0', name: 'embed-multilingual-v3.0' },
        ]);
    });

    test('uses endpoint=rerank for rerank profiles', async () => {
        writeSecret(SECRET_KEYS.COHERE, 'co-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ models: [{ name: 'rerank-v3.5' }] }));

        await mod.listModels({
            source: 'cohere',
            mode: 'rerank',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.cohere.com/v1/models?endpoint=rerank');
    });

    test('allows saved Cohere secret on both api.cohere.ai and api.cohere.com official origins without profile allowlist', async () => {
        writeSecret(SECRET_KEYS.COHERE, 'co-saved');
        await writeSettings({});
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ models: [{ name: 'embed-v4.0' }] }));

        const models = await mod.listModels({
            source: 'cohere',
            mode: 'embed',
            request: makeRequest({ base_url: 'https://api.cohere.ai/v1' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.cohere.ai/v1/models?endpoint=embed');
        expect(calls[0].options.headers.Authorization).toBe('Bearer co-saved');
        expect(models).toEqual([{ id: 'embed-v4.0', name: 'embed-v4.0' }]);
    });
});

describe('listModels — Jina', () => {
    test('strips the catalog prefix and keeps embedding models', async () => {
        const { fetchImpl } = makeFetch(() => jsonResponse({
            data: [
                { id: 'jina-ai/jina-embeddings-v3', name: 'Jina Embeddings v3', output_modalities: ['embeddings'] },
                { id: 'jina-ai/jina-reranker-v3', name: 'Jina Reranker v3', output_modalities: ['text'] },
            ],
        }));

        const models = await mod.listModels({
            source: 'jina',
            mode: 'embed',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(models).toEqual([{ id: 'jina-embeddings-v3', name: 'Jina Embeddings v3' }]);
    });

    test('keeps reranker and colbert models for rerank profiles', async () => {
        const { fetchImpl } = makeFetch(() => jsonResponse({
            data: [
                { id: 'jina-ai/jina-embeddings-v3', output_modalities: ['embeddings'] },
                { id: 'jina-ai/jina-reranker-v2-base-multilingual', output_modalities: ['text'] },
                { id: 'jina-ai/jina-colbert-v2', output_modalities: ['embeddings'] },
            ],
        }));

        const models = await mod.listModels({
            source: 'jina',
            mode: 'rerank',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(models.map(model => model.id)).toEqual([
            'jina-reranker-v2-base-multilingual',
            'jina-colbert-v2',
        ]);
    });
});

describe('listModels — Together AI', () => {
    test('keeps type=embedding and prefers display_name', async () => {
        const { fetchImpl } = makeFetch(() => jsonResponse({
            data: [
                { id: 'chat-model', type: 'chat', display_name: 'Chat' },
                { id: 'BAAI/bge-large-en-v1.5', type: 'embedding', display_name: 'BGE Large' },
            ],
        }));

        const models = await mod.listModels({
            source: 'togetherai',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(models).toEqual([{ id: 'BAAI/bge-large-en-v1.5', name: 'BGE Large' }]);
    });
});

describe('listModels — OpenRouter', () => {
    test('asks for embeddings output modality and maps names', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            data: [{ id: 'openai/text-embedding-3-large', name: 'OpenAI: Text Embedding 3 Large' }],
        }));

        const models = await mod.listModels({
            source: 'openrouter',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://openrouter.ai/api/v1/models?output_modalities=embeddings');
        expect(models).toEqual([{ id: 'openai/text-embedding-3-large', name: 'OpenAI: Text Embedding 3 Large' }]);
    });
});

describe('listModels — ElectronHub', () => {
    test('keeps models exposing /v1/embeddings', async () => {
        const { fetchImpl } = makeFetch(() => jsonResponse({
            data: [
                { id: 'gpt-4o', endpoints: ['/v1/chat/completions'] },
                { id: 'text-embedding-3-small', endpoints: ['/v1/embeddings'] },
            ],
        }));

        const models = await mod.listModels({
            source: 'electronhub',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(models.map(model => model.id)).toEqual(['text-embedding-3-small']);
    });
});

describe('listModels — Chutes', () => {
    test('maps slug to id and name to label', async () => {
        writeSecret(SECRET_KEYS.CHUTES, 'ch-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            items: [{ slug: 'chutes-qwen-qwen3-embedding-8b', name: 'Qwen3 Embedding 8B' }],
        }));

        const models = await mod.listModels({
            source: 'chutes',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.chutes.ai/chutes/?template=embedding&include_public=true&limit=999');
        expect(models).toEqual([{ id: 'chutes-qwen-qwen3-embedding-8b', name: 'Qwen3 Embedding 8B' }]);
    });
});

describe('listModels — NanoGPT', () => {
    test('maps id and name from the embedding catalog', async () => {
        writeSecret(SECRET_KEYS.NANOGPT, 'ng-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            data: [{ id: 'nvidia/Nemotron-3.5-Embed-1B-BF16', name: 'Nemotron 3.5 Embed 1B' }],
        }));

        const models = await mod.listModels({
            source: 'nanogpt',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://nano-gpt.com/api/v1/embedding-models');
        expect(models).toEqual([{ id: 'nvidia/Nemotron-3.5-Embed-1B-BF16', name: 'Nemotron 3.5 Embed 1B' }]);
    });

    test('allows saved NanoGPT secret on both nano-gpt.com and api.nano-gpt.com official origins without profile allowlist', async () => {
        writeSecret(SECRET_KEYS.NANOGPT, 'ng-saved');
        await writeSettings({});
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            data: [{ id: 'text-embedding-3-small', name: 'TE3 Small' }],
        }));

        const models = await mod.listModels({
            source: 'nanogpt',
            request: makeRequest({ base_url: 'https://api.nano-gpt.com/api/v1' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.nano-gpt.com/api/v1/models');
        expect(calls[0].options.headers.Authorization).toBe('Bearer ng-saved');
        expect(models).toEqual([{ id: 'text-embedding-3-small', name: 'TE3 Small' }]);
    });
});

describe('listModels — SiliconFlow', () => {
    test('uses the international endpoint by default', async () => {
        writeSecret(SECRET_KEYS.SILICONFLOW, 'sf-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [{ id: 'Qwen/Qwen3-Embedding-0.6B' }] }));

        await mod.listModels({
            source: 'siliconflow',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.siliconflow.com/v1/models?type=text&sub_type=embedding');
    });

    test('uses the China endpoint when siliconflow_endpoint=cn', async () => {
        writeSecret(SECRET_KEYS.SILICONFLOW, 'sf-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [] }));

        await mod.listModels({
            source: 'siliconflow',
            request: makeRequest({ siliconflow_endpoint: 'cn' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.siliconflow.cn/v1/models?type=text&sub_type=embedding');
    });
});

describe('listModels — Workers AI', () => {
    test('requires an account id', async () => {
        writeSecret(SECRET_KEYS.WORKERS_AI, 'cf-test');

        await expect(mod.listModels({
            source: 'workers_ai',
            request: makeRequest({}),
            fetchImpl: async () => jsonResponse({ result: [] }),
        })).rejects.toThrow('Cloudflare Account ID is required.');
    });

    test('maps result names to ids', async () => {
        writeSecret(SECRET_KEYS.WORKERS_AI, 'cf-test');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            result: [{ name: '@cf/baai/bge-m3' }, { name: '@cf/baai/bge-large-en-v1.5' }],
        }));

        const models = await mod.listModels({
            source: 'workers_ai',
            request: makeRequest({ workers_ai_account_id: 'acct-1' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://api.cloudflare.com/client/v4/accounts/acct-1/ai/models/search?task=Text+Embeddings&per_page=100');
        expect(models).toEqual([
            { id: '@cf/baai/bge-m3', name: '@cf/baai/bge-m3' },
            { id: '@cf/baai/bge-large-en-v1.5', name: '@cf/baai/bge-large-en-v1.5' },
        ]);
    });
});

describe('listModels — Google AI Studio', () => {
    test('keeps models that support embedContent', async () => {
        writeSecret(SECRET_KEYS.MAKERSUITE, 'google-key');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            models: [
                { name: 'models/text-embedding-005', supportedGenerationMethods: ['embedContent', 'batchEmbedContents'] },
                { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            ],
        }));

        const models = await mod.listModels({
            source: 'palm',
            request: makeRequest({}),
            fetchImpl,
        });

        expect(calls[0].url).toContain('https://generativelanguage.googleapis.com/v1beta/models');
        expect(calls[0].url).toContain('key=google-key');
        expect(models).toEqual([{ id: 'text-embedding-005', name: 'text-embedding-005' }]);
    });

    test('uses stored secret for base_url and ignores stale proxy_password', async () => {
        writeSecret(SECRET_KEYS.MAKERSUITE, 'stored-ms-key');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            models: [{ name: 'models/text-embedding-005', supportedGenerationMethods: ['embedContent'] }],
        }));

        await mod.listModels({
            source: 'palm',
            request: makeRequest({ base_url: 'https://gw.local/v1beta', proxy_password: 'stale-password' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://gw.local/v1beta/models?key=stored-ms-key&pageSize=1000');
    });

    test('reverse_proxy preserves prefix and never leaks stored secret when proxy_password is empty', async () => {
        writeSecret(SECRET_KEYS.MAKERSUITE, 'stored-ms-key');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            models: [{ name: 'models/text-embedding-005', supportedGenerationMethods: ['embedContent'] }],
        }));

        await mod.listModels({
            source: 'palm',
            request: makeRequest({ reverse_proxy: 'https://gw.local/legacy/v1', proxy_password: '' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://gw.local/legacy/v1/v1beta/models?key=&pageSize=1000');
    });

    test.each(['not-a-url', 'ftp://gw.local/v1beta'])('rejects invalid base_url (%s) with ProbeError 400 invalid_url', async (baseUrl) => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ models: [] }));

        await expect(mod.listModels({
            source: 'palm',
            request: makeRequest({ base_url: baseUrl }),
            fetchImpl,
        })).rejects.toMatchObject({ status: 400, code: 'invalid_url' });

        expect(calls).toHaveLength(0);
    });
});

describe('listModels — Vertex AI', () => {
    test('keeps publisher models whose id contains embedding', async () => {
        const { privateKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        writeSecret(SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, JSON.stringify({
            project_id: 'test-project',
            client_email: 'tester@test-project.iam.gserviceaccount.com',
            private_key: privateKey,
            token_uri: 'https://oauth2.googleapis.com/token',
        }));
        fetchMockHandler = async (url) => {
            if (url === 'https://oauth2.googleapis.com/token') {
                return jsonResponse({ access_token: 'full-token', expires_in: 3600 });
            }
            throw new Error(`Unexpected OAuth fetch: ${url}`);
        };

        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            publisherModels: [
                { name: 'publishers/google/models/text-embedding-005' },
                { name: 'publishers/google/models/gemini-2.5-pro' },
            ],
        }));

        const models = await mod.listModels({
            source: 'vertexai',
            request: makeRequest({ vertexai_auth_mode: 'full', vertexai_region: 'us-central1' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google/models');
        expect(calls[0].options.headers.Authorization).toBe('Bearer full-token');
        expect(models).toEqual([{ id: 'text-embedding-005' }]);
    });

    test('base_url with Express key targets normalized origin and sends x-goog-api-key', async () => {
        writeSecret(SECRET_KEYS.VERTEXAI, 'vx-express-key');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            publisherModels: [{ name: 'publishers/google/models/text-embedding-005' }],
        }));

        const models = await mod.listModels({
            source: 'vertexai',
            request: makeRequest({ vertexai_auth_mode: 'express', vertexai_region: 'us-central1', base_url: 'https://gw.local/v1/' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://gw.local/v1beta1/publishers/google/models');
        expect(calls[0].options.headers['x-goog-api-key']).toBe('vx-express-key');
        expect(calls[0].options.headers.Authorization).toBeUndefined();
        expect(models).toEqual([{ id: 'text-embedding-005' }]);
    });

    test('base_url keyless omits auth headers and key query parameter', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            publisherModels: [{ name: 'publishers/google/models/text-embedding-005' }],
        }));

        const models = await mod.listModels({
            source: 'vertexai',
            request: makeRequest({ vertexai_auth_mode: 'express', vertexai_region: 'us-central1', base_url: 'https://gw.local/v1/' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://gw.local/v1beta1/publishers/google/models');
        expect(calls[0].options.headers['x-goog-api-key']).toBeUndefined();
        expect(calls[0].options.headers.Authorization).toBeUndefined();
        expect(models).toEqual([{ id: 'text-embedding-005' }]);
    });

    test('reverse_proxy preserves path prefix and sends Authorization Bearer proxy_password', async () => {
        writeSecret(SECRET_KEYS.VERTEXAI, 'vx-express-key');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            publisherModels: [{ name: 'publishers/google/models/text-embedding-005' }],
        }));

        const models = await mod.listModels({
            source: 'vertexai',
            request: makeRequest({ vertexai_auth_mode: 'express', vertexai_region: 'us-central1', reverse_proxy: 'https://gw.local/legacy/v1', proxy_password: 'vp' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('https://gw.local/legacy/v1/v1beta1/publishers/google/models');
        expect(calls[0].options.headers.Authorization).toBe('Bearer vp');
        expect(calls[0].options.headers['x-goog-api-key']).toBeUndefined();
        expect(models).toEqual([{ id: 'text-embedding-005' }]);
    });

    test.each(['not-a-url', 'ftp://gw.local/v1'])('rejects invalid base_url (%s) with ProbeError 400 invalid_url', async (baseUrl) => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ publisherModels: [] }));

        await expect(mod.listModels({
            source: 'vertexai',
            request: makeRequest({ vertexai_auth_mode: 'express', vertexai_region: 'us-central1', base_url: baseUrl }),
            fetchImpl,
        })).rejects.toMatchObject({ status: 400, code: 'invalid_url' });

        expect(calls).toHaveLength(0);
    });
});

describe('listModels — Ollama', () => {
    test('reads /api/tags from the configured server', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({
            models: [{ name: 'mxbai-embed-large:latest' }, { name: 'nomic-embed-text:latest' }],
        }));

        const models = await mod.listModels({
            source: 'ollama',
            request: makeRequest({ apiUrl: 'http://localhost:11434' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('http://localhost:11434/api/tags');
        expect(models).toEqual([
            { id: 'mxbai-embed-large:latest' },
            { id: 'nomic-embed-text:latest' },
        ]);
    });
});

describe('listModels — OpenAI-compatible local servers', () => {
    test('vLLM trims a trailing /v1 before appending /v1/models', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [{ id: 'BAAI/bge-m3' }] }));

        const models = await mod.listModels({
            source: 'vllm',
            request: makeRequest({ apiUrl: 'http://localhost:8000/v1' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('http://localhost:8000/v1/models');
        expect(models).toEqual([{ id: 'BAAI/bge-m3' }]);
    });

    test('llama.cpp reads /v1/models', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [{ id: 'embedding-model.gguf' }] }));

        const models = await mod.listModels({
            source: 'llamacpp',
            request: makeRequest({ apiUrl: 'http://localhost:8080' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('http://localhost:8080/v1/models');
        expect(models).toEqual([{ id: 'embedding-model.gguf' }]);
    });

    test('strict_secret_id: true omits active saved vLLM / LlamaCpp Authorization headers', async () => {
        writeSecret(SECRET_KEYS.VLLM, 'sk-active-vllm');
        writeSecret(SECRET_KEYS.LLAMACPP, 'sk-active-llamacpp');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [{ id: 'bge-m3' }] }));

        await mod.listModels({
            source: 'vllm',
            request: makeRequest({ apiUrl: 'http://127.0.0.1:8000', strict_secret_id: true }),
            fetchImpl,
        });
        await mod.listModels({
            source: 'llamacpp',
            request: makeRequest({ apiUrl: 'http://127.0.0.1:8080', strict_secret_id: true }),
            fetchImpl,
        });

        expect(calls).toHaveLength(2);
        expect(calls[0].options.headers.Authorization).toBeUndefined();
        expect(calls[1].options.headers.Authorization).toBeUndefined();
    });
});

describe('listModels — custom rerank', () => {
    test('derives /models from a /rerank URL', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ data: [{ id: 'BAAI/bge-reranker-v2-m3' }] }));

        const models = await mod.listModels({
            source: 'custom',
            mode: 'rerank',
            request: makeRequest({ reverse_proxy: 'http://localhost:8000/v1/rerank', proxy_password: 'key-1' }),
            fetchImpl,
        });

        expect(calls[0].url).toBe('http://localhost:8000/v1/models');
        expect(calls[0].options.headers.Authorization).toBe('Bearer key-1');
        expect(models).toEqual([{ id: 'BAAI/bge-reranker-v2-m3' }]);
    });
});

describe('listModels — unsupported sources', () => {
    test('throws for local sources without a catalog', async () => {
        await expect(mod.listModels({
            source: 'transformers',
            request: makeRequest({}),
            fetchImpl: async () => jsonResponse({}),
        })).rejects.toThrow('Model list is not available for source "transformers".');
    });
});

describe('listModels — error handling', () => {
    test('surfaces the upstream status and body', async () => {
        const { fetchImpl } = makeFetch(() => ({
            ok: false,
            status: 401,
            statusText: 'Unauthorized',
            text: async () => 'invalid api key',
            json: async () => ({}),
        }));

        await expect(mod.listModels({
            source: 'openai',
            request: makeRequest({}),
            fetchImpl,
        })).rejects.toThrow('Model list request failed (401 Unauthorized): invalid api key');
    });

    test.each([
        { source: 'palm', reverse_proxy: 'not-a-url', draft_probe: false },
        { source: 'palm', reverse_proxy: 'ftp://127.0.0.1/gw/v1', draft_probe: false },
        { source: 'palm', reverse_proxy: 'not-a-url', draft_probe: true },
        { source: 'vertexai', reverse_proxy: 'not-a-url', draft_probe: false },
        { source: 'vertexai', reverse_proxy: 'ftp://127.0.0.1/legacy/v1', draft_probe: false },
        { source: 'vertexai', reverse_proxy: 'not-a-url', draft_probe: true },
    ])('$source rejects invalid reverse_proxy ($reverse_proxy, draft_probe=$draft_probe) with 400 invalid_url', async ({ source, reverse_proxy, draft_probe }) => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({}));

        await expect(mod.listModels({
            source,
            request: makeRequest({ reverse_proxy, ...(draft_probe ? { draft_probe: true } : {}) }),
            fetchImpl,
        })).rejects.toMatchObject({ status: 400, code: 'invalid_url' });
        expect(calls).toHaveLength(0);
    });

    test('encodes palm API key in non-draft models URL query string', async () => {
        writeSecret(SECRET_KEYS.MAKERSUITE, 'palm+key&a=b#frag');
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({ models: [] }));
        await mod.listModels({
            source: 'palm',
            request: makeRequest({}),
            fetchImpl,
        });
        expect(calls[0].url).toContain('?key=palm%2Bkey%26a%3Db%23frag');
    });
});
