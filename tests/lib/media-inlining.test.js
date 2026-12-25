import { describe, test, expect } from '@jest/globals';
import {
    BUILT_IN_EXTRACTABLE_DOCUMENT_MIMES,
    DOCUMENT_EXTENSION_TO_MIME,
    SERVER_DOCUMENT_EXTENSIONS,
    encodeRelativeMediaUrl,
    hasBuiltInDocumentExtractor,
    isAudioInliningAllowed,
    isBinaryDocumentAttachment,
    isFileInliningAllowed,
    isImageInliningAllowed,
    isVideoInliningAllowed,
    resolveAttachmentDocument,
    resolveAttachmentMedia,
    resolvePersistedDocumentMime,
} from '../../public/scripts/lib/media-inlining.js';
import { chat_completion_sources } from '../../public/scripts/lib/openai-streaming-reply.js';

function makeSettings(overrides = {}) {
    return {
        media_inlining: true,
        chat_completion_source: chat_completion_sources.OPENAI,
        ...overrides,
    };
}

describe('isImageInliningAllowed', () => {
    test('returns false when mainApi is not openai or media_inlining is disabled', () => {
        expect(isImageInliningAllowed({
            mainApi: 'textgenerationwebui',
            settings: makeSettings({ chat_completion_source: chat_completion_sources.CUSTOM }),
        })).toBe(false);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.CUSTOM,
                media_inlining: false,
            }),
        })).toBe(false);
    });

    test('allows every image-capable chat completion source regardless of model id or endpoint', () => {
        const supportedSources = Object.values(chat_completion_sources)
            .filter(source => source !== chat_completion_sources.AI21);

        for (const source of supportedSources) {
            expect(isImageInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({
                    chat_completion_source: source,
                    openai_model: 'unknown-custom-model',
                    google_model: 'pg-unlisted-model-xhigh',
                    openrouter_model: 'vendor/unknown-model',
                }),
            })).toBe(true);
        }
    });

    test('rejects sources whose API protocol does not support image attachments', () => {
        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ chat_completion_source: chat_completion_sources.AI21 }),
        })).toBe(false);

        expect(isImageInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ chat_completion_source: 'unknown_source' }),
        })).toBe(false);
    });
});

describe('isVideoInliningAllowed and isAudioInliningAllowed', () => {
    test('allows video and audio inlining for all Gemini and openai-chat sources when enabled', () => {
        const unsupportedSources = new Set([
            chat_completion_sources.CLAUDE,
            chat_completion_sources.COHERE,
            chat_completion_sources.OPENAI_RESPONSES,
        ]);

        for (const source of Object.values(chat_completion_sources)) {
            const expected = !unsupportedSources.has(source);
            expect(isVideoInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({ chat_completion_source: source }),
            })).toBe(expected);
            expect(isAudioInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({ chat_completion_source: source }),
            })).toBe(expected);
        }

        expect(isVideoInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.MAKERSUITE,
                media_inlining: false,
            }),
        })).toBe(false);

        expect(isAudioInliningAllowed({
            mainApi: 'textgenerationwebui',
            settings: makeSettings({ chat_completion_source: chat_completion_sources.OPENAI }),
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

        const audioMimeAliases = [
            ['audio/x-aac', 'aac'],
            ['audio/aacp', 'aac'],
            ['audio/vnd.wave', 'wav'],
            ['audio/x-pn-wav', 'wav'],
            ['audio/x-mpeg', 'mp3'],
            ['audio/x-mp3', 'mp3'],
            ['audio/mpeg3', 'mp3'],
            ['audio/x-mpeg-3', 'mp3'],
        ];
        for (const [mime, expectedExtension] of audioMimeAliases) {
            expect(resolveAttachmentMedia({ name: 'clip', type: mime })).toEqual({
                mediaType: 'audio',
                extension: expectedExtension,
                needsImageConversion: false,
            });
        }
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

describe('isFileInliningAllowed', () => {
    test('returns false when mainApi is not openai or media_inlining is disabled', () => {
        expect(isFileInliningAllowed({
            mainApi: 'textgenerationwebui',
            settings: makeSettings({ chat_completion_source: chat_completion_sources.OPENAI }),
        })).toBe(false);

        expect(isFileInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({
                chat_completion_source: chat_completion_sources.CLAUDE,
                media_inlining: false,
            }),
        })).toBe(false);

        expect(isFileInliningAllowed({
            mainApi: 'openai',
            settings: null,
        })).toBe(false);
    });

    test('allows all multimodal openai-chat, openai-responses, claude, and gemini sources regardless of model id', () => {
        const unsupportedSources = new Set([
            chat_completion_sources.COHERE,
            chat_completion_sources.AI21,
        ]);

        for (const source of Object.values(chat_completion_sources)) {
            const expected = !unsupportedSources.has(source);
            expect(isFileInliningAllowed({
                mainApi: 'openai',
                settings: makeSettings({
                    chat_completion_source: source,
                    openai_model: 'unknown-custom-model',
                    claude_model: 'claude-unlisted-model',
                    google_model: 'gemini-unlisted-model',
                }),
            })).toBe(expected);
        }
    });

    test('rejects unknown or empty chat completion sources', () => {
        expect(isFileInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ chat_completion_source: 'unknown_source' }),
        })).toBe(false);

        expect(isFileInliningAllowed({
            mainApi: 'openai',
            settings: makeSettings({ chat_completion_source: '' }),
        })).toBe(false);
    });
});

