// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { StringDecoder } from 'node:string_decoder';
import { dispatchLog as console } from './logging.js';
import {
    ProtocolParseError,
    createProtocolStreamParser,
    createSseFramer,
    isParsedTurnEmpty,
    parseProtocolResponse,
    resolveWireProtocol,
} from '../../public/scripts/lib/protocol-parser/index.js';
import { normalizeStreamingToolReplyConfig } from '../../public/scripts/lib/streaming-tool-reply.js';

function extractLegacyTextGenFinalPayload(payload) {
    if (!payload) return '';
    if (typeof payload === 'string') return payload;
    if (typeof payload !== 'object') return '';
    if (typeof payload.results?.[0]?.text === 'string') return payload.results[0].text;
    if (typeof payload.choices?.[0]?.text === 'string') return payload.choices[0].text;
    if (typeof payload.response === 'string') return payload.response;
    if (typeof payload.token === 'string') return payload.token;
    if (typeof payload.content === 'string') return payload.content;
    if (typeof payload.text === 'string') return payload.text;
    if (typeof payload.output === 'string') return payload.output;
    return '';
}

function feedLegacySseFrames(state, frames) {
    for (const frame of frames) {
        const raw = typeof frame?.data === 'string' ? frame.data.trim() : '';
        if (!raw || raw === '[DONE]') continue;
        try {
            const parsed = JSON.parse(raw);
            const extracted = extractLegacyTextGenFinalPayload(parsed);
            if (extracted) {
                state.text += extracted;
            }
        } catch {
            // Non-JSON SSE event payloads are ignored for legacy text extraction.
        }
    }
}

function applyParsedTurn(state, turn) {
    if (!state || !turn) return;
    state.parsedTurn = turn;
    if (typeof turn.text === 'string') {
        state.text = turn.text;
    }
}

function isSseFramedText(text) {
    const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const trimmed = normalized.trimStart();
    if (!trimmed) return false;
    return /^(?:data:|event:|id:|retry:|:)/.test(trimmed);
}

function updateToolCallPreview(state) {
    if (!state || !state.streamingToolReply || !state._protocolParser) {
        return;
    }
    state.toolCallPreview = state._protocolParser.getToolCallPreview?.(
        state.streamingToolReply.name,
        state.streamingToolReply.argument,
    ) || '';
}

function feedProtocolFrame(state, protocol, rawData, eventName = '') {
    if (!rawData || state.parseError) return;
    if (!state._protocolParser) {
        state._protocolParser = createProtocolStreamParser(protocol);
    }
    try {
        const delta = state._protocolParser.feedFrame(rawData, eventName);
        if (delta.textDelta) {
            state.text = String(state.text || '') + delta.textDelta;
        }
        updateToolCallPreview(state);
    } catch (err) {
        if (err instanceof ProtocolParseError) {
            state.parseError = err.toDiagnostic();
            if (err.stage === 'provider_error') {
                applyParsedTurn(state, state._protocolParser.getSnapshot());
            }
        } else {
            console.error('[TextStreamParser] Unexpected error while parsing stream frame:', err);
            state.parseError = new ProtocolParseError({
                protocol,
                stage: 'unexpected',
                location: 'stream',
                message: `Unexpected error while parsing stream frame: ${err?.message || err}`,
                cause: err,
            }).toDiagnostic();
        }
    }
}

export function createTextStreamState({ api = '', isStream = null, streamingToolReply = null } = {}) {
    return {
        api: String(api || ''),
        isStream: isStream == null ? null : Boolean(isStream),
        streamingToolReply: normalizeStreamingToolReplyConfig(streamingToolReply),
        text: '',
        parsedTurn: null,
        parseError: null,
        toolCallPreview: '',
        streamMode: null,
        sseBuffer: '',
        parsedRawNonStreamPayload: null,
        _protocolParser: null,
        _sseFramer: null,
        _utf8Decoder: null,
    };
}

export function getTextStreamDisplayText(state, { plainTextMaskActive = false, plainTextVisibleText = '' } = {}) {
    if (!state || typeof state !== 'object') {
        return '';
    }
    if (plainTextMaskActive) {
        const visible = String(plainTextVisibleText || '');
        if (visible.trim().length > 0) {
            return visible;
        }
        return typeof state.toolCallPreview === 'string' ? state.toolCallPreview : '';
    }
    const committed = String(state.text || '');
    if (committed.trim().length > 0) {
        return committed;
    }
    const hasCompletedToolCalls = Array.isArray(state.parsedTurn?.toolCalls) && state.parsedTurn.toolCalls.length > 0;
    if (!hasCompletedToolCalls && typeof state.toolCallPreview === 'string' && state.toolCallPreview.length > 0) {
        return state.toolCallPreview;
    }
    return committed;
}

