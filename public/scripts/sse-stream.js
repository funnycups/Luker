import { power_user } from './power-user.js';
import { delay } from './utils.js';
import EventSourceStream from './lib/event-source-stream.js';

// Symbol for not primary swipe error
const NOT_PRIMARY = Symbol('not_primary_swipe');

/**
 * Gets a delay based on the character.
 * @param {string} s The character.
 * @returns {number} The delay in milliseconds.
 */
function getDelay(s) {
    if (!s) {
        return 0;
    }

    const speedFactor = Math.max(100 - power_user.smooth_streaming_speed, 1);
    const defaultDelayMs = speedFactor * 0.4;
    const punctuationDelayMs = defaultDelayMs * 25;

    if ([',', '\n'].includes(s)) {
        return punctuationDelayMs / 2;
    }

    if (['.', '!', '?'].includes(s)) {
        return punctuationDelayMs;
    }

    return defaultDelayMs;
}

const CHOICE_ONE_SHOT_KEYS = [
    'finish_reason',
    'native_finish_reason',
    'stop_reason',
    'stop_sequence',
    'stop_details',
    'logprobs',
];

const DELTA_OR_MESSAGE_ONE_SHOT_KEYS = [
    'finish_reason',
    'native_finish_reason',
    'tool_calls',
    'function_call',
    'reasoning_details',
    'reasoning_blocks',
    'images',
    'audio',
    'refusal',
    'citations',
    'signature',
];

function stripChoiceOneShotMetadata(choiceClone, containerKey) {
    for (const key of CHOICE_ONE_SHOT_KEYS) {
        delete choiceClone[key];
    }
    const container = containerKey ? choiceClone[containerKey] : null;
    if (container && typeof container === 'object') {
        for (const key of DELTA_OR_MESSAGE_ONE_SHOT_KEYS) {
            delete container[key];
        }
    }
}

/**
 * Parses the stream data and returns the parsed data and the chunk to be sent.
 * @param {object} json The JSON data.
 * @returns {AsyncGenerator<{data: object, chunk: string, reasoning?: boolean, passthrough?: boolean}>} The parsed data and the chunk to be sent.
 */