describe('resolveAttachmentDocument', () => {
    test('exports frozen whitelist constants covering all supported document formats', () => {
        expect(Object.isFrozen(SERVER_DOCUMENT_EXTENSIONS)).toBe(true);
        expect(Object.isFrozen(DOCUMENT_EXTENSION_TO_MIME)).toBe(true);
        expect(SERVER_DOCUMENT_EXTENSIONS).toEqual([
            'pdf',
            'pptx',
            'ppt',
            'docx',
            'doc',
            'xlsx',
            'xls',
            'odt',
            'odp',
            'ods',
            'rtf',
            'epub',
        ]);
        for (const ext of SERVER_DOCUMENT_EXTENSIONS) {
            expect(typeof DOCUMENT_EXTENSION_TO_MIME[ext]).toBe('string');
            expect(DOCUMENT_EXTENSION_TO_MIME[ext].length).toBeGreaterThan(0);
        }
    });

    test('classifies documents by exact canonical MIME type including extensionless names', () => {
        for (const [ext, mimeType] of Object.entries(DOCUMENT_EXTENSION_TO_MIME)) {
            expect(resolveAttachmentDocument({ name: `sample.${ext}`, type: mimeType })).toEqual({
                isDocument: true,
                mimeType,
                extension: ext,
            });
            expect(resolveAttachmentDocument({ name: 'untitled', type: mimeType })).toEqual({
                isDocument: true,
                mimeType,
                extension: ext,
            });
        }
    });

    test('normalizes common MIME aliases and charset parameters', () => {
        expect(resolveAttachmentDocument({ name: 'notes.rtf', type: 'text/rtf; charset=utf-8' })).toEqual({
            isDocument: true,
            mimeType: 'application/rtf',
            extension: 'rtf',
        });
        expect(resolveAttachmentDocument({ name: 'deck.ppt', type: 'application/mspowerpoint' })).toEqual({
            isDocument: true,
            mimeType: 'application/vnd.ms-powerpoint',
            extension: 'ppt',
        });
    });

    test('infers document MIME and extension when browser MIME is empty or application/octet-stream', () => {
        for (const [ext, mimeType] of Object.entries(DOCUMENT_EXTENSION_TO_MIME)) {
            expect(resolveAttachmentDocument({ name: `deck.${ext.toUpperCase()}`, type: '' })).toEqual({
                isDocument: true,
                mimeType,
                extension: ext,
            });
            expect(resolveAttachmentDocument({ name: `report.${ext}`, type: 'application/octet-stream' })).toEqual({
                isDocument: true,
                mimeType,
                extension: ext,
            });
        }
    });

    test('rejects plain text, images, archives, and unknown binaries', () => {
        expect(resolveAttachmentDocument({ name: 'notes.txt', type: 'text/plain' })).toEqual({
            isDocument: false,
            mimeType: 'text/plain',
            extension: 'txt',
        });
        expect(resolveAttachmentDocument({ name: 'archive.zip', type: 'application/zip' })).toEqual({
            isDocument: false,
            mimeType: 'application/zip',
            extension: 'zip',
        });
        expect(resolveAttachmentDocument({ name: 'archive.zip', type: '' })).toEqual({
            isDocument: false,
            mimeType: '',
            extension: 'zip',
        });
        expect(resolveAttachmentDocument({ name: 'photo.png', type: 'image/png' })).toEqual({
            isDocument: false,
            mimeType: 'image/png',
            extension: 'png',
        });
        expect(resolveAttachmentDocument({ name: 'macro.docm', type: 'application/octet-stream' })).toEqual({
            isDocument: false,
            mimeType: 'application/octet-stream',
            extension: 'docm',
        });
    });
});

