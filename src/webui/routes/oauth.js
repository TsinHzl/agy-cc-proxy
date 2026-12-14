/**
 * WebUI OAuth routes (aligned with codex2api /accounts/antigravity/oauth/*).
 * Success bodies use codex2api's field names without the `status: 'ok'` envelope:
 * the session lifecycle itself is carried by a `status` field.
 */

import { config } from '../../config.js';
import { logger } from '../../utils/logger.js';
import { parseCookies, isSessionTokenValid } from '../session.js';
import { cancelOAuthSession, completeOAuthSession, getOAuthSession, oauthSessionView, startOAuthSession } from '../oauth-session.js';

// Every route is bound to the WebUI session that started the flow.
function requireWebuiSession(req, res) {
    const token = parseCookies(req).webui_session;
    if (!config.webuiPassword || !isSessionTokenValid(token)) {
        res.status(401).json({ status: 'error', error: 'Unauthorized' });
        return null;
    }
    return token;
}

function lookupSession(res, sessionToken, id) {
    const session = getOAuthSession(id);
    if (!session) {
        res.status(410).json({ status: 'error', error: 'OAuth session not found or expired' });
        return null;
    }
    if (session.webuiSessionToken !== sessionToken) {
        res.status(403).json({ status: 'error', error: 'OAuth session belongs to another WebUI session' });
        return null;
    }
    return session;
}

export function registerOAuthRoutes(app, ctx) {
    /**
     * POST /api/auth/oauth/start - Allocate a loopback callback and get the authorization URL
     * Body: { email?: string } — pre-selects the Google account (login_hint) when re-authenticating
     */
    app.post('/api/auth/oauth/start', async (req, res) => {
        const sessionToken = requireWebuiSession(req, res);
        if (!sessionToken) return;
        try {
            const email = req.body?.email;
            const loginHint = typeof email === 'string' && email.trim() ? email.trim() : undefined;
            const started = await startOAuthSession({
                loginHint,
                webuiSessionToken: sessionToken,
                webuiOrigin: `${req.protocol}://${req.get('host')}`,
                onAccountAdded: () => ctx.accountManager.reload()
            });
            res.json(started);
        } catch (error) {
            logger.error('[WebUI] Error starting OAuth session:', error);
            res.status(503).json({ status: 'error', error: 'Unable to start OAuth session' });
        }
    });

    /**
     * GET /api/auth/oauth/status?session_id= - Poll the session lifecycle
     */
    app.get('/api/auth/oauth/status', (req, res) => {
        const sessionToken = requireWebuiSession(req, res);
        if (!sessionToken) return;
        const session = lookupSession(res, sessionToken, req.query.session_id);
        if (session) res.json(oauthSessionView(session));
    });

    /**
     * POST /api/auth/oauth/complete - Submit a pasted callback URL when the loopback listener is unreachable
     * Body: { session_id: string, callback_url: string }
     */
    app.post('/api/auth/oauth/complete', (req, res) => {
        const sessionToken = requireWebuiSession(req, res);
        if (!sessionToken) return;
        const session = lookupSession(res, sessionToken, req.body?.session_id);
        if (!session) return;
        try {
            completeOAuthSession(session, req.body?.callback_url);
            res.json({ message: 'OAuth authorization submitted', session_id: session.id });
        } catch (error) {
            res.status(error.status || 500).json({ status: 'error', error: error.message });
        }
    });

    /**
     * DELETE /api/auth/oauth/:sessionId - Cancel the session and release its loopback listener
     */
    app.delete('/api/auth/oauth/:sessionId', (req, res) => {
        const sessionToken = requireWebuiSession(req, res);
        if (!sessionToken) return;
        const session = lookupSession(res, sessionToken, req.params.sessionId);
        if (!session) return;
        cancelOAuthSession(session);
        res.status(204).end();
    });
}
