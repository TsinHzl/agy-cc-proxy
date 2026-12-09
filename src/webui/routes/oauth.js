/**
 * WebUI OAuth routes (moved verbatim from webui/index.js).
 * `pendingOAuthFlows` stays in the assembly file (webui/index.js) and is
 * injected here via ctx, preserving the original shared-state semantics.
 */

import { logger } from '../../utils/logger.js';
import { getAuthorizationUrl, extractCodeFromInput, completeOAuthFlow, startCallbackServer } from '../../auth/oauth.js';
import { config } from '../../config.js';
import { parseCookies, isSessionTokenValid } from '../session.js';
import { addAccount } from '../account-ops.js';

export function registerOAuthRoutes(app, ctx) {
    const { pendingOAuthFlows, accountManager } = ctx;
    const flowTtlMs = 10 * 60 * 1000;

    const isFlowValid = (flow) => config.webuiPassword &&
        pendingOAuthFlows.get(flow.state) === flow &&
        Date.now() - flow.timestamp < flowTtlMs &&
        isSessionTokenValid(flow.sessionToken);

    async function finishFlow(flow, code, manual = false) {
        if (!isFlowValid(flow) || flow.completing) {
            throw new Error('OAuth flow expired, already claimed, or session invalid');
        }
        // Claim synchronously before any await; abort rejection must not remove this flow.
        flow.completing = true;
        flow.abortServer();
        try {
            const accountData = await completeOAuthFlow(code, flow.verifier);
            if (!isFlowValid(flow)) throw new Error('OAuth flow or session expired');
            await addAccount({
                email: accountData.email,
                refreshToken: accountData.refreshToken,
                ...(manual ? { projectId: accountData.projectId } : {}),
                source: 'oauth'
            });
            await accountManager.reload();
            logger.success(`[WebUI] Account ${accountData.email} added successfully`);
            return accountData;
        } finally {
            pendingOAuthFlows.delete(flow.state);
        }
    }

    /**
     * GET /api/auth/url - Get OAuth URL to start the flow
     * Uses CLI's OAuth flow (localhost:51121) instead of WebUI's port
     * to match Google OAuth Console's authorized redirect URIs
     */
    app.get('/api/auth/url', async (req, res) => {
        const sessionToken = parseCookies(req).webui_session;
        if (!config.webuiPassword || !isSessionTokenValid(sessionToken)) {
            return res.status(401).json({ status: 'error', error: 'Unauthorized' });
        }
        try {
            for (const [key, flow] of pendingOAuthFlows.entries()) {
                if (!isFlowValid(flow)) {
                    pendingOAuthFlows.delete(key);
                    flow.abortServer();
                }
            }

            // Generate OAuth URL using default redirect URI (localhost:51121)
            // Pass login_hint if re-authenticating a known account (enables Chrome password auto-fill)
            const loginHint = req.query.email || undefined;
            const { url, verifier, state } = getAuthorizationUrl({ loginHint });

            // Start callback server on port 51121 (same as CLI)
            const { promise: serverPromise, abort: abortServer } = startCallbackServer(state, 120000); // 2 min timeout

            // Store the flow data
            const flow = {
                serverPromise,
                abortServer,
                verifier,
                state,
                sessionToken,
                timestamp: Date.now(),
                completing: false
            };
            pendingOAuthFlows.set(state, flow);

            // Start async handler for the OAuth callback
            serverPromise
                .then((code) => {
                    if (!flow.completing) return finishFlow(flow, code);
                })
                .catch((err) => {
                    // Only log if not aborted (manual completion causes this)
                    if (!err.message?.includes('aborted')) {
                        logger.error('[WebUI] OAuth callback server error:', err);
                    }
                    if (!flow.completing && pendingOAuthFlows.get(state) === flow) {
                        pendingOAuthFlows.delete(state);
                    }
                });

            res.json({ status: 'ok', url, state });
        } catch (error) {
            logger.error('[WebUI] Error generating auth URL:', error);
            res.status(500).json({ status: 'error', error: 'Unable to start OAuth flow' });
        }
    });

    /**
     * POST /api/auth/complete - Complete OAuth with manually submitted callback URL/code
     * Used when auto-callback cannot reach the local server
     */
    app.post('/api/auth/complete', async (req, res) => {
        const sessionToken = parseCookies(req).webui_session;
        if (!config.webuiPassword || !isSessionTokenValid(sessionToken)) {
            return res.status(401).json({ status: 'error', error: 'Unauthorized' });
        }
        try {
            const { callbackInput, state } = req.body || {};

            if (typeof callbackInput !== 'string' || !callbackInput.trim() || typeof state !== 'string' || !state) {
                return res.status(400).json({
                    status: 'error',
                    error: 'Missing callbackInput or state'
                });
            }

            // Find the pending flow
            const flowData = pendingOAuthFlows.get(state);
            if (!flowData) {
                return res.status(400).json({
                    status: 'error',
                    error: 'OAuth flow not found. The account may have been already added via auto-callback. Please refresh the account list.'
                });
            }

            if (flowData.sessionToken !== sessionToken) {
                return res.status(403).json({ status: 'error', error: 'OAuth flow belongs to another session' });
            }
            if (!isFlowValid(flowData) || flowData.completing) {
                return res.status(409).json({ status: 'error', error: 'OAuth flow expired or already claimed' });
            }

            let code;
            try {
                const parsed = extractCodeFromInput(callbackInput);
                if (parsed.state !== null && parsed.state !== state) throw new Error('State mismatch');
                if (/^https?:\/\//.test(callbackInput.trim()) && parsed.state !== state) throw new Error('Missing state');
                code = parsed.code;
            } catch {
                return res.status(400).json({ status: 'error', error: 'Invalid OAuth callback input or state' });
            }
            const accountData = await finishFlow(flowData, code, true);

            res.json({
                status: 'ok',
                email: accountData.email,
                message: `Account ${accountData.email} added successfully`
            });
        } catch (error) {
            logger.error('[WebUI] Manual OAuth completion error:', error);
            res.status(500).json({ status: 'error', error: 'Unable to complete OAuth flow' });
        }
    });

    /**
     * Note: /oauth/callback route removed
     * OAuth callbacks are now handled by the temporary server on port 51121
     * (same as CLI) to match Google OAuth Console's authorized redirect URIs
     */
}
