// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { StringDecoder } from 'node:string_decoder';
import {
    appendDeliveryEvent,
} from '../ws-delivery/task-store.js';
import {
    applyInspectionPlainTextResult,
    completeInspection,
    completeInspectionFromStream,
    failInspectionParseError,
    findEntry,
    updateInspectionPlainTextState,
} from '../request-inspector.js';
import {
    ProtocolParseError,
    WIRE_PROTOCOLS,
    buildCompatChatCompletionPayload,
    createSseFramer,
    parseProtocolResponse,
    resolveWireProtocol,
} from '../../public/scripts/lib/protocol-parser/index.js';
import { normalizeStreamingToolReplyConfig } from '../../public/scripts/lib/streaming-tool-reply.js';
import { redactText } from '../util/redact.js';
import {
    applyPlainTextResultToResponseParts,
    buildClientPlainTextMeta,
    evaluatePlainTextToolCallTurn,
    preparePlainTextToolRequest,
    runPlainTextFormatCorrectionRetries,
} from './plain-text-tool-calling.js';
import {
    createTextStreamState,
    feedTextStreamChunk,
    finalizeTextStream,
    releaseTextStreamBuffers,
} from './text-stream-parser.js';
import {
    attachChatPersistence,
    captureChatBodyAnchor,
    clearPersistedTaskLiveMask,
    completePersistedTask,
    syncPersistedTaskPreview,
} from './chat-persistence.js';
import { dispatchLog as console } from './logging.js';

function normalizeTextHeadEvent(event, { allowJsonFallback, isStream }) {
    if (event?.kind !== 'head') {
        return event;
    }
    const status = Number(event.data?.status ?? 200);
    if (status < 200 || status >= 300) {
        return event;
    }
    const headers = { ...(event.data?.headers || {}) };
    const currentContentType = String(headers['content-type'] || '').toLowerCase();
    if (isStream) {
        const allowJsonFallbackHeader = allowJsonFallback && currentContentType.includes('application/json');
        if (!currentContentType.includes('text/event-stream') && !allowJsonFallbackHeader) {
            headers['content-type'] = 'text/event-stream; charset=utf-8';
        }
    } else if (!currentContentType.includes('application/json')) {
        headers['content-type'] = 'application/json; charset=utf-8';
    }
    return {
        ...event,
        data: {
            ...(event.data || {}),
            status,
            headers,
        },
    };
}

/**
 * Create an explicit Layer 2 text dispatch pipeline for the 4 text generation
 * endpoints (`chat-completions`, `text-completions`, `kobold`, `novelai`).
 * Image endpoints omit `pipeline` entirely and execute solely on Layer 1.
 *
 * @param {object} [options]
 * @param {string} [options.endpoint='']
 * @param {boolean} [options.enableCompatRewrite=false]
 * @param {boolean} [options.enablePlainTextTools=false]
 * @param {((messages: any[]) => any[]) | null} [options.postProcessMessages=null]
 */