async function* parseStreamData(json) {
    if (typeof json.type === 'string' && json.type.startsWith('response.')) {
        // OpenAI Responses API
        if (json.type === 'response.output_text.delta' && typeof json.delta === 'string') {
            const chars = Array.from(json.delta);
            if (chars.length === 0) {
                yield { data: json, chunk: '', passthrough: true };
                return;
            }
            for (let i = 0; i < chars.length; i++) {
                const isLast = i === chars.length - 1;
                const frameData = { ...json, delta: chars[i] };
                if (!isLast) {
                    delete frameData.logprobs;
                }
                yield { data: frameData, chunk: chars[i] };
            }
            return;
        }
        if ((json.type === 'response.reasoning_text.delta' || json.type === 'response.reasoning_summary_text.delta')
            && typeof json.delta === 'string') {
            const chars = Array.from(json.delta);
            if (chars.length === 0) {
                yield { data: json, chunk: '', passthrough: true };
                return;
            }
            for (const ch of chars) {
                yield { data: { ...json, delta: ch }, chunk: ch, reasoning: true };
            }
            return;
        }
        yield { data: json, chunk: '', passthrough: true };
        return;
    } else if (json.delta && typeof json.delta === 'object' && json.delta.message && typeof json.delta.message === 'object' && json.type === 'content-delta') {
        // Cohere
        const content = json.delta.message.content;
        if (content && typeof content === 'object') {
            if (typeof content.text === 'string' && content.text.length > 0) {
                for (const str of content.text) {
                    yield {
                        data: {
                            ...json,
                            delta: {
                                ...json.delta,
                                message: {
                                    ...json.delta.message,
                                    content: { ...content, text: str },
                                },
                            },
                        },
                        chunk: str,
                    };
                }
                return;
            }
            if (typeof content.thinking === 'string' && content.thinking.length > 0) {
                for (const str of content.thinking) {
                    yield {
                        data: {
                            ...json,
                            delta: {
                                ...json.delta,
                                message: {
                                    ...json.delta.message,
                                    content: { ...content, thinking: str },
                                },
                            },
                        },
                        chunk: str,
                        reasoning: true,
                    };
                }
                return;
            }
        }
        yield { data: json, chunk: '', passthrough: true };
        return;
    } else if (json.delta && typeof json.delta === 'object' && typeof json.delta.text === 'string') {
        // Claude
        if (json.delta.text.length > 0) {
            for (const str of json.delta.text) {
                yield {
                    data: { ...json, delta: { ...json.delta, text: str } },
                    chunk: str,
                };
            }
        } else {
            yield { data: json, chunk: '', passthrough: true };
        }
        return;
    } else if (json.delta && typeof json.delta === 'object' && typeof json.delta.thinking === 'string') {
        // Claude (reasoning content)
        if (json.delta.thinking.length > 0) {
            for (const str of json.delta.thinking) {
                yield {
                    data: { ...json, delta: { ...json.delta, thinking: str } },
                    chunk: str,
                    reasoning: true,
                };
            }
        } else {
            yield { data: json, chunk: '', passthrough: true };
        }
        return;
    } else if (Array.isArray(json.candidates)) {
        // Google VertexAI / AI Studio
        if (json.candidates.length !== 1 || json.candidates[0]?.index > 0) {
            yield { data: json, chunk: '', passthrough: true };
            return;
        }
        const candidate = json.candidates[0];
        const parts = candidate?.content?.parts;
        if (!candidate || typeof candidate !== 'object' || !Array.isArray(parts) || parts.length === 0) {
            yield { data: json, chunk: '', passthrough: true };
            return;
        }
        const hasNonTextPart = parts.some(p => !p
            || typeof p !== 'object'
            || p.functionCall
            || p.function_call
            || p.inlineData
            || p.inline_data
            || typeof p.text !== 'string');
        if (hasNonTextPart) {
            yield { data: json, chunk: '', passthrough: true };
            return;
        }

        const emissions = [];
        for (const part of parts) {
            const chars = Array.from(part.text);
            const reasoning = Boolean(part.thought);
            if (chars.length === 0) {
                emissions.push({
                    part: structuredClone(part),
                    chunk: '',
                    reasoning,
                    passthrough: true,
                });
                continue;
            }
            for (let k = 0; k < chars.length; k++) {
                const partClone = structuredClone(part);
                partClone.text = chars[k];
                if (k < chars.length - 1) {
                    delete partClone.thoughtSignature;
                    delete partClone.thought_signature;
                }
                emissions.push({
                    part: partClone,
                    chunk: chars[k],
                    reasoning,
                    passthrough: false,
                });
            }
        }

        if (emissions.length === 0) {
            yield { data: json, chunk: '', passthrough: true };
            return;
        }

        for (let idx = 0; idx < emissions.length; idx++) {
            const item = emissions[idx];
            const isLastEmission = idx === emissions.length - 1;
            const candidateClone = structuredClone(candidate);
            candidateClone.content.parts = [item.part];
            if (!isLastEmission) {
                delete candidateClone.finishReason;
                delete candidateClone.groundingMetadata;
            }
            const frameData = { ...json, candidates: [candidateClone] };
            if (!isLastEmission) {
                delete frameData.usageMetadata;
                delete frameData.promptFeedback;
            }
            yield {
                data: frameData,
                chunk: item.chunk,
                reasoning: item.reasoning,
                ...(item.passthrough ? { passthrough: true } : {}),
            };
        }
        return;
    } else if (typeof json.token === 'string' && json.token.length > 0) {
        // NovelAI / KoboldCpp Classic
        const chars = Array.from(json.token);
        for (let i = 0; i < chars.length; i++) {
            const isLast = i === chars.length - 1;
            const frameData = { ...json, token: chars[i] };
            if (!isLast) {
                delete frameData.logprobs;
            }
            yield {
                data: frameData,
                chunk: chars[i],
            };
        }
        return;
    } else if (typeof json.content === 'string' && json.content.length > 0 && json.object !== 'chat.completion.chunk') {
        // llama.cpp
        const isNotPrimary = json?.index > 0;
        if (isNotPrimary) {
            throw new Error('Not a primary swipe', { cause: NOT_PRIMARY });
        }
        const chars = Array.from(json.content);
        for (let i = 0; i < chars.length; i++) {
            const isLast = i === chars.length - 1;
            const frameData = { ...json, content: chars[i] };
            if (!isLast) {
                delete frameData.completion_probabilities;
                delete frameData.stop;
                delete frameData.stop_reason;
            }
            yield {
                data: frameData,
                chunk: chars[i],
            };
        }
        return;
    } else if (Array.isArray(json.choices)) {
        // OpenAI-likes and friends
        const isNotPrimary = json?.choices?.[0]?.index > 0;
        if (isNotPrimary || json.choices.length === 0) {
            throw new Error('Not a primary swipe', { cause: NOT_PRIMARY });
        }

        const choice0 = json.choices[0];
        if (!choice0 || typeof choice0 !== 'object') {
            yield { data: json, chunk: '', passthrough: true };
            return;
        }

        /** @type {Array<{ chunk: string, reasoning: boolean, containerKey: string | null, mutate: (choiceClone: object) => void }>} */
        const emissions = [];

        if (choice0.delta && typeof choice0.delta === 'object') {
            const delta = choice0.delta;
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
                for (const ch of Array.from(delta.reasoning_content)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: 'delta',
                        mutate: (c) => {
                            c.delta.reasoning_content = ch;
                            delete c.delta.reasoning;
                            if (typeof c.delta.content === 'string') c.delta.content = '';
                            if (typeof c.delta.text === 'string') c.delta.text = '';
                        },
                    });
                }
            } else if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
                for (const ch of Array.from(delta.reasoning)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: 'delta',
                        mutate: (c) => {
                            c.delta.reasoning = ch;
                            delete c.delta.reasoning_content;
                            if (typeof c.delta.content === 'string') c.delta.content = '';
                            if (typeof c.delta.text === 'string') c.delta.text = '';
                        },
                    });
                }
            } else if (Array.isArray(delta.content)
                && delta.content.length === 1
                && Array.isArray(delta.content[0]?.thinking)
                && delta.content[0].thinking.length === 1
                && typeof delta.content[0].thinking[0]?.text === 'string'
                && delta.content[0].thinking[0].text.length > 0) {
                for (const ch of Array.from(delta.content[0].thinking[0].text)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: 'delta',
                        mutate: (c) => {
                            c.delta.content[0].thinking[0].text = ch;
                        },
                    });
                }
            }

            if (typeof delta.text === 'string' && delta.text.length > 0) {
                for (const ch of Array.from(delta.text)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: false,
                        containerKey: 'delta',
                        mutate: (c) => {
                            c.delta.text = ch;
                            delete c.delta.reasoning_content;
                            delete c.delta.reasoning;
                            if (typeof c.delta.content === 'string') c.delta.content = '';
                        },
                    });
                }
            }
            if (typeof delta.content === 'string' && delta.content.length > 0) {
                for (const ch of Array.from(delta.content)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: false,
                        containerKey: 'delta',
                        mutate: (c) => {
                            c.delta.content = ch;
                            delete c.delta.reasoning_content;
                            delete c.delta.reasoning;
                            if (typeof c.delta.text === 'string') c.delta.text = '';
                        },
                    });
                }
            }
        } else if (choice0.message && typeof choice0.message === 'object') {
            const msg = choice0.message;
            if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0) {
                for (const ch of Array.from(msg.reasoning_content)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: 'message',
                        mutate: (c) => {
                            c.message.reasoning_content = ch;
                            delete c.message.reasoning;
                            if (typeof c.message.content === 'string') c.message.content = '';
                        },
                    });
                }
            } else if (typeof msg.reasoning === 'string' && msg.reasoning.length > 0) {
                for (const ch of Array.from(msg.reasoning)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: 'message',
                        mutate: (c) => {
                            c.message.reasoning = ch;
                            delete c.message.reasoning_content;
                            if (typeof c.message.content === 'string') c.message.content = '';
                        },
                    });
                }
            }
            if (typeof msg.content === 'string' && msg.content.length > 0) {
                for (const ch of Array.from(msg.content)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: false,
                        containerKey: 'message',
                        mutate: (c) => {
                            c.message.content = ch;
                            delete c.message.reasoning_content;
                            delete c.message.reasoning;
                        },
                    });
                }
            }
        } else {
            if (typeof choice0.reasoning === 'string' && choice0.reasoning.length > 0) {
                for (const ch of Array.from(choice0.reasoning)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: null,
                        mutate: (c) => {
                            c.reasoning = ch;
                            delete c.thinking;
                            if (typeof c.text === 'string') c.text = '';
                        },
                    });
                }
            } else if (typeof choice0.thinking === 'string' && choice0.thinking.length > 0) {
                for (const ch of Array.from(choice0.thinking)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: true,
                        containerKey: null,
                        mutate: (c) => {
                            c.thinking = ch;
                            if (typeof c.text === 'string') c.text = '';
                        },
                    });
                }
            }
            if (typeof choice0.text === 'string' && choice0.text.length > 0) {
                for (const ch of Array.from(choice0.text)) {
                    emissions.push({
                        chunk: ch,
                        reasoning: false,
                        containerKey: null,
                        mutate: (c) => {
                            c.text = ch;
                            delete c.reasoning;
                            delete c.thinking;
                        },
                    });
                }
            }
        }

        if (emissions.length === 0) {
            yield { data: json, chunk: '', passthrough: true };
            return;
        }

        for (let idx = 0; idx < emissions.length; idx++) {
            const item = emissions[idx];
            const isLastEmission = idx === emissions.length - 1;
            const choiceClone = structuredClone(choice0);
            item.mutate(choiceClone);
            if (!isLastEmission) {
                stripChoiceOneShotMetadata(choiceClone, item.containerKey);
            }
            const choices = isLastEmission && json.choices.length > 1
                ? [choiceClone, ...json.choices.slice(1)]
                : [choiceClone];
            const frameData = { ...json, choices };
            if (!isLastEmission) {
                delete frameData.usage;
                delete frameData.citations;
            }
            yield {
                data: frameData,
                chunk: item.chunk,
                ...(item.reasoning ? { reasoning: true } : {}),
            };
        }
        return;
    }

    throw new Error('Unknown event data format');
}

