import { describe, test, expect } from '@jest/globals';
import {
    encodeRelativeMediaUrl,
    isAudioInliningAllowed,
    isImageInliningAllowed,
    isVideoInliningAllowed,
    resolveAttachmentMedia,
} from '../../public/scripts/lib/media-inlining.js';
import { chat_completion_sources } from '../../public/scripts/lib/openai-streaming-reply.js';

function makeSettings(overrides = {}) {
    return {
        media_inlining: true,
        chat_completion_source: chat_completion_sources.OPENAI,
        openai_model: 'gpt-4o',
        azure_openai_model: 'gpt-4o',
        claude_model: 'claude-sonnet-4-6',
        google_model: 'gemini-4-pro',
        vertexai_model: 'gemini-4-pro',
        openrouter_model: 'OR_WEBSITE',
        mistralai_model: 'mistral-medium-latest',
        cohere_model: 'command-a-vision-07-2025',
        xai_model: 'grok-4',
        aimlapi_model: 'gpt-4o',
        chutes_model: 'Qwen/Qwen3-VL-32B-Instruct',
        electronhub_model: 'gemini-4-pro',
        pollinations_model: 'openai',
        moonshot_model: 'kimi-k2.5',
        nanogpt_model: 'gemini-4-pro',
        zai_model: 'glm-4.6v',
        siliconflow_model: 'Qwen/Qwen3-VL-32B-Instruct',
        deepseek_model: 'deepseek-v4-flash',
        workers_ai_model: '@cf/meta/llama-3.2-11b-vision-instruct',
        fireworks_model: 'accounts/fireworks/models/kimi-k2p5',
        groq_model: 'meta-llama/llama-4-scout-17b-16e-instruct',
        perplexity_model: 'sonar-pro',
        ai21_model: 'jamba-large',
        base_url: '',
        reverse_proxy: '',
        ...overrides,
    };
}

