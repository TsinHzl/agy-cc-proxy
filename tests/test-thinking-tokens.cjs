/**
 * Thinking token capture test (standalone — no live server required).
 *
 * Covers both branches of the thinking_tokens resolution:
 *   1. upstream usageMetadata.thoughtsTokenCount wins
 *   2. no upstream value -> ceil(thinkingChars / 4) estimate
 *   3. no thinking at all -> field omitted
 *   4. non-streaming converter passes the upstream value through
 *   5. usage-log persists thinkingTokens without touching totalTokens
 */
async function main() {
    const { streamSSEResponse } = await import('../src/cloudcode/sse-streamer.js');
    const { convertGoogleToAnthropic } = await import('../src/format/response-converter.js');
    const { default: usageLog } = await import('../src/modules/usage-log.js');

    function mockResponse(chunks) {
        const queue = chunks.map(c => Buffer.from(`data: ${JSON.stringify(c)}\n\n`));
        return {
            body: {
                getReader: () => ({
                    read: async () => queue.length
                        ? { done: false, value: queue.shift() }
                        : { done: true }
                })
            }
        };
    }

    async function collect(gen) {
        const out = [];
        for await (const e of gen) out.push(e);
        return out;
    }

    const thinkPart = (text, sig) => ({
        candidates: [{ content: { parts: [{ thought: true, text, thoughtSignature: sig }] } }],
        usageMetadata: {}
    });
    const answerPart = (text, usage) => ({
        candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
        usageMetadata: usage
    });

    let failures = 0;
    function check(name, actual, expected) {
        const ok = actual === expected;
        if (!ok) failures++;
        console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
    }

    // 1. Upstream thoughtsTokenCount wins over the estimate
    let events = await collect(streamSSEResponse(mockResponse([
        thinkPart('x'.repeat(400), 's'.repeat(80)),
        answerPart('hello', {
            promptTokenCount: 10, candidatesTokenCount: 5,
            cachedContentTokenCount: 0, thoughtsTokenCount: 321
        })
    ]), 'gemini-3-pro', false, { emitUnsignedThinking: true }));
    let delta = events.find(e => e.type === 'message_delta');
    check('upstream value wins', delta.usage.thinking_tokens, 321);

    // 2. Missing upstream field -> chars/4 estimate
    events = await collect(streamSSEResponse(mockResponse([
        thinkPart('y'.repeat(401), 's'.repeat(80)),
        answerPart('hi', { promptTokenCount: 10, candidatesTokenCount: 2, cachedContentTokenCount: 0 })
    ]), 'gemini-2.5-flash', false, { emitUnsignedThinking: true }));
    delta = events.find(e => e.type === 'message_delta');
    check('estimate from chars', delta.usage.thinking_tokens, Math.ceil(401 / 4));

    // 3. No thinking -> field omitted
    events = await collect(streamSSEResponse(mockResponse([
        answerPart('plain', { promptTokenCount: 3, candidatesTokenCount: 1, cachedContentTokenCount: 0 })
    ]), 'gemini-2.5-flash', false, {}));
    delta = events.find(e => e.type === 'message_delta');
    check('omitted without thinking', 'thinking_tokens' in delta.usage, false);

    // 4. Non-streaming converter passes the upstream value
    const response = convertGoogleToAnthropic({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 77 }
    }, 'gemini-3-pro');
    check('non-streaming passthrough', response.usage.thinking_tokens, 77);

    // 5. usage-log persists thinkingTokens; totalTokens unchanged
    usageLog.record({ model: 'gemini-3-pro', thinkingTokens: 321, streaming: true });
    usageLog.record({ model: 'gemini-3-pro', streaming: false });
    const records = usageLog.getRecords();
    check('persisted value', records[1].thinkingTokens, 321);
    check('default for legacy records', records[0].thinkingTokens, 0);
    check('totalTokens unaffected', records[1].totalTokens, 0);

    console.log(failures === 0 ? 'ALL PASS' : `FAILED: ${failures}`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
    console.error('Test crashed:', err);
    process.exit(1);
});
