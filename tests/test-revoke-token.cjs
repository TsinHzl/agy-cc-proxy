/**
 * Token Revocation Unit Tests
 *
 * Verifies revokeToken() against a stubbed fetch:
 * - Posts to Google's /revoke endpoint as a form-encoded `token` parameter
 * - Resolves on HTTP 200
 * - Throws with Google's status, keeping the error body out of the message
 * - A composite refresh token is unwrapped before it reaches Google
 *
 * No server needed, no real network calls.
 */

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║                TOKEN REVOCATION TEST SUITE                 ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    const { revokeToken, parseRefreshParts } = await import('../src/auth/oauth.js');
    const { OAUTH_CONFIG } = await import('../src/constants.js');

    let passed = 0;
    let failed = 0;
    const calls = [];
    const realFetch = globalThis.fetch;

    // Stand-in for Google's OAuth server: records the request, replies with `reply`.
    function stubFetch(reply) {
        globalThis.fetch = async (url, options) => {
            calls.push({ url, options });
            return reply;
        };
    }

    async function test(name, fn) {
        try {
            await fn();
            passed++;
            console.log(`  ✓ ${name}`);
        } catch (error) {
            failed++;
            console.log(`  ✗ ${name}`);
            console.log(`    ${error.message}`);
        }
    }

    function assert(condition, message) {
        if (!condition) throw new Error(message);
    }

    const ok = { ok: true, status: 200 };
    const rejected = {
        ok: false,
        status: 400,
        text: async () => '{"error":"invalid_token"}'
    };

    try {
        await test('POSTs the token to Google\'s revoke endpoint as form data', async () => {
            calls.length = 0;
            stubFetch(ok);
            await revokeToken('raw-token');
            assert(calls.length === 1, `expected 1 request, got ${calls.length}`);
            const { url, options } = calls[0];
            assert(url === 'https://oauth2.googleapis.com/revoke', `unexpected url: ${url}`);
            assert(url === OAUTH_CONFIG.revokeUrl, 'revokeUrl constant is not wired to the request');
            assert(options.method === 'POST', `unexpected method: ${options.method}`);
            assert(options.headers['Content-Type'] === 'application/x-www-form-urlencoded', 'wrong Content-Type');
            assert(options.body.get('token') === 'raw-token', 'token not sent as the `token` form field');
        });

        await test('resolves on HTTP 200', async () => {
            stubFetch(ok);
            await revokeToken('another-token');
        });

        await test('throws with the upstream status when Google rejects the token', async () => {
            stubFetch(rejected);
            let thrown = null;
            try {
                await revokeToken('expired-token');
            } catch (error) {
                thrown = error;
            }
            assert(thrown, 'expected revokeToken to throw');
            assert(thrown.status === 400, `status missing from error: ${thrown.message}`);
            assert(thrown.upstreamBody.includes('invalid_token'), 'upstream body missing from error');
            assert(!thrown.message.includes('invalid_token'), 'upstream body leaked into the client-facing message');
        });

        await test('unwraps a composite refresh token before sending it', async () => {
            calls.length = 0;
            stubFetch(ok);
            await revokeToken(parseRefreshParts('grant|project-1|managed-1').refreshToken);
            assert(calls[0].options.body.get('token') === 'grant', 'composite token was not unwrapped');
        });
    } finally {
        globalThis.fetch = realFetch;
    }

    console.log('');
    console.log(`Token revocation tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

runTests().catch((error) => {
    console.error('Test suite crashed:', error);
    process.exit(1);
});