describe('isImageInliningAllowed', () => {
    test('returns false when mainApi is not openai or media_inlining is disabled', () => {
        expect(isImageInliningAllowed({
            mainApi: 'textgenerationwebui',
            settings: makeSettings({ chat_completion_source: chat_completion_sources.CUSTOM }),
            modelList: [],
        })).toBe(false);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.CUSTOM,
                media_inlining: false,
            }),
            modelList: [],
        })).toBe(false);
    });

    test('always allows custom, openai_responses, and cometapi sources', () => {
        for (const source of [
            chat_completion_sources.CUSTOM,
            chat_completion_sources.OPENAI_RESPONSES,
            chat_completion_sources.COMETAPI,
        ]) {
            expect(isImageInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({ chat_completion_source: source }),
                modelList: [],
            })).toBe(true);
        }
    });

    test('handles openai source case-insensitively and excludes known text-only models when direct', () => {
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ openai_model: 'Gemini-4-Pro' }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ openai_model: 'GPT-4O-2024-11-20' }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ openai_model: 'gpt-6-preview' }),
            modelList: [],
        })).toBe(true);

        for (const textOnlyModel of ['gpt-3.5-turbo', 'o1-mini', 'o3-mini', 'gpt-4-turbo-preview', 'gpt-4-0613']) {
            expect(isImageInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({ openai_model: textOnlyModel }),
                modelList: [],
            })).toBe(false);
        }
    });

    test('allows custom proxy aliases when base_url or reverse_proxy is configured on proxy-capable sources', () => {
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENAI,
                openai_model: '[relay]my-custom-vision-model',
                base_url: 'https://proxy.example.com/v1',
            }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.DEEPSEEK,
                deepseek_model: 'custom-gemini-4-alias',
                reverse_proxy: 'https://proxy.example.com/v1',
            }),
            modelList: [],
        })).toBe(true);

        // Even behind a proxy, explicitly known text-only legacy models stay blocked
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENAI,
                openai_model: 'gpt-3.5-turbo',
                base_url: 'https://proxy.example.com/v1',
            }),
            modelList: [],
        })).toBe(false);
    });

    test('supports claude modern families including mythos and proxy-style numbering', () => {
        for (const model of ['claude-mythos-5', 'Claude-Opus-4-6', 'claude-4.5-sonnet', 'claude-sonnet-5']) {
            expect(isImageInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({
                    chat_completion_source: chat_completion_sources.CLAUDE,
                    claude_model: model,
                }),
                modelList: [],
            })).toBe(true);
        }

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.CLAUDE,
                claude_model: 'claude-2.1',
            }),
            modelList: [],
        })).toBe(false);
    });

    test('supports google makersuite and vertexai models including gemma-3n and gemini-1.5 while blocking gemma-3-1b', () => {
        for (const model of ['Gemini-4-Argon', 'gemma-3n-e4b-it', 'gemini-1.5-pro', 'gemini-flash-latest']) {
            expect(isImageInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({
                    chat_completion_source: chat_completion_sources.MAKERSUITE,
                    google_model: model,
                }),
                modelList: [],
            })).toBe(true);
        }

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.VERTEXAI,
                vertexai_model: 'gemma-3-1b-it',
            }),
            modelList: [],
        })).toBe(false);
    });

    test('respects explicit provider metadata on openrouter and allows custom, OR_WEBSITE, or unloaded list', () => {
        const modelList = [
            { id: 'google/gemini-4-pro', architecture: { input_modalities: ['text', 'image', 'video', 'audio'] } },
            { id: 'deepseek/deepseek-chat', architecture: { input_modalities: ['text'] } },
            { id: 'custom/my-gemini-4', name: 'custom/my-gemini-4', isCustom: true },
        ];

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'google/gemini-4-pro',
            }),
            modelList,
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'deepseek/deepseek-chat',
            }),
            modelList,
        })).toBe(false);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'OR_WEBSITE',
            }),
            modelList,
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'custom/my-gemini-4',
            }),
            modelList,
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'google/gemini-4-pro',
            }),
            modelList: [],
        })).toBe(true);
    });

    test('handles moonshot, mistralai, fireworks, and other metadata sources with and without metadata', () => {
        // Explicit metadata says false -> blocked
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.MOONSHOT,
                moonshot_model: 'moonshot-v1-8k',
            }),
            modelList: [{ id: 'moonshot-v1-8k', supports_image_in: false }],
        })).toBe(false);

        // Missing model_list falls back to vision pattern for moonshot/mistralai
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.MOONSHOT,
                moonshot_model: 'kimi-k2.5',
            }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.MISTRALAI,
                mistralai_model: 'pixtral-large-latest',
            }),
            modelList: [],
        })).toBe(true);

        // Fireworks custom model without supports_image_input metadata is allowed
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.FIREWORKS,
                fireworks_model: 'accounts/custom/models/my-vl',
            }),
            modelList: [{ id: 'accounts/custom/models/my-vl', isCustom: true }],
        })).toBe(true);

        // Fireworks explicit false blocks
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.FIREWORKS,
                fireworks_model: 'accounts/fireworks/models/text-only',
            }),
            modelList: [{ id: 'accounts/fireworks/models/text-only', supports_image_input: false }],
        })).toBe(false);
    });

    test('supports groq, perplexity, zai, and siliconflow vision models and rejects ai21', () => {
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.GROQ,
                groq_model: 'meta-llama/llama-4-scout-17b-16e-instruct',
            }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.GROQ,
                groq_model: 'llama-3.1-8b-instant',
            }),
            modelList: [],
        })).toBe(false);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.PERPLEXITY,
                perplexity_model: 'sonar-pro',
            }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.PERPLEXITY,
                perplexity_model: 'r1-1776',
            }),
            modelList: [],
        })).toBe(false);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.ZAI,
                zai_model: 'GLM-4V-Plus',
            }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.SILICONFLOW,
                siliconflow_model: 'Qwen/Qwen2.5-VL-72B-Instruct',
            }),
            modelList: [],
        })).toBe(true);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.AI21,
                ai21_model: 'jamba-large',
            }),
            modelList: [],
        })).toBe(false);
    });

    test('supports minimax vision-capable models and blocks text-only M2-her', () => {
        for (const model of ['MiniMax-M2.7', 'MiniMax-M2.5', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-VL-01']) {
            expect(isImageInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({
                    chat_completion_source: chat_completion_sources.MINIMAX,
                    minimax_model: model,
                }),
                modelList: [],
            })).toBe(true);
        }

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.MINIMAX,
                minimax_model: 'M2-her',
            }),
            modelList: [],
        })).toBe(false);
    });
});

