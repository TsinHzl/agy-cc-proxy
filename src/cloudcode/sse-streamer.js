/**
 * SSE Streamer for Cloud Code
 *
 * Streams SSE events in real-time, converting Google format to Anthropic format.
 * Handles thinking blocks, text blocks, and tool use blocks.
 */

import crypto from 'crypto';
import { MIN_SIGNATURE_LENGTH, getModelFamily } from '../constants.js';
import { EmptyResponseError } from '../errors.js';
import { cacheSignature, cacheThinkingSignature } from '../format/signature-cache.js';
import {
    converterIsWebSearchResult,
    converterBuildWebSearchBlocks,
    converterExtractSearchQuery,
    converterExtractGroundingContexts
} from '../format/search-blocks.js';
import { logger } from '../utils/logger.js';
import { iterateSSEJsonEvents } from './sse-event-aggregator.js';

/**
 * Stream SSE response and yield Anthropic-format events
 *
 * @param {Response} response - The HTTP response with SSE body
 * @param {string} originalModel - The original model name
 * @yields {Object} Anthropic-format SSE events
 */
export async function* streamSSEResponse(
    response,
    originalModel,
    isCompactFlag = false,
    { emitUnsignedThinking = false } = {}
) {
    const messageId = `msg_${crypto.randomBytes(16).toString('hex')}`;
    let hasEmittedStart = false;
    let blockIndex = 0;
    let currentBlockType = null;
    let pendingThinkingText = '';
    let pendingThinkingSignature = '';
    const flushPendingThinking = () => {
        if (emitUnsignedThinking && currentBlockType === 'thinking') {
            // Unsigned streaming path: the thinking block was already opened and
            // streamed incrementally — just close it (signature first, if any).
            const signature = pendingThinkingSignature;
            const hasValidSignature = signature.length >= MIN_SIGNATURE_LENGTH;
            pendingThinkingSignature = '';
            const events = [];
            if (hasValidSignature) {
                cacheThinkingSignature(signature, getModelFamily(originalModel));
                events.push({
                    type: 'content_block_delta',
                    index: blockIndex,
                    delta: { type: 'signature_delta', signature }
                });
            }
            events.push({ type: 'content_block_stop', index: blockIndex });
            blockIndex++;
            currentBlockType = null;
            return events;
        }

        const text = pendingThinkingText;
        const signature = pendingThinkingSignature;
        pendingThinkingText = '';
        pendingThinkingSignature = '';

        const hasValidSignature = signature.length >= MIN_SIGNATURE_LENGTH;
        if (!text || (!hasValidSignature && !emitUnsignedThinking)) {
            return [];
        }

        const events = [];
        if (currentBlockType !== null) {
            events.push({ type: 'content_block_stop', index: blockIndex });
            blockIndex++;
            currentBlockType = null;
        }

        if (hasValidSignature) {
            cacheThinkingSignature(signature, getModelFamily(originalModel));
        }
        const index = blockIndex++;
        events.push(
            {
                type: 'content_block_start',
                index,
                content_block: { type: 'thinking', thinking: '' }
            },
            {
                type: 'content_block_delta',
                index,
                delta: { type: 'thinking_delta', thinking: text }
            }
        );
        if (hasValidSignature) {
            events.push({
                type: 'content_block_delta',
                index,
                delta: { type: 'signature_delta', signature }
            });
        }
        events.push({ type: 'content_block_stop', index });
        return events;
    };
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    // Reasoning tokens: upstream Gemini reports thoughtsTokenCount; older
    // models omit it, so fall back to a chars/4 estimate at emit time.
    let thoughtsTokens = 0;
    let stopReason = null;
    // [DIAG] Per-block character counters — used post-stream to detect the
    // "summarization produced empty response" failure mode where Gemini emits
    // only thinking blocks and no text block, leaving the downstream Uj6()
    // extractor with nothing to read.
    let thinkingChars = 0;
    let textChars = 0;
    let toolUseCount = 0;
    let imageCount = 0;
    // Track the most recent groundingMetadata so a search advertised only at
    // the metadata level (no per-part functionCall) can still be emitted.
    // Verified live (WS-DIAG): Antigravity attaches it to the CANDIDATE level
    // (candidates[0].groundingMetadata) on the final chunk, not the content
    // level — read both, preferring content level.
    let lastGroundingMeta = null;
    // CC renders "Did N searches" from usage.server_tool_use.web_search_requests
    // (verified in CC's cli.js: webSearchRequests += usage.server_tool_use?.
    // web_search_requests ?? 0). Count each web_search pair emitted below so the
    // final message_delta carries the count.
    let webSearchCount = 0;

    for await (const data of iterateSSEJsonEvents(response.body)) {
        try {
            const innerResponse = data.response || data;

                // Extract usage metadata (including cache tokens)
                const usage = innerResponse.usageMetadata;
                if (usage) {
                    inputTokens = usage.promptTokenCount || inputTokens;
                    outputTokens = usage.candidatesTokenCount || outputTokens;
                    cacheReadTokens = usage.cachedContentTokenCount || cacheReadTokens;
                    thoughtsTokens = usage.thoughtsTokenCount || thoughtsTokens;
                }

                const candidates = innerResponse.candidates || [];
                const firstCandidate = candidates[0] || {};
                const content = firstCandidate.content || {};
                const parts = content.parts || [];
                // Read grounding metadata from both legal positions: the content
                // level and the candidate level. Verified live (WS-DIAG):
                // Antigravity v1internal emits it on candidates[0]
                // (candGmKeys=webSearchQueries+searchEntryPoint+groundingChunks+groundingSupports)
                // on the final chunk, with the content level always empty — but
                // the API spec keeps content-level valid, so prefer it if
                // non-empty. An empty-object content-level value must not
                // short-circuit the candidate level.
                const contentGm = content.groundingMetadata;
                const candGm = firstCandidate.groundingMetadata;
                const groundingMeta =
                    (contentGm && Object.keys(contentGm).length > 0) ? contentGm :
                    (candGm && Object.keys(candGm).length > 0) ? candGm : {};
                if (Object.keys(groundingMeta).length > 0) {
                    lastGroundingMeta = groundingMeta;
                }

                // [WS-DIAG] Temporary instrumentation (remove after root-cause
                // verification): shapes of every part and the content-level
                // grounding metadata, to confirm why the web_search pair
                // emission points never fire.
                {
                    const partShapes = parts.map(p => ({
                        thought: p.thought === true ? 1 : undefined,
                        hasText: p.text !== undefined,
                        textLen: p.text !== undefined ? String(p.text).length : undefined,
                        fcName: p.functionCall?.name,
                        fcArgsType: p.functionCall ? typeof p.functionCall.args : undefined,
                        fcArgsLen: p.functionCall ? (JSON.stringify(p.functionCall.args) || '').length : undefined,
                        gmKeys: p.groundingMetadata ? Object.keys(p.groundingMetadata).join('+') : undefined,
                        hasEntry: p.groundingMetadata?.searchEntryPoint ? 1 : undefined,
                        otherKeys: Object.keys(p).filter(k => !['thought', 'text', 'functionCall', 'groundingMetadata', 'thoughtSignature', 'inlineData'].includes(k)).join(',') || undefined
                    }));
                    // v2: also probe the candidate level and the response
                    // envelope — grounding/server-side invocation data may be
                    // attached there instead of on content.
                    const candKeys = Object.keys(firstCandidate).join(',') || 'none';
                    const candGmKeys = firstCandidate.groundingMetadata ? Object.keys(firstCandidate.groundingMetadata).join('+') : 'none';
                    const respTopKeys = Object.keys(innerResponse).filter(k => k !== 'candidates').join(',') || 'none';
                    const usageKeys = innerResponse.usageMetadata ? Object.keys(innerResponse.usageMetadata).join(',') : 'none';
                    logger.info(`[WS-DIAG] parts=${parts.length} gmKeys=${groundingMeta && Object.keys(groundingMeta).length > 0 ? Object.keys(groundingMeta).join('+') : 'none'} candKeys=${candKeys} candGmKeys=${candGmKeys} respTopKeys=${respTopKeys} usageKeys=${usageKeys} shapes=${JSON.stringify(partShapes)}`);
                }

                // Emit message_start on first data
                // Note: input_tokens = promptTokenCount - cachedContentTokenCount (Antigravity includes cached in total)
                if (!hasEmittedStart && parts.length > 0) {
                    hasEmittedStart = true;
                    yield {
                        type: 'message_start',
                        message: {
                            id: messageId,
                            type: 'message',
                            role: 'assistant',
                            content: [],
                            model: originalModel,
                            stop_reason: null,
                            stop_sequence: null,
                            usage: {
                                input_tokens: inputTokens - cacheReadTokens,
                                output_tokens: 0,
                                cache_read_input_tokens: cacheReadTokens,
                                cache_creation_input_tokens: 0
                            }
                        }
                    };
                }

                // Process each part
                for (const part of parts) {
                    if (part.thought === true) {
                        const text = part.text || '';
                        thinkingChars += text.length;
                        // Record a signature only when this part actually carries
                        // a valid one, so a later unsigned thought part cannot
                        // clobber an earlier valid signature. The default path
                        // additionally requires pending text: an orphan/leading
                        // signature cannot legitimize text arriving after it
                        // (out-of-order guard). The unsigned streaming path
                        // records any in-block signature — the block is open
                        // and closed wholesale.
                        if (part.thoughtSignature?.length >= MIN_SIGNATURE_LENGTH &&
                            (emitUnsignedThinking || pendingThinkingText)) {
                            pendingThinkingSignature = part.thoughtSignature;
                        }
                        if (emitUnsignedThinking) {
                            // Stream thought parts as they arrive instead of
                            // buffering the whole block until the first answer
                            // part arrives (which made thinking text appear
                            // all at once right before the answer). Textless
                            // parts only update the signature — opening a block
                            // for them could emit an empty thinking block.
                            if (text && currentBlockType !== 'thinking') {
                                if (currentBlockType !== null) {
                                    yield { type: 'content_block_stop', index: blockIndex };
                                    blockIndex++;
                                }
                                currentBlockType = 'thinking';
                                yield {
                                    type: 'content_block_start',
                                    index: blockIndex,
                                    content_block: { type: 'thinking', thinking: '' }
                                };
                            }
                            if (text) {
                                yield {
                                    type: 'content_block_delta',
                                    index: blockIndex,
                                    delta: { type: 'thinking_delta', thinking: text }
                                };
                            }
                            continue;
                        }
                        pendingThinkingText += text;
                        continue;
                    }

                    for (const event of flushPendingThinking()) {
                        yield event;
                    }

                    if (part.text !== undefined) {
                        // Skip empty text parts (but preserve whitespace-only chunks for proper spacing)
                        if (part.text === '') {
                            continue;
                        }
                        textChars += part.text.length;

                        // Handle regular text
                        if (currentBlockType !== 'text') {
                            if (currentBlockType !== null) {
                                yield { type: 'content_block_stop', index: blockIndex };
                                blockIndex++;
                            }
                            currentBlockType = 'text';
                            yield {
                                type: 'content_block_start',
                                index: blockIndex,
                                content_block: { type: 'text', text: '' }
                            };
                        }

                        yield {
                            type: 'content_block_delta',
                            index: blockIndex,
                            delta: { type: 'text_delta', text: part.text }
                        };

                    } else if (converterIsWebSearchResult(part)) {
                        // The backend reported a completed web search (googleSearch
                        // functionCall and/or grounding metadata). Emit the official
                        // web_search server-tool pair — a `server_tool_use` block
                        // paired via tool_use_id with a `web_search_tool_result`
                        // block — so CC counts the search and attaches the context.
                        const entrance = part?.groundingMetadata?.searchEntryPoint?.renderedContent?.searchIntent?.entrance ?? null;
                        const query = converterExtractSearchQuery(part, entrance);
                        const contexts = converterExtractGroundingContexts(part, entrance);
                        const toolId = part?.functionCall?.id || null;
                        const recordedQuery = query || contexts[0]?.title || '';

                        if (currentBlockType !== null) {
                            yield { type: 'content_block_stop', index: blockIndex };
                            blockIndex++;
                        }
                        currentBlockType = 'tool_use';
                        stopReason = 'tool_use';
                        toolUseCount++;

                        // Two blocks, two complete start/stop cycles. Note: do NOT
                        // emit input_json_delta — that delta is only valid on
                        // tool_use blocks; CC rejects it on any other block type.
                        const [useBlock, resultBlock] = converterBuildWebSearchBlocks(toolId, recordedQuery, contexts, entrance);
                        yield {
                            type: 'content_block_start',
                            index: blockIndex,
                            content_block: useBlock
                        };
                        yield { type: 'content_block_stop', index: blockIndex };
                        blockIndex++;
                        yield {
                            type: 'content_block_start',
                            index: blockIndex,
                            content_block: resultBlock
                        };
                        yield { type: 'content_block_stop', index: blockIndex };
                        blockIndex++;
                        currentBlockType = null;
                        webSearchCount++;
                    } else if (part.functionCall) {
                        // Handle tool use
                        // For Gemini 3+, capture thoughtSignature from the functionCall part
                        // The signature is a sibling to functionCall, not inside it
                        const functionCallSignature = part.thoughtSignature || '';

                        if (currentBlockType !== null) {
                            yield { type: 'content_block_stop', index: blockIndex };
                            blockIndex++;
                        }
                        currentBlockType = 'tool_use';
                        stopReason = 'tool_use';
                        toolUseCount++;

                        const toolId = part.functionCall.id || `toolu_${crypto.randomBytes(12).toString('hex')}`;

                        // For Gemini, include the thoughtSignature in the tool_use block
                        // so it can be sent back in subsequent requests
                        const toolUseBlock = {
                            type: 'tool_use',
                            id: toolId,
                            name: part.functionCall.name,
                            input: {}
                        };

                        // Store the signature in the tool_use block for later retrieval
                        if (functionCallSignature && functionCallSignature.length >= MIN_SIGNATURE_LENGTH) {
                            toolUseBlock.thoughtSignature = functionCallSignature;
                            // Cache for future requests (Claude Code may strip this field)
                            cacheSignature(toolId, functionCallSignature);
                        }

                        yield {
                            type: 'content_block_start',
                            index: blockIndex,
                            content_block: toolUseBlock
                        };

                        yield {
                            type: 'content_block_delta',
                            index: blockIndex,
                            delta: {
                                type: 'input_json_delta',
                                partial_json: JSON.stringify(part.functionCall.args || {})
                            }
                        };
                    } else if (part.inlineData) {
                        // Handle image content from Google format
                        if (currentBlockType !== null) {
                            yield { type: 'content_block_stop', index: blockIndex };
                            blockIndex++;
                        }
                        currentBlockType = 'image';

                        // Emit image block as a complete block
                        imageCount++;
                        yield {
                            type: 'content_block_start',
                            index: blockIndex,
                            content_block: {
                                type: 'image',
                                source: {
                                    type: 'base64',
                                    media_type: part.inlineData.mimeType,
                                    data: part.inlineData.data
                                }
                            }
                        };

                        yield { type: 'content_block_stop', index: blockIndex };
                        blockIndex++;
                        currentBlockType = null;
                    }
                }

                // Check finish reason (only if not already set by tool_use)
                if (firstCandidate.finishReason && !stopReason) {
                    if (firstCandidate.finishReason === 'MAX_TOKENS') {
                        stopReason = 'max_tokens';
                    } else if (firstCandidate.finishReason === 'STOP') {
                        stopReason = 'end_turn';
                    }
                }

            } catch (parseError) {
                logger.warn('[CloudCode] SSE parse error:', parseError.message);
            }
    }

    for (const event of flushPendingThinking()) {
        yield event;
    }

    // [WS-DIAG] Temporary instrumentation (remove after root-cause
    // verification): final counters so we can tell whether the per-part
    // branch or the GROUNDING-FALLBACK ever fired.
    logger.info(`[WS-DIAG] stream-end webSearchCount=${webSearchCount} toolUseCount=${toolUseCount} lastGmKeys=${lastGroundingMeta ? Object.keys(lastGroundingMeta).join('+') : 'none'} lastHasEntry=${lastGroundingMeta?.searchEntryPoint ? 1 : 0}`);

    // [GROUNDING-FALLBACK] Some backends surface a completed web search only at
    // the content level (groundingMetadata carrying a searchEntryPoint, with no
    // per-part googleSearch functionCall). Align with response-converter and
    // sse-parser: emit one server_tool result so CC counts the search even in
    // that shape. Guard against double counting a per-part result already pushed.
    // Gate on webSearchCount (not toolUseCount): a regular functionCall must not
    // suppress this fallback — non-streaming (response-converter) gates on
    // hasServerTool the same way, keeping the two paths' search counts aligned.
    if (webSearchCount === 0 && currentBlockType !== 'tool_use' && lastGroundingMeta?.searchEntryPoint) {
        const entrance = lastGroundingMeta.searchEntryPoint?.renderedContent?.searchIntent?.entrance ?? null;
        const contexts = converterExtractGroundingContexts({ groundingMetadata: lastGroundingMeta }, entrance);
        const recordedQuery = contexts[0]?.title || entrance || '';
        if (currentBlockType !== null) {
            yield { type: 'content_block_stop', index: blockIndex };
            blockIndex++;
        }
        const [useBlock, resultBlock] = converterBuildWebSearchBlocks(null, recordedQuery, contexts, entrance);
        yield {
            type: 'content_block_start',
            index: blockIndex,
            content_block: useBlock
        };
        yield { type: 'content_block_stop', index: blockIndex };
        blockIndex++;
        yield {
            type: 'content_block_start',
            index: blockIndex,
            content_block: resultBlock
        };
        yield { type: 'content_block_stop', index: blockIndex };
        blockIndex++;
        // Reset so the trailing close-out below does not emit an extra
        // content_block_stop for a block already fully started+stopped here.
        currentBlockType = null;
        toolUseCount++;
        stopReason = 'tool_use';
        webSearchCount++;
    }

    // [DIAG] Per-response block breakdown — primary signal for diagnosing
    // /compact "summarization produced empty response" failures.
    // The bug surface: stopReason==max_tokens + textChars==0 + thinkingChars>0
    // means Gemini emitted thinking-only output, leaving the downstream
    // Uj6() extractor with no text block to return as the summary.
    const blockSummary = `model=${originalModel} outputTokens=${outputTokens} inputTokens=${inputTokens} stopReason=${stopReason || 'unset'} blocks(thinking=${thinkingChars}c, text=${textChars}c, toolUse=${toolUseCount}, image=${imageCount})`;
    if (textChars === 0 && thinkingChars > 0) {
        // [COMPACT-SUSPECT] — strong indicator that a summarization-style
        // request was processed but produced only thinking. Most likely root
        // cause for "summarization produced empty response" failures.
        logger.warn(`[CloudCode] [COMPACT-SUSPECT] ${blockSummary}`);
    } else if (textChars > 0 || thinkingChars > 0 || toolUseCount > 0) {
        logger.debug(`[CloudCode] block-summary ${blockSummary}`);
    }

    // [COMPACT-FALLBACK] If this is a confirmed /compact request AND the
    // response produced NO text block, inject a synthetic text block so CC's
    // Uj6() extractor returns a non-empty summary. Without this, CC reports
    // "summarization produced empty response" and /compact fails.
    // Scope is gated by isCompactFlag (passed in from streaming-handler, which
    // calls isCompactRequest()). This prevents polluting normal responses —
    // e.g. a regular tool-use reply legitimately has textChars=0 and
    // stopReason='tool_use' and must NOT be turned into an end_turn text block.
    //
    // We deliberately do NOT rewrite stopReason. Anthropic SSE semantics
    // require stop_reason to match the actual content: tool_use stays tool_use,
    // max_tokens stays max_tokens, end_turn stays end_turn. CC's P4z/Uj6
    // extractor only needs a non-empty text block; stop_reason does not
    // influence whether Uj6() returns the summary string.
    if (isCompactFlag && textChars === 0) {
        logger.warn(`[CloudCode] [COMPACT-FALLBACK] emitting synthetic text block: ${blockSummary}`);
        const fallbackMsg = `[Compact fallback] The model did not produce a text summary (stopReason=${stopReason || 'unset'}, thinking=${thinkingChars}c, toolUse=${toolUseCount}). This synthetic placeholder allows the /compact flow to continue; the original tool call input is preserved in tool_use blocks above.`;
        if (currentBlockType !== null) {
            yield { type: 'content_block_stop', index: blockIndex };
            blockIndex++;
            currentBlockType = null;
        }
        yield {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'text', text: '' }
        };
        yield {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'text_delta', text: fallbackMsg }
        };
        yield { type: 'content_block_stop', index: blockIndex };
        blockIndex++;
    }

    // Handle no content received - throw error to trigger retry in streaming-handler
    if (!hasEmittedStart) {
        logger.warn('[CloudCode] No content parts received, throwing for retry');
        throw new EmptyResponseError('No content parts received from API');
    } else {
        // Close any open block
        if (currentBlockType !== null) {
            yield { type: 'content_block_stop', index: blockIndex };
        }
    }

    // Emit message_delta and message_stop. Anthropic's spec for `message_delta.usage`
    // reserves `input_tokens` for `message_start.usage`; repeating it here would
    // let downstream SDKs (incl. Claude Code) overwrite their cumulative context
    // counter with the per-turn input total, regressing auto-compact accuracy.
    //
    // `cache_read_input_tokens` is deliberately NOT re-emitted here either.
    // message_start fires on the first chunk carrying parts, which in practice
    // precedes upstream reporting cachedContentTokenCount — the
    // `input_tokens - cacheReadTokens` subtraction there lands on a zero
    // cacheRead and is a no-op. Re-sending the fresh cacheRead in message_delta
    // then makes Claude Code double count the cached prefix
    // (in + cr ≈ promptTokenCount + cachedContentTokenCount, measured ~1.9x),
    // tripping auto-compact near half the real context window. Freezing
    // cache_read at its message_start value keeps in + cr == promptTokenCount
    // under both chunk orderings.
    yield {
        type: 'message_delta',
        delta: { stop_reason: stopReason || 'end_turn', stop_sequence: null },
        usage: {
            output_tokens: outputTokens,
            cache_creation_input_tokens: 0,
            // Non-standard Anthropic field, read only by this proxy's usage
            // log (SDKs ignore unknown usage keys). Upstream value wins;
            // otherwise estimate ~4 chars per token from the thinking text.
            ...(thoughtsTokens > 0
                ? { thinking_tokens: thoughtsTokens }
                : (thinkingChars > 0 ? { thinking_tokens: Math.ceil(thinkingChars / 4) } : {})),
            // Anthropic's usage.server_tool_use carries server-tool request
            // counts; CC reads web_search_requests from here to render the
            // "Did N searches" line. Emit only when a search actually ran.
            ...(webSearchCount > 0 ? { server_tool_use: { web_search_requests: webSearchCount } } : {})
        }
    };

    yield { type: 'message_stop' };
}