export function createTextDispatchPipeline({
    endpoint = '',
    enableCompatRewrite = false,
    enablePlainTextTools = false,
    postProcessMessages = null,
} = {}) {
    return {
        async prepareRequest(request, { session = null } = {}) {
            const rawIncomingBody = request.body && typeof request.body === 'object' ? request.body : {};
            const streamingToolReply = normalizeStreamingToolReplyConfig(rawIncomingBody.luker_streaming_tool_reply);
            if (Object.hasOwn(rawIncomingBody, 'luker_streaming_tool_reply')) {
                const sanitizedBody = { ...rawIncomingBody };
                delete sanitizedBody.luker_streaming_tool_reply;
                request.body = sanitizedBody;
            }

            const plainTextSession = enablePlainTextTools
                ? preparePlainTextToolRequest(request.body || {})
                : { active: false, dispatchBody: request.body || {}, config: null, baseMessages: null, createDetector: null };

            request.body = plainTextSession.dispatchBody;
            if (typeof postProcessMessages === 'function' && Array.isArray(request.body?.messages)) {
                request.body.messages = postProcessMessages(request.body.messages);
            }
            if (plainTextSession.active) {
                request.__lukerPlainTextMeta = {
                    enabled: true,
                    mode: plainTextSession.config.mode,
                    triggerSignal: plainTextSession.config.triggerSignal,
                    tools: plainTextSession.config.tools,
                    toolChoice: plainTextSession.config.toolChoice,
                    attempt: 1,
                    maxAttempts: plainTextSession.config.retry.maxAttempts,
                    retryOf: null,
                    originalError: '',
                };
            }

            const rawPersistTarget = request.body?.luker_generation?.persist_target || null;
            const persistTarget = !session && rawPersistTarget && typeof rawPersistTarget === 'object'
                ? rawPersistTarget
                : null;
            const bodyAnchor = persistTarget
                ? await captureChatBodyAnchor({ request, persistTarget })
                : null;

            return {
                prepState: { plainTextSession, streamingToolReply, bodyAnchor },
                streamingToolReply,
            };
        },

        onTaskCreated({ request, task, session, prepState }) {
            const rawPersistTarget = request.body?.luker_generation?.persist_target || null;
            const persistTarget = !session && rawPersistTarget && typeof rawPersistTarget === 'object'
                ? rawPersistTarget
                : null;
            const hasPersistence = Boolean(persistTarget && attachChatPersistence(task, {
                request,
                persistTarget,
                bodyAnchor: prepState?.bodyAnchor ?? null,
            }));

            const initialIsStream = Boolean(request.body?.stream || request.body?.streaming);
            const apiSource = String(request.body?.chat_completion_source || request.body?.api_type || request.body?.api || '');
            const parserState = createTextStreamState({
                api: apiSource,
                isStream: initialIsStream,
                streamingToolReply: prepState?.streamingToolReply || null,
            });
            const wantsNativeWire = String(request.headers?.['x-luker-wire'] || '').trim().toLowerCase() === 'native';
            const declaredProtocol = enableCompatRewrite
                ? resolveWireProtocol(request.body?.chat_completion_source)
                : null;
            const plainTextSession = prepState?.plainTextSession || { active: false };

            const runState = {
                endpoint,
                task,
                request,
                hasPersistence,
                streamingToolReply: prepState?.streamingToolReply || null,
                plainTextSession,
                parserState,
                isStream: initialIsStream,
                upstreamHeadStatus: 200,
                inspectionEvents: [],
                inspectionDecoder: new StringDecoder('utf8'),
                inspectionDecoderFlushed: false,
                sseFramer: createSseFramer(),
                wantsNativeWire,
                declaredProtocol,
                bufferedNonStreamChunks: [],
                bufferedNonStreamFlushed: false,
                initialPlainTextMetaEmitted: false,
                plainTextStreamDetector: plainTextSession.active ? plainTextSession.createDetector() : null,
                lastDetectedTextLen: 0,
                plainTextMaskActive: false,
                plainTextVisibleText: '',
                livePlainTextParsingNotified: false,
            };
            return runState;
        },

        onStreamMode(runState, isStream) {
            runState.isStream = Boolean(isStream);
            runState.parserState.isStream = runState.isStream;
            if (runState.isStream && runState.bufferedNonStreamChunks.length > 0) {
                flushBufferedNonStreamChunks(runState, null);
            }
        },

        onEmitEvent(runState, rawEvent) {
            const event = normalizeTextHeadEvent(rawEvent, {
                allowJsonFallback: enableCompatRewrite,
                isStream: runState.isStream,
            });

            let extraEvents = null;
            if (event?.kind === 'head') {
                runState.upstreamHeadStatus = Number(event.data?.status ?? 200);
                const headContentType = String(event.data?.headers?.['content-type'] || '').toLowerCase();
                if (enableCompatRewrite
                    && runState.isStream
                    && runState.upstreamHeadStatus >= 200
                    && runState.upstreamHeadStatus < 300
                    && headContentType.includes('application/json')) {
                    runState.isStream = false;
                    runState.parserState.isStream = false;
                }
                if (runState.plainTextSession.active
                    && !runState.initialPlainTextMetaEmitted
                    && runState.upstreamHeadStatus >= 200
                    && runState.upstreamHeadStatus < 300) {
                    runState.initialPlainTextMetaEmitted = true;
                    extraEvents = [{
                        kind: 'meta',
                        data: {
                            generation_id: runState.task.id,
                            plain_text_function_call: {
                                enabled: true,
                                mode: runState.plainTextSession.config.mode,
                                status: 'pending',
                                triggerSignal: runState.plainTextSession.config.triggerSignal,
                                attempt: 1,
                                maxAttempts: runState.plainTextSession.config.retry.maxAttempts,
                            },
                        },
                    }];
                }
                return { event, suppressAppend: false, extraEvents };
            }

            const suppressAppend = event?.kind === 'chunk'
                && !runState.bufferedNonStreamFlushed
                && shouldBufferNonStreamCompat(runState)
                && runState.upstreamHeadStatus >= 200
                && runState.upstreamHeadStatus < 300;
            if (suppressAppend) {
                runState.bufferedNonStreamChunks.push(event);
            }

            return { event, suppressAppend, extraEvents };
        },

        onAfterEmitEvent(runState, event) {
            if (event?.kind !== 'chunk') {
                return;
            }
            const bytes = event.data;
            feedTextStreamChunk(runState.parserState, bytes);

            if (runState.plainTextStreamDetector
                && runState.isStream
                && typeof runState.parserState.text === 'string'
                && runState.parserState.text.length > runState.lastDetectedTextLen) {
                const textDelta = runState.parserState.text.slice(runState.lastDetectedTextLen);
                runState.lastDetectedTextLen = runState.parserState.text.length;
                const processed = runState.plainTextStreamDetector.processTextDelta(textDelta);
                if (processed.displayDelta) {
                    runState.plainTextVisibleText += processed.displayDelta;
                }
                if (processed.detected) {
                    runState.plainTextMaskActive = true;
                    if (runState.streamingToolReply) {
                        runState.parserState.toolCallPreview = runState.plainTextStreamDetector.getToolCallPreview(
                            runState.streamingToolReply.name,
                            runState.streamingToolReply.argument,
                        ) || '';
                    }
                    if (!runState.livePlainTextParsingNotified) {
                        runState.livePlainTextParsingNotified = true;
                        updateInspectionPlainTextState(runState.request, {
                            status: 'parsing',
                            triggerSignal: runState.plainTextSession.config.triggerSignal,
                        });
                    }
                }
            }

            if (runState.hasPersistence) {
                syncPersistedTaskPreview(runState.task, {
                    text: runState.parserState.text,
                    toolCallPreview: runState.parserState.toolCallPreview,
                    hasCompletedToolCalls: Boolean(runState.parserState.parsedTurn?.toolCalls?.length),
                    plainTextMaskActive: runState.plainTextMaskActive,
                    plainTextVisibleText: runState.plainTextVisibleText,
                });
            }

            let text = '';
            if (bytes && typeof bytes === 'string') {
                text = bytes;
            } else if (bytes && (bytes instanceof Uint8Array || Buffer.isBuffer(bytes))) {
                const buf = Buffer.isBuffer(bytes)
                    ? bytes
                    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                text = runState.inspectionDecoder.write(buf);
            }
            if (text) {
                if (runState.isStream) {
                    flushSseFrames(runState, text);
                } else {
                    runState.inspectionEvents.push(text);
                }
            }
        },

        onStreamEnd(runState) {
            if (runState.isStream) {
                flushSseTailBuffer(runState);
            } else {
                flushInspectionDecoder(runState, false);
            }
            finalizeTextStream(runState.parserState);
            if (runState.plainTextStreamDetector && runState.isStream) {
                if (typeof runState.parserState.text === 'string'
                    && runState.parserState.text.length > runState.lastDetectedTextLen) {
                    const textDelta = runState.parserState.text.slice(runState.lastDetectedTextLen);
                    runState.lastDetectedTextLen = runState.parserState.text.length;
                    const processed = runState.plainTextStreamDetector.processTextDelta(textDelta);
                    if (processed.displayDelta) {
                        runState.plainTextVisibleText += processed.displayDelta;
                    }
                    if (processed.detected) {
                        runState.plainTextMaskActive = true;
                    }
                }
                const tail = runState.plainTextStreamDetector.finalize();
                if (tail.displayDelta) {
                    runState.plainTextVisibleText += tail.displayDelta;
                }
                if (tail.detected) {
                    runState.plainTextMaskActive = true;
                }
                if (runState.hasPersistence) {
                    syncPersistedTaskPreview(runState.task, {
                        text: runState.parserState.text,
                        toolCallPreview: runState.parserState.toolCallPreview,
                        hasCompletedToolCalls: Boolean(runState.parserState.parsedTurn?.toolCalls?.length),
                        plainTextMaskActive: runState.plainTextMaskActive,
                        plainTextVisibleText: runState.plainTextVisibleText,
                    });
                }
            }
        },

        onEmitError(runState) {
            flushBufferedNonStreamChunks(runState, null);
            releaseTextStreamBuffers(runState.parserState, { preserveParsedTurn: false });
        },

        onDispatchError(runState, { request, error, isAbort }) {
            flushBufferedNonStreamChunks(runState, null);
            if (runState.plainTextSession.active) {
                try {
                    updateInspectionPlainTextState(request, {
                        status: isAbort ? 'aborted' : 'network_error',
                        failureReason: isAbort ? 'aborted' : 'network',
                        error: redactText(error?.message || String(error || '')),
                    });
                } catch (updateErr) {
                    console.error('[TextPipeline] Failed to update plain-text inspection state:', updateErr);
                }
            }
            releaseTextStreamBuffers(runState.parserState, { preserveParsedTurn: false });
        },

        onSuperseded(runState, { request }) {
            if (runState.plainTextSession.active) {
                try {
                    updateInspectionPlainTextState(request, {
                        status: 'aborted',
                        failureReason: 'aborted',
                        error: 'Superseded by retry',
                    });
                } catch (updateErr) {
                    console.error('[TextPipeline] Failed to update plain-text inspection state:', updateErr);
                }
            }
            releaseTextStreamBuffers(runState.parserState, { preserveParsedTurn: false });
        },

        async finalizeSuccess(runState, {
            request,
            task,
            ctx,
            select,
            abortController,
            upstreamHeadStatus,
            isSuccessStatus,
            isAborted,
            isSuperseded,
        }) {
            const { parserState } = runState;

            // Finalize chat Request Inspector entry BEFORE plain-text evaluation
            // and BEFORE emitting `meta` + `end` so inspection state is race-free
            // the moment the client observes stream completion.
            try {
                const entry = findEntry(request);
                if (entry && entry.type === 'chat' && entry.status === 'running') {
                    if (isAborted) {
                        ctx.inspection.abort();
                    } else if (!isSuccessStatus) {
                        ctx.inspection.fail(new Error(`Upstream returned HTTP ${upstreamHeadStatus}`), upstreamHeadStatus);
                    } else if (runState.isStream) {
                        flushSseTailBuffer(runState);
                        const invalidSse = runState.sseFramer.getInvalidDiagnostic?.();
                        const protocol = resolveWireProtocol(entry.source);
                        if (protocol && runState.inspectionEvents.length === 0 && invalidSse) {
                            const parseErr = new ProtocolParseError({
                                protocol,
                                stage: 'sse',
                                location: 'stream',
                                message: 'Expected text/event-stream SSE frames, received non-SSE response body.',
                                rawDiagnostic: invalidSse,
                            });
                            failInspectionParseError(request, parseErr, {
                                kind: 'streaming',
                                protocol,
                                rawBody: invalidSse,
                            }, 200);
                        } else {
                            completeInspectionFromStream(request, runState.inspectionEvents, parserState.text || '');
                        }
                    } else {
                        const rawBody = runState.inspectionEvents.join('');
                        try {
                            const payload = JSON.parse(rawBody);
                            completeInspection(request, payload, payload);
                        } catch (parseCause) {
                            const protocol = resolveWireProtocol(entry.source) || entry.source || 'unknown';
                            const parseErr = new ProtocolParseError({
                                protocol,
                                stage: 'json',
                                location: 'body',
                                message: `Malformed non-streaming JSON response: ${parseCause.message}`,
                                cause: parseCause,
                                rawDiagnostic: rawBody,
                            });
                            failInspectionParseError(request, parseErr, {
                                kind: 'non-streaming',
                                protocol,
                                rawBody,
                            }, 200);
                        }
                    }
                }
            } catch (err) {
                console.error('[TextPipeline] Failed to finalize request inspection:', err);
            }

            // Validate non-streaming chat protocol responses even when Request
            // Inspector is disabled (transient sessions) or when the body is empty.
            let parsedRawNonStreamPayload = null;
            if (isSuccessStatus && !isAborted && !runState.isStream && !parserState.parseError && (!parserState.parsedTurn || parserState.streamMode !== 'json')) {
                const protocol = resolveWireProtocol(request.body?.chat_completion_source);
                if (protocol) {
                    const rawBody = runState.inspectionEvents.join('');
                    try {
                        parsedRawNonStreamPayload = JSON.parse(rawBody);
                        const turn = parseProtocolResponse(protocol, parsedRawNonStreamPayload);
                        parserState.parsedTurn = turn;
                        parserState.parsedRawNonStreamPayload = parsedRawNonStreamPayload;
                        if (typeof turn.text === 'string') {
                            parserState.text = turn.text;
                        }
                        parserState.streamMode = 'json';
                    } catch (parseCause) {
                        const parseErr = parseCause instanceof ProtocolParseError
                            ? parseCause
                            : new ProtocolParseError({
                                protocol,
                                stage: 'json',
                                location: 'body',
                                message: `Malformed non-streaming JSON response: ${parseCause?.message || parseCause}`,
                                cause: parseCause,
                                rawDiagnostic: rawBody,
                            });
                        parserState.parsedTurn = null;
                        parserState.text = '';
                        parserState.parseError = parseErr.toDiagnostic();
                    }
                }
            }

            // Flush buffered non-streaming chunks for non-OAI protocols: emit a
            // compat superset on valid parsed turns, or verbatim upstream bytes
            // on errors, aborts, or `x-luker-wire: native`.
            if (runState.bufferedNonStreamChunks.length > 0) {
                if (isSuccessStatus && !isAborted && !parserState.parseError && parserState.parsedTurn) {
                    const rawPayload = parsedRawNonStreamPayload ?? parserState.parsedRawNonStreamPayload ?? null;
                    if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
                        const compatBody = buildCompatChatCompletionPayload(parserState.parsedTurn, rawPayload);
                        flushBufferedNonStreamChunks(runState, new TextEncoder().encode(JSON.stringify(compatBody)));
                    } else {
                        const protocol = resolveWireProtocol(request.body?.chat_completion_source) || 'unknown';
                        const parseErr = new ProtocolParseError({
                            protocol,
                            stage: 'json',
                            location: 'body',
                            message: 'Parsed non-streaming payload is missing its raw JSON object for compat framing',
                            rawDiagnostic: runState.inspectionEvents.join(''),
                        });
                        console.error('[TextPipeline] Missing raw non-stream payload for compat framing:', parseErr.message);
                        parserState.parsedTurn = null;
                        parserState.text = '';
                        parserState.parseError = parseErr.toDiagnostic();
                        flushBufferedNonStreamChunks(runState, null);
                    }
                } else {
                    flushBufferedNonStreamChunks(runState, null);
                }
            }

            // Plain-text function-calling evaluation & configured format-correction retries.
            let clientPlainTextMeta = null;
            if (runState.plainTextSession.active && isSuccessStatus) {
                const entry1 = findEntry(request);
                const hasProtocolFailure = Boolean(parserState.parseError || entry1?.parseError || entry1?.status === 'error');
                if (isAborted) {
                    updateInspectionPlainTextState(request, {
                        status: 'aborted',
                        failureReason: 'aborted',
                        error: 'Aborted',
                    });
                    clientPlainTextMeta = buildClientPlainTextMeta({
                        status: 'aborted',
                        displayText: '',
                        calls: [],
                        toolCalls: [],
                        error: 'Aborted',
                        failureReason: 'aborted',
                    }, {
                        mode: runState.plainTextSession.config.mode,
                        triggerSignal: runState.plainTextSession.config.triggerSignal,
                        attempt: 1,
                        maxAttempts: runState.plainTextSession.config.retry.maxAttempts,
                        inspectorEntryId: entry1?.id || null,
                    });
                } else if (!hasProtocolFailure) {
                    const initialTurn = parserState.parsedTurn || {
                        text: parserState.text || entry1?.responseText || '',
                        parts: Array.isArray(entry1?.responseParts) ? entry1.responseParts : [],
                    };

                    const attempt1Result = evaluatePlainTextToolCallTurn(initialTurn, runState.plainTextSession.config);
                    const attempt1Parts = applyPlainTextResultToResponseParts(
                        Array.isArray(initialTurn.parts) && initialTurn.parts.length > 0 ? initialTurn.parts : entry1?.responseParts,
                        attempt1Result,
                        {
                            triggerSignal: runState.plainTextSession.config.triggerSignal,
                            attempt: 1,
                            maxAttempts: runState.plainTextSession.config.retry.maxAttempts,
                            retryOf: null,
                            originalError: '',
                        },
                    );
                    applyInspectionPlainTextResult(request, {
                        turn: initialTurn,
                        ptResult: attempt1Result,
                        config: runState.plainTextSession.config,
                        responseParts: attempt1Parts,
                        attempt: 1,
                        maxAttempts: runState.plainTextSession.config.retry.maxAttempts,
                        retryOf: null,
                        originalError: '',
                    });

                    let finalTurn = initialTurn;
                    let finalResult = attempt1Result;
                    let finalAttempt = 1;
                    let finalRetryOf = null;
                    let finalOriginalError = '';
                    let finalEntryId = entry1?.id || null;

                    if (attempt1Result.status === 'parse_failed'
                        && runState.plainTextSession.config.retry.enabled
                        && runState.plainTextSession.config.retry.maxAttempts > 1) {
                        const retryOutcome = await runPlainTextFormatCorrectionRetries({
                            originalRequest: request,
                            cleanDispatchBody: runState.plainTextSession.dispatchBody,
                            baseMessages: runState.plainTextSession.baseMessages,
                            postProcessMessages,
                            select,
                            abortController,
                            initialEntryId: entry1?.id || null,
                            initialTurn,
                            initialPtResult: attempt1Result,
                            config: runState.plainTextSession.config,
                        });
                        finalTurn = retryOutcome.turn;
                        finalResult = retryOutcome.ptResult;
                        finalAttempt = retryOutcome.attempt;
                        finalRetryOf = retryOutcome.retryOf;
                        finalOriginalError = retryOutcome.originalError;
                        finalEntryId = retryOutcome.inspectorEntryId || finalEntryId;
                    }
                    if (isSuperseded()) {
                        releaseTextStreamBuffers(parserState, { preserveParsedTurn: false });
                        return null;
                    }

                    runState.plainTextMaskActive = false;
                    runState.plainTextVisibleText = '';
                    parserState.toolCallPreview = '';
                    if (finalResult.status === 'parsed') {
                        parserState.text = finalResult.displayText;
                        const baseTurn = finalAttempt > 1 ? finalTurn : (parserState.parsedTurn || finalTurn);
                        if (baseTurn) {
                            const sanitizedTurn = { ...baseTurn, text: finalResult.displayText };
                            delete sanitizedTurn.nativeContentBlocks;
                            delete sanitizedTurn.nativeParts;
                            delete sanitizedTurn.responsesOutputItems;
                            parserState.parsedTurn = sanitizedTurn;
                        }
                    } else if (finalResult.status === 'none' && finalAttempt > 1) {
                        parserState.text = finalResult.displayText ?? '';
                        if (finalTurn) {
                            parserState.parsedTurn = finalTurn;
                        }
                    } else if (finalResult.status === 'parse_failed' || finalResult.status === 'network_error' || finalResult.status === 'aborted') {
                        parserState.text = '';
                        parserState.parsedTurn = null;
                    }

                    clientPlainTextMeta = buildClientPlainTextMeta(finalResult, {
                        mode: runState.plainTextSession.config.mode,
                        triggerSignal: runState.plainTextSession.config.triggerSignal,
                        attempt: finalAttempt,
                        maxAttempts: runState.plainTextSession.config.retry.maxAttempts,
                        retryOf: finalRetryOf,
                        originalError: finalOriginalError,
                        inspectorEntryId: finalEntryId,
                        replacedTurn: finalAttempt > 1 && (finalResult.status === 'parsed' || finalResult.status === 'none') ? finalTurn : null,
                    });
                }
            }

            const protocolParseError = parserState.parseError || findEntry(request)?.parseError || null;
            const plainTextFailed = clientPlainTextMeta && (
                clientPlainTextMeta.status === 'parse_failed'
                || clientPlainTextMeta.status === 'network_error'
                || clientPlainTextMeta.status === 'aborted'
            );
            let failedReason = null;
            if (protocolParseError) {
                failedReason = protocolParseError.message || 'Upstream protocol parse error';
            } else if (plainTextFailed) {
                failedReason = clientPlainTextMeta.error || 'Plain-text function call parsing failed.';
            }

            const extraMeta = clientPlainTextMeta ? { plain_text_function_call: clientPlainTextMeta } : null;
            const canPersist = runState.hasPersistence && !failedReason && isSuccessStatus && !isAborted;

            const finalText = parserState.text || '';
            const finalParsedTurn = canPersist ? parserState.parsedTurn : null;
            const finalToolCallPreview = parserState.toolCallPreview || '';
            const finalHasCompletedToolCalls = Boolean(parserState.parsedTurn?.toolCalls?.length);
            releaseTextStreamBuffers(parserState, { preserveParsedTurn: false });

            if (!canPersist && runState.hasPersistence) {
                clearPersistedTaskLiveMask(task, { clearText: Boolean(failedReason) });
            }

            return {
                failedReason,
                extraMeta,
                completeTask: canPersist
                    ? () => completePersistedTask(task, {
                        text: finalText,
                        parsedTurn: finalParsedTurn,
                        modelName: request.body?.model || '',
                        toolCallPreview: finalToolCallPreview,
                        hasCompletedToolCalls: finalHasCompletedToolCalls,
                    })
                    : null,
            };
        },
    };
}