describe('isVideoInliningAllowed and isAudioInliningAllowed', () => {
    test('matches video and audio models case-insensitively and allows custom source', () => {
        expect(isVideoInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.MAKERSUITE,
                google_model: 'Gemini-4-Pro',
            }),
            modelList: [],
        })).toBe(true);

        expect(isVideoInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.CUSTOM,
            }),
            modelList: [],
        })).toBe(true);

        expect(isAudioInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENAI,
                openai_model: 'Gemini-4-Flash',
            }),
            modelList: [],
        })).toBe(true);
    });

    test('falls back to model-name pattern on openrouter when metadata is absent', () => {
        expect(isVideoInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'google/gemini-4-pro',
            }),
            modelList: [],
        })).toBe(true);

        expect(isVideoInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'openai/gpt-4o',
            }),
            modelList: [],
        })).toBe(false);

        expect(isAudioInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'google/gemini-4-pro',
            }),
            modelList: [],
        })).toBe(true);

        // Explicit metadata false still wins
        expect(isAudioInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.OPENROUTER,
                openrouter_model: 'google/gemini-4-pro',
            }),
            modelList: [{ id: 'google/gemini-4-pro', architecture: { input_modalities: ['text', 'image'] } }],
        })).toBe(false);
    });
});

describe('encodeRelativeMediaUrl', () => {
    test('encodes hash, percent, spaces, and CJK segments in relative media paths', () => {
        expect(encodeRelativeMediaUrl('/user/images/角色#1/100%测试 图.png')).toBe(
            '/user/images/%E8%A7%92%E8%89%B2%231/100%25%E6%B5%8B%E8%AF%95%20%E5%9B%BE.png',
        );
        expect(encodeRelativeMediaUrl('user/images/a#b/c%20d.png')).toBe(
            'user/images/a%23b/c%2520d.png',
        );
    });

    test('preserves data, blob, http, https, and protocol-relative URLs untouched', () => {
        const urls = [
            'data:image/png;base64,iVBORw0KGgo=#frag',
            'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
            'https://example.com/path/img.png?w=100#top',
            'http://localhost:8000/user/images/test.png',
            '//cdn.example.com/a/b.png',
        ];
        for (const url of urls) {
            expect(encodeRelativeMediaUrl(url)).toBe(url);
        }
    });

    test('handles empty or non-string values cleanly', () => {
        expect(encodeRelativeMediaUrl('')).toBe('');
        expect(encodeRelativeMediaUrl(null)).toBe('');
        expect(encodeRelativeMediaUrl(undefined)).toBe('');
    });
});

describe('resolveAttachmentMedia', () => {
    test('classifies standard image, video, and audio files', () => {
        expect(resolveAttachmentMedia({ name: 'photo.png', type: 'image/png' })).toEqual({
            mediaType: 'image',
            extension: 'png',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'clip.mp4', type: 'video/mp4' })).toEqual({
            mediaType: 'video',
            extension: 'mp4',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'voice.mp3', type: 'audio/mpeg' })).toEqual({
            mediaType: 'audio',
            extension: 'mp3',
            needsImageConversion: false,
        });
    });

    test('infers media type from filename extension when MIME is empty or application/octet-stream', () => {
        expect(resolveAttachmentMedia({ name: 'screenshot.JPG', type: '' })).toEqual({
            mediaType: 'image',
            extension: 'jpg',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'shot.webp', type: 'application/octet-stream' })).toEqual({
            mediaType: 'image',
            extension: 'webp',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'movie.webm', type: '' })).toEqual({
            mediaType: 'video',
            extension: 'webm',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'track.wav', type: 'application/octet-stream' })).toEqual({
            mediaType: 'audio',
            extension: 'wav',
            needsImageConversion: false,
        });
    });

    test('infers upload extension from MIME when filename has no extension', () => {
        expect(resolveAttachmentMedia({ name: 'image', type: 'image/png' })).toEqual({
            mediaType: 'image',
            extension: 'png',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'clipboard', type: 'image/jpeg' })).toEqual({
            mediaType: 'image',
            extension: 'jpg',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'recording', type: 'audio/mpeg' })).toEqual({
            mediaType: 'audio',
            extension: 'mp3',
            needsImageConversion: false,
        });
    });

    test('marks unsupported server image formats for PNG conversion', () => {
        expect(resolveAttachmentMedia({ name: 'modern.avif', type: 'image/avif' })).toEqual({
            mediaType: 'image',
            extension: 'png',
            needsImageConversion: true,
        });
        expect(resolveAttachmentMedia({ name: 'scan.tiff', type: '' })).toEqual({
            mediaType: 'image',
            extension: 'png',
            needsImageConversion: true,
        });
    });

    test('returns null mediaType for plain text and document attachments', () => {
        expect(resolveAttachmentMedia({ name: 'notes.txt', type: 'text/plain' })).toEqual({
            mediaType: null,
            extension: 'txt',
            needsImageConversion: false,
        });
        expect(resolveAttachmentMedia({ name: 'manual.pdf', type: 'application/pdf' })).toEqual({
            mediaType: null,
            extension: 'pdf',
            needsImageConversion: false,
        });
    });
});