export function releaseTextStreamBuffers(state, { preserveParsedTurn = false } = {}) {
    if (!state || typeof state !== 'object') {
        return;
    }
    state.sseBuffer = '';
    state.parsedRawNonStreamPayload = null;
    if (!preserveParsedTurn) {
        state.parsedTurn = null;
    }
    state._protocolParser = null;
    state._sseFramer = null;
    state._utf8Decoder = null;
}

/**
 * Feed raw upstream bytes or text into a protocol stream/JSON parser state so
 * `state.text`, `state.parsedTurn`, `state.toolCallPreview`, and
 * `state.parseError` remain synchronized across streamed and non-streamed text
 * backends.
 *
 * @param {object} state
 * @param {Uint8Array | Buffer | string} chunkBytes
 */
export function feedTextStreamChunk(state, chunkBytes) {
    if (!state || chunkBytes == null) return;

    let text;
    if (typeof chunkBytes === 'string') {
        text = chunkBytes;
    } else if (chunkBytes instanceof Uint8Array || Buffer.isBuffer(chunkBytes)) {
        if (!state._utf8Decoder) {
            state._utf8Decoder = new StringDecoder('utf8');
        }
        const buf = Buffer.isBuffer(chunkBytes)
            ? chunkBytes
            : Buffer.from(chunkBytes.buffer, chunkBytes.byteOffset, chunkBytes.byteLength);
        text = state._utf8Decoder.write(buf);
    } else {
        return;
    }
    if (!text) return;

    const protocol = resolveWireProtocol(state.api);
    if (!protocol) {
        if (state.streamMode == null) {
            const probe = String(state.sseBuffer || '') + text;
            if (state.isStream === true || (state.isStream !== false && isSseFramedText(probe))) {
                state.streamMode = 'sse';
                state._sseFramer = createSseFramer();
                const combined = String(state.sseBuffer || '') + text;
                state.sseBuffer = '';
                feedLegacySseFrames(state, state._sseFramer.push(combined));
                return;
            }
        }
        if (state.streamMode === 'sse') {
            feedLegacySseFrames(state, state._sseFramer.push(text));
            return;
        }
        state.sseBuffer = String(state.sseBuffer || '') + text;
        const trimmed = state.sseBuffer.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                const extracted = extractLegacyTextGenFinalPayload(parsed);
                if (extracted) {
                    state.text += extracted;
                }
                state.sseBuffer = '';
            } catch {
                // Incomplete JSON chunk — keep buffering until complete.
            }
        }
        return;
    }

    if (state.streamMode == null) {
        const probe = String(state.sseBuffer || '') + text;
        if (state.isStream === true || (state.isStream !== false && isSseFramedText(probe))) {
            state.streamMode = 'sse';
            state._sseFramer = createSseFramer();
            const combined = String(state.sseBuffer || '') + text;
            state.sseBuffer = '';
            const frames = state._sseFramer.push(combined);
            for (const frame of frames) {
                feedProtocolFrame(state, protocol, frame.data, frame.event);
            }
            return;
        }
        state.sseBuffer = String(state.sseBuffer || '') + text;
        const trimmed = state.sseBuffer.trim();
        if (trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                const turn = parseProtocolResponse(protocol, parsed);
                applyParsedTurn(state, turn);
                state.parsedRawNonStreamPayload = parsed;
                state.sseBuffer = '';
                state.streamMode = 'json';
            } catch (err) {
                if (err instanceof ProtocolParseError) {
                    state.parseError = err.toDiagnostic();
                    state.sseBuffer = '';
                } else if (!(err instanceof SyntaxError)) {
                    console.error('[TextStreamParser] Unexpected error while parsing non-stream response:', err);
                    state.parseError = new ProtocolParseError({
                        protocol,
                        stage: 'unexpected',
                        location: 'body',
                        message: `Unexpected error while parsing response: ${err?.message || err}`,
                        cause: err,
                    }).toDiagnostic();
                    state.sseBuffer = '';
                }
                // SyntaxError from partial JSON chunk keeps buffering.
            }
        }
        return;
    }

    if (state.streamMode === 'sse') {
        const frames = state._sseFramer.push(text);
        for (const frame of frames) {
            feedProtocolFrame(state, protocol, frame.data, frame.event);
        }
        return;
    }

    state.sseBuffer = String(state.sseBuffer || '') + text;
    const trimmed = state.sseBuffer.trim();
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            const turn = parseProtocolResponse(protocol, parsed);
            applyParsedTurn(state, turn);
            state.parsedRawNonStreamPayload = parsed;
            state.sseBuffer = '';
        } catch (err) {
            if (err instanceof ProtocolParseError) {
                state.parseError = err.toDiagnostic();
                state.sseBuffer = '';
            } else if (!(err instanceof SyntaxError)) {
                console.error('[TextStreamParser] Unexpected error while parsing buffered response:', err);
                state.parseError = new ProtocolParseError({
                    protocol,
                    stage: 'unexpected',
                    location: 'body',
                    message: `Unexpected error while parsing response: ${err?.message || err}`,
                    cause: err,
                }).toDiagnostic();
                state.sseBuffer = '';
            }
        }
    }
}