/**
 * Like the default one, but multiplies the events by the number of letters in the event data.
 */
export class SmoothEventSourceStream extends EventSourceStream {
    constructor() {
        super();
        let lastStr = '';
        const transformStream = new TransformStream({
            async transform(chunk, controller) {
                const event = chunk;
                const data = event.data;
                try {
                    const hasFocus = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : false;

                    if (data === '[DONE]') {
                        lastStr = '';
                        return controller.enqueue(event);
                    }

                    const json = JSON.parse(data);

                    if (!json) {
                        lastStr = '';
                        return controller.enqueue(event);
                    }

                    for await (const parsed of parseStreamData(json)) {
                        !(power_user.smooth_streaming_no_think && parsed.reasoning) && !parsed.passthrough && hasFocus && await delay(getDelay(lastStr));
                        controller.enqueue(new MessageEvent(event.type, { data: JSON.stringify(parsed.data), lastEventId: event.lastEventId }));
                        lastStr = parsed.chunk;
                    }
                } catch (error) {
                    if (error instanceof Error && error.cause !== NOT_PRIMARY) {
                        console.debug('Smooth Streaming parsing error', error);
                    }
                    controller.enqueue(event);
                }
            },
        });

        this.readable = this.readable.pipeThrough(transformStream);
    }
}

export function getEventSourceStream() {
    if (power_user.smooth_streaming) {
        return new SmoothEventSourceStream();
    }

    return new EventSourceStream();
}

export default EventSourceStream;