describe('isBinaryDocumentAttachment', () => {
    test('returns true for explicit binary: true entries', () => {
        expect(isBinaryDocumentAttachment({
            url: '/user/files/123_abc.pdf',
            name: 'manual.pdf',
            mimeType: 'application/pdf',
            binary: true,
        })).toBe(true);
    });

    test('returns false for legacy pre-converted .txt entries even when original name ends in .pdf', () => {
        expect(isBinaryDocumentAttachment({
            url: '/user/files/123_abc.txt',
            name: 'manual.pdf',
        })).toBe(false);
        expect(isBinaryDocumentAttachment({
            url: '/user/files/123_abc.txt',
            name: 'notes.txt',
            binary: false,
        })).toBe(false);
    });

    test('returns true when persisted URL or mimeType indicates a whitelisted binary document', () => {
        expect(isBinaryDocumentAttachment({
            url: '/user/files/123_abc.pptx',
            name: 'slides.pptx',
        })).toBe(true);
        expect(isBinaryDocumentAttachment({
            url: '/user/files/123_abc.pdf?v=1',
            name: 'manual.pdf',
        })).toBe(true);
        expect(isBinaryDocumentAttachment({
            url: '/user/files/123_abc',
            name: 'book.epub',
            mimeType: 'application/epub+zip',
        })).toBe(true);
    });

    test('handles null and empty metadata safely', () => {
        expect(isBinaryDocumentAttachment(null)).toBe(false);
        expect(isBinaryDocumentAttachment(undefined)).toBe(false);
        expect(isBinaryDocumentAttachment({})).toBe(false);
    });
});

describe('resolvePersistedDocumentMime', () => {
    test('restores canonical MIME from recorded mimeType, URL extension, or original filename', () => {
        expect(resolvePersistedDocumentMime({
            url: '/user/files/1_a.pptx',
            name: 'deck.pptx',
            mimeType: 'application/octet-stream',
        }, 'application/octet-stream')).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');

        expect(resolvePersistedDocumentMime({
            url: '/user/files/1_a',
            name: 'notes.docx',
        }, '')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');

        expect(resolvePersistedDocumentMime({
            url: '/user/files/1_a.pdf?v=2',
            name: 'manual.pdf',
            mimeType: 'application/pdf',
        }, 'application/octet-stream')).toBe('application/pdf');
    });
});

describe('hasBuiltInDocumentExtractor', () => {
    test('returns true only for persisted binary PDF and EPUB attachments', () => {
        expect(Object.isFrozen(BUILT_IN_EXTRACTABLE_DOCUMENT_MIMES)).toBe(true);
        expect(hasBuiltInDocumentExtractor({
            url: '/user/files/1_a.pdf',
            name: 'manual.pdf',
            mimeType: 'application/pdf',
            binary: true,
        })).toBe(true);
        expect(hasBuiltInDocumentExtractor({
            url: '/user/files/1_a.epub',
            name: 'book.epub',
            mimeType: 'application/epub+zip',
            binary: true,
        })).toBe(true);
        expect(hasBuiltInDocumentExtractor({
            url: '/user/files/1_a.pptx',
            name: 'slides.pptx',
            mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            binary: true,
        })).toBe(false);
        expect(hasBuiltInDocumentExtractor({
            url: '/user/files/1_a.txt',
            name: 'legacy.pdf',
        })).toBe(false);
    });
});
