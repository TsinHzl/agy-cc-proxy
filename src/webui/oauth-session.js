/**
 * WebUI OAuth sessions (aligned with codex2api admin/antigravity_oauth.go).
 *
 * Every session owns a loopback listener on a random 127.0.0.1 port. Google
 * sends the browser to that listener, which claims the state-bound code and
 * runs the exchange in the background. The browser stays on the loopback page,
 * so the WebUI polls the session status; when the listener is unreachable
 * (remote host, container) the user pastes the full callback URL back into the
 * WebUI, which goes through the same claim path.
 */

import crypto from 'crypto';
import http from 'http';
import { OAUTH_CALLBACK_PATH, OAUTH_SESSION_SWEEP_INTERVAL_MS, OAUTH_SESSION_TTL_MS } from '../constants.js';
import { getAuthorizationUrl } from '../auth/oauth.js';
import { addAccount } from './account-ops.js';
import { syncOAuthCredential } from './account-sync.js';
import { logger } from '../utils/logger.js';

const sessions = new Map();

const randomToken = (bytes) => crypto.randomBytes(bytes).toString('base64url');

// State is an opaque CSRF nonce: compare the exact bytes, never a normalized form.
const stateMatches = (expected, actual) => {
    const a = Buffer.from(String(expected));
    const b = Buffer.from(String(actual));
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

const closeListener = (session) => {
    if (session.listener) {
        session.listener.close();
        session.listener = null;
    }
};

const terminal = (session) => ['completed', 'failed', 'cancelled'].includes(session.status);

function sweep() {
    const now = Date.now();
    for (const [id, session] of sessions) {
        if (now >= session.expiresAt) {
            sessions.delete(id);
            closeListener(session);
        }
    }
}

export function getOAuthSession(id) {
    const session = sessions.get(String(id ?? '').trim());
    if (!session) return null;
    // Expiry is lazy (the janitor runs once a minute); an expired session must release its listener now.
    if (Date.now() >= session.expiresAt) {
        sessions.delete(session.id);
        closeListener(session);
        return null;
    }
    return session;
}

// A terminal result is final; a late exchange result must not overwrite it.
function setResult(session, status, { email = '', warning = '', error = '' } = {}) {
    if (!sessions.has(session.id) || terminal(session)) return;
    session.status = status;
    session.email = email;
    session.warning = warning;
    session.error = error;
    closeListener(session);
}

// Every path that acts on a callback claims the session here before mutating it.
function claim(session, state) {
    if (!stateMatches(session.state, state) || session.status !== 'waiting') return false;
    session.status = 'processing';
    return true;
}

const hostMatches = (session, host) =>
    String(host ?? '').trim().toLowerCase() === new URL(session.redirectUri).host;

// A pasted callback must be the exact loopback redirect allocated for this session:
// same scheme, host, port and path, nothing that was never sent to the listener.
function callbackUrlMatches(session, url) {
    return url.protocol === 'http:' &&
        url.host === new URL(session.redirectUri).host &&
        url.pathname === OAUTH_CALLBACK_PATH &&
        !url.username && !url.password && !url.hash;
}

function writeCallbackPage(res, success, webuiOrigin) {
    let back = '';
    try {
        const origin = new URL(webuiOrigin).origin;
        back = `<p><a href="${origin}" rel="noopener noreferrer">Return to the console</a></p>`;
    } catch { /* no trusted console origin: the page just tells the user to go back */ }
    const body = success
        ? '<h1>Authorization successful</h1><p>You can close this window and return to the console.</p>'
        : '<h1>Authorization not completed</h1><p>Return to the console and retry.</p>';
    res.writeHead(success ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Authorization ${success ? 'complete' : 'failed'}</title>` +
        `<body style="font-family:system-ui;text-align:center;padding:4rem">${body}${back}</body>`);
}

function handleCallback(session, req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    let url;
    try {
        url = new URL(req.url, session.redirectUri);
    } catch {
        res.writeHead(400);
        res.end('Invalid callback URL');
        return;
    }
    if (req.method !== 'GET' || url.pathname !== OAUTH_CALLBACK_PATH || !hostMatches(session, req.headers.host)) {
        res.writeHead(404);
        res.end('Not found');
        return;
    }
    const state = url.searchParams.get('state');
    // An OAuth denial is still an attacker-controlled callback: claim the exact state first.
    if (url.searchParams.get('error')) {
        const claimed = claim(session, state);
        writeCallbackPage(res, false, session.webuiOrigin);
        // The terminal state closes the listener; wait for the page to reach the browser first.
        if (claimed) res.once('close', () => setResult(session, 'failed', { error: 'Google authorization was not completed' }));
        return;
    }
    const code = (url.searchParams.get('code') ?? '').trim();
    if (code && claim(session, state)) {
        writeCallbackPage(res, true, session.webuiOrigin);
        processExchange(session, code);
        return;
    }
    writeCallbackPage(res, false, session.webuiOrigin);
}

async function processExchange(session, code) {
    try {
        const account = await syncOAuthCredential({ code, verifier: session.verifier, redirectUri: session.redirectUri });
        // Persist before the UI can observe `completed`; the reload below is what makes the account dispatchable.
        await addAccount(account);
        if (session.onAccountAdded) await session.onAccountAdded();
        logger.success(`[WebUI] OAuth account ${account.email} added`);
        setResult(session, 'completed', { email: account.email, warning: account.warning });
    } catch (error) {
        logger.error('[WebUI] OAuth exchange failed:', error.message);
        setResult(session, 'failed', { error: error.message });
    }
}

/**
 * Start a session: allocate a loopback listener and build the state-bound authorization URL.
 * @returns {Promise<{session_id: string, auth_url: string, redirect_uri: string, expires_at: string}>}
 */
export async function startOAuthSession({ loginHint, webuiSessionToken, webuiOrigin, onAccountAdded } = {}) {
    const listener = http.createServer();
    await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', () => {
            listener.removeListener('error', reject);
            resolve();
        });
    });

    const redirectUri = `http://127.0.0.1:${listener.address().port}${OAUTH_CALLBACK_PATH}`;
    // The session is bound to exactly the state and PKCE verifier that went into the URL.
    const { url, verifier, state } = getAuthorizationUrl({ redirectUri, loginHint });

    const session = {
        id: randomToken(24),
        state,
        verifier,
        redirectUri,
        webuiSessionToken,
        webuiOrigin,
        onAccountAdded,
        listener,
        expiresAt: Date.now() + OAUTH_SESSION_TTL_MS,
        status: 'waiting',
        email: '',
        warning: '',
        error: ''
    };
    sessions.set(session.id, session);
    listener.on('request', (req, res) => handleCallback(session, req, res));
    listener.on('error', (error) => {
        logger.error('[WebUI] OAuth callback listener error:', error.message);
        setResult(session, 'failed', { error: 'OAuth callback server failed' });
    });

    return {
        session_id: session.id,
        auth_url: url,
        redirect_uri: session.redirectUri,
        expires_at: new Date(session.expiresAt).toISOString()
    };
}

/**
 * Submit a pasted callback URL for a session whose listener could not be reached.
 * @throws {Error & {status: number}} 400 for an invalid URL, 409 when the session was already processed
 */
export function completeOAuthSession(session, callbackUrl) {
    let url = null;
    try {
        url = new URL(String(callbackUrl ?? '').trim());
    } catch { /* rejected below */ }
    if (!url || !callbackUrlMatches(session, url)) {
        throw Object.assign(new Error('Paste the full OAuth callback URL'), { status: 400 });
    }
    const state = url.searchParams.get('state');
    if (!state) throw Object.assign(new Error('Callback URL is missing state'), { status: 400 });
    if (url.searchParams.get('error')) {
        if (!claim(session, state)) throw Object.assign(new Error('OAuth session already processed or state invalid'), { status: 409 });
        setResult(session, 'failed', { error: 'Google authorization was not completed' });
        throw Object.assign(new Error('Google authorization was not completed'), { status: 400 });
    }
    const code = (url.searchParams.get('code') ?? '').trim();
    if (!code) throw Object.assign(new Error('Callback URL is missing code'), { status: 400 });
    if (!claim(session, state)) throw Object.assign(new Error('OAuth session already processed or state invalid'), { status: 409 });
    processExchange(session, code);
}

export function cancelOAuthSession(session) {
    if (session.status === 'waiting') session.status = 'cancelled';
    closeListener(session);
}

export function oauthSessionView(session) {
    return {
        session_id: session.id,
        status: session.status,
        email: session.email,
        warning: session.warning,
        error: session.error,
        expires_at: new Date(session.expiresAt).toISOString()
    };
}

setInterval(sweep, OAUTH_SESSION_SWEEP_INTERVAL_MS).unref();
