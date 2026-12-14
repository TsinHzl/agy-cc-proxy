/**
 * Eager account synchronization for credentials that enter through the WebUI
 * (OAuth login and import), aligned with codex2api auth.AntigravityClient.Sync.
 *
 * Identity (Google subject + verified email) is authoritative: when it cannot be
 * established the credential is rejected. Project, subscription and quota are
 * best-effort and degrade into a warning, because the account manager
 * rediscovers them on the first request.
 */

import { DEFAULT_PROJECT_ID } from '../constants.js';
import { exchangeCode, formatRefreshParts, getUserProfile, refreshAccessToken } from '../auth/oauth.js';
import { discoverProject } from '../account-manager/credentials.js';
import { getDetailedAccountQuotas } from '../cloudcode/index.js';

/**
 * @param {object} input
 * @param {string} [input.code] - Authorization code (fresh login), exchanged for tokens
 * @param {string} [input.verifier] - PKCE verifier paired with `code`
 * @param {string} [input.redirectUri] - Redirect URI paired with `code`
 * @param {string} [input.refreshToken] - Imported refresh token
 * @param {string} [input.accessToken] - Imported access token (used as-is, never refreshed)
 * @param {string} [input.name] - Display name from the import document
 * @returns {Promise<object>} Account fields for addAccount(), plus `synced` and `warning`
 * @throws {Error} When the credential or its Google identity is rejected
 */
export async function syncOAuthCredential({ code, verifier, redirectUri, refreshToken, accessToken, name } = {}) {
    let stored;
    let token = accessToken;

    if (code) {
        const tokens = await exchangeCode(code, verifier, redirectUri);
        if (!tokens.refreshToken) throw new Error('Google did not return a refresh_token, please authorize again');
        token = tokens.accessToken;
        stored = { source: 'oauth', refreshToken: tokens.refreshToken };
    } else if (refreshToken) {
        token = (await refreshAccessToken(refreshToken)).accessToken;
        stored = { source: 'oauth', refreshToken };
    } else if (accessToken) {
        // No refresh token to mint new access tokens: keep the bearer as a manual credential.
        stored = { source: 'manual', apiKey: accessToken };
    } else {
        throw new Error('Credential has no access_token or refresh_token');
    }

    const profile = await getUserProfile(token);
    const warnings = [];
    let projectId = null;
    try {
        const { project, subscription } = await discoverProject(token);
        if (project && project !== DEFAULT_PROJECT_ID) {
            projectId = project;
            if (subscription) stored.subscription = subscription;
        } else {
            warnings.push('Antigravity entitlements are temporarily unavailable');
        }
    } catch (error) {
        warnings.push(`Antigravity entitlements are temporarily unavailable: ${error.message}`);
    }

    if (projectId) {
        if (stored.source === 'oauth') {
            // The managed project travels in the composite refresh token's third segment.
            stored.refreshToken = formatRefreshParts({ refreshToken: stored.refreshToken, projectId: undefined, managedProjectId: projectId });
        } else {
            stored.projectId = projectId;
        }
        try {
            stored.quota = { ...(await getDetailedAccountQuotas(token, projectId)), lastChecked: Date.now() };
        } catch (error) {
            warnings.push(`Quota is temporarily unavailable: ${error.message}`);
        }
    }

    return {
        email: profile.email,
        googleSub: profile.sub,
        name: name || profile.name,
        ...stored,
        synced: warnings.length === 0,
        warning: warnings.join('; ')
    };
}