function shouldBufferNonStreamCompat(runState) {
    return !runState.isStream
        && !runState.wantsNativeWire
        && runState.declaredProtocol !== null
        && runState.declaredProtocol !== WIRE_PROTOCOLS.OPENAI_CHAT;
}

function flushBufferedNonStreamChunks(runState, replacementBytes) {
    if (runState.bufferedNonStreamFlushed) return;
    runState.bufferedNonStreamFlushed = true;
    if (replacementBytes !== null) {
        runState.bufferedNonStreamChunks.length = 0;
        appendDeliveryEvent(runState.task, { kind: 'chunk', data: replacementBytes });
        return;
    }
    for (const chunkEvent of runState.bufferedNonStreamChunks) {
        appendDeliveryEvent(runState.task, chunkEvent);
    }
    runState.bufferedNonStreamChunks.length = 0;
}

function flushSseFrames(runState, chunkText) {
    const frames = runState.sseFramer.push(chunkText);
    for (const frame of frames) {
        runState.inspectionEvents.push({ event: frame.event, data: frame.data });
    }
}

function flushInspectionDecoder(runState, isStream) {
    if (runState.inspectionDecoderFlushed) return;
    runState.inspectionDecoderFlushed = true;
    const tail = runState.inspectionDecoder.end();
    if (!tail) return;
    if (isStream) {
        flushSseFrames(runState, tail);
    } else {
        runState.inspectionEvents.push(tail);
    }
}

function flushSseTailBuffer(runState) {
    flushInspectionDecoder(runState, true);
    const tailFrames = runState.sseFramer.flush();
    for (const frame of tailFrames) {
        runState.inspectionEvents.push({ event: frame.event, data: frame.data });
    }
}