/**
 * Flush any buffered UTF-8 tail bytes, SSE tail frames, or remaining non-stream
 * JSON body and finalize the protocol stream parser when the upstream ends.
 *
 * @param {object} state
 */
export function finalizeTextStream(state) {
    if (!state) return;
    if (state._utf8Decoder) {
        const tailText = state._utf8Decoder.end();
        state._utf8Decoder = null;
        if (tailText) {
            feedTextStreamChunk(state, tailText);
        }
    }
    const protocol = resolveWireProtocol(state.api);
    if (!protocol) {
        if (state._sseFramer) {
            feedLegacySseFrames(state, state._sseFramer.flush());
        }
        return;
    }

    if (state._sseFramer) {
        const tailFrames = state._sseFramer.flush();
        for (const frame of tailFrames) {
            feedProtocolFrame(state, protocol, frame.data, frame.event);
        }
        const invalidDiagnostic = state._sseFramer.getInvalidDiagnostic?.();
        if (!state._protocolParser && !state.parseError && invalidDiagnostic) {
            state.parseError = new ProtocolParseError({
                protocol,
                stage: 'sse',
                location: 'stream',
                message: 'Expected text/event-stream SSE frames, received non-SSE response body.',
                rawDiagnostic: invalidDiagnostic,
            }).toDiagnostic();
        }
    }
    if (state._protocolParser && !state.parseError) {
        try {
            const turn = state._protocolParser.finish();
            applyParsedTurn(state, turn);
            updateToolCallPreview(state);
        } catch (err) {
            if (err instanceof ProtocolParseError) {
                if (err.stage === 'eof') {
                    const partial = state._protocolParser.getSnapshot();
                    updateToolCallPreview(state);
                    if (!isParsedTurnEmpty(partial) || Boolean(state.text)) {
                        console.warn('[TextStreamParser] Stream closed without terminal marker; preserving received content:', err.message);
                        applyParsedTurn(state, partial);
                    } else {
                        state.parseError = err.toDiagnostic();
                    }
                } else {
                    state.parseError = err.toDiagnostic();
                }
            } else {
                console.error('[TextStreamParser] Unexpected error while finalizing stream parser:', err);
                state.parseError = new ProtocolParseError({
                    protocol,
                    stage: 'unexpected',
                    location: 'eof',
                    message: `Unexpected error while finalizing stream parser: ${err?.message || err}`,
                    cause: err,
                }).toDiagnostic();
            }
        }
    }
    if (!state._sseFramer && !state.parseError && !state.parsedTurn) {
        const remaining = String(state.sseBuffer || '').trim();
        if (remaining) {
            state.sseBuffer = '';
            try {
                const parsed = JSON.parse(remaining);
                const turn = parseProtocolResponse(protocol, parsed);
                applyParsedTurn(state, turn);
                state.parsedRawNonStreamPayload = parsed;
                state.streamMode = 'json';
            } catch (err) {
                if (err instanceof ProtocolParseError) {
                    state.parseError = err.toDiagnostic();
                } else {
                    state.parseError = new ProtocolParseError({
                        protocol,
                        stage: 'json',
                        location: 'body',
                        message: `Malformed non-streaming JSON response: ${err?.message || err}`,
                        cause: err,
                        rawDiagnostic: remaining,
                    }).toDiagnostic();
                }
            }
        }
    }
}
