/**
 * Portable Antigravity credential documents (aligned with codex2api
 * admin/antigravity_import.go and admin/antigravity_export.go).
 *
 * The importer accepts raw refresh tokens, JSON strings, arrays,
 * {"accounts": [...]} wrappers, single documents and nested token/credential
 * objects. Proxy, group, model and model-mapping fields are accepted and
 * ignored: this proxy has no per-account equivalent.
 */

import {
    ACCOUNT_CONFIG_PATH,
    IMPORT_MAX_ACCOUNTS,
    IMPORT_MAX_CONTENT_BYTES,
    IMPORT_SYNC_CONCURRENCY,
    OAUTH_CONFIG
} from '../constants.js';
import { loadAccounts } from '../account-manager/storage.js';
import { parseRefreshParts } from '../auth/oauth.js';
import { addAccount } from './account-ops.js';
import { syncOAuthCredential } from './account-sync.js';
import { logger } from '../utils/logger.js';

const AUTH_OAUTH = 'oauth';
const AUTH_API_KEY = 'api_key';
export const EXPORT_TYPE = 'antigravity';
export const EXPORT_VERSION = 1;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function pick(map, ...keys) {
    for (const key of keys) {
        if (map[key] !== undefined && map[key] !== null) return map[key];
    }
    return undefined;
}

function str(map, ...keys) {
    for (const key of keys) {
        const value = map[key];
        if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
    return '';
}

const firstStr = (primary, fallback, ...keys) => str(primary, ...keys) || str(fallback, ...keys);

// A bare string is a refresh token (opencode-antigravity-auth and codex2api convention).
const documentFromToken = (token) => ({ authKind: AUTH_OAUTH, refreshToken: token, accessToken: '', email: '', name: '', disabled: false });

function documentFromMap(root) {
    // Token fields may live under a nested token / credential / credentials object.
    const nestedToken = pick(root, 'token', 'credential', 'credentials');
    const token = isPlainObject(nestedToken) ? nestedToken : root;

    const apiKey = firstStr(root, token, 'api_key', 'apiKey');
    const accessToken = firstStr(token, root, 'access_token', 'accessToken');
    const refreshToken = firstStr(token, root, 'refresh_token', 'refreshToken');
    const rawKind = pick(root, 'auth_kind', 'authKind');
    if (rawKind !== undefined && typeof rawKind !== 'string') throw new Error('credential object has invalid auth_kind');
    const authKind = rawKind === undefined ? (apiKey ? AUTH_API_KEY : AUTH_OAUTH) : rawKind.trim().toLowerCase();
    const hasOAuthToken = Boolean(accessToken || refreshToken);

    if (authKind === AUTH_API_KEY) {
        if (!apiKey) throw new Error('API-key credential object has no api_key');
        if (hasOAuthToken) throw new Error('credential object mixes API-key and OAuth secrets');
    } else if (authKind === AUTH_OAUTH) {
        if (apiKey) throw new Error('credential object mixes OAuth and API-key secrets');
        if (!hasOAuthToken) throw new Error('credential object has no access_token or refresh_token');
    } else {
        throw new Error('credential object has unsupported auth_kind');
    }

    const disabled = pick(root, 'disabled', 'is_disabled', 'isDisabled');
    return {
        authKind, apiKey, accessToken, refreshToken,
        email: firstStr(root, token, 'email'),
        name: firstStr(root, token, 'name'),
        disabled: disabled === true || disabled === 1 || disabled === '1' || disabled === 'true'
    };
}

function collectDocuments(value) {
    if (typeof value === 'string') return value.trim() ? [documentFromToken(value.trim())] : [];
    if (Array.isArray(value)) {
        return value.flatMap((item, index) => {
            try {
                return collectDocuments(item);
            } catch (error) {
                throw new Error(`credential item ${index + 1}: ${error.message}`);
            }
        });
    }
    if (isPlainObject(value)) {
        if (Array.isArray(value.accounts)) return collectDocuments(value.accounts);
        return [documentFromMap(value)];
    }
    throw new Error(`unsupported credential JSON type ${value === null ? 'null' : typeof value}`);
}

/**
 * Parse one imported file / token into credential documents.
 * @param {string} content - File body or raw token
 * @returns {Array<object>} Parsed documents
 * @throws {Error} When the content is not a usable credential document
 */
export function parseImportContent(content) {
    const text = String(content ?? '').trim();
    if (!text) throw new Error('credential content is empty');
    if (Buffer.byteLength(text) > IMPORT_MAX_CONTENT_BYTES) {
        throw new Error(`credential content exceeds ${IMPORT_MAX_CONTENT_BYTES} bytes`);
    }
    if (!['{', '[', '"'].includes(text[0])) return [documentFromToken(text)];

    let value;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new Error(`parse credential JSON: ${error.message}`);
    }
    const documents = collectDocuments(value);
    if (documents.length === 0) throw new Error('credential JSON contains no Antigravity credential');
    return documents;
}

// --- verification ---

/**
 * Verify one document against Google before it is persisted.
 * @param {object} document - Parsed document
 * @returns {Promise<object>} Account fields for addAccount(), plus `synced` and `warning`
 */
function syncDocument(document) {
    if (document.authKind === AUTH_API_KEY) {
        if (!document.email) return Promise.reject(new Error('API-key credential object has no email'));
        // API keys are stored as manual bearer credentials; there is no OAuth control plane to sync.
        return Promise.resolve({ email: document.email, source: 'manual', apiKey: document.apiKey, name: document.name, synced: true, warning: '' });
    }
    return syncOAuthCredential({ refreshToken: document.refreshToken, accessToken: document.accessToken, name: document.name });
}

const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

async function syncAll(documents) {
    const results = new Array(documents.length);
    let cursor = 0;
    const worker = async () => {
        while (cursor < documents.length) {
            const index = cursor++;
            results[index] = await settle(syncDocument(documents[index].document));
        }
    };
    await Promise.all(Array.from({ length: Math.min(IMPORT_SYNC_CONCURRENCY, documents.length) }, worker));
    return results;
}

// --- import ---

/**
 * Import credential documents and persist every verified, non-duplicate account.
 * @param {{files?: string[], refreshTokens?: string[]}} input - File bodies and raw tokens
 * @returns {Promise<{total: number, imported: number, synced: number, degraded: number, failed: number, items: Array}>}
 */
export async function importAccounts({ files = [], refreshTokens = [] } = {}) {
    const contents = [...files, ...refreshTokens];
    const items = [];   // one per input item / credential, reported in input order
    const parsed = [];  // { document, index, subIndex }

    contents.forEach((content, contentIndex) => {
        try {
            parseImportContent(content).forEach((document, subIndex) => {
                parsed.push({ document, index: contentIndex + 1, subIndex: subIndex + 1 });
            });
        } catch (error) {
            items.push({ index: contentIndex + 1, ok: false, synced: false, error: error.message });
        }
    });
    const parseErrors = items.length;
    if (parsed.length > IMPORT_MAX_ACCOUNTS) {
        throw Object.assign(new Error(`At most ${IMPORT_MAX_ACCOUNTS} accounts can be imported at once`), { status: 400 });
    }

    const results = await syncAll(parsed);
    const { accounts: existing } = await loadAccounts(ACCOUNT_CONFIG_PATH);
    // Accounts are keyed by email on disk, so a known email blocks an import even when
    // the document carries a different subject.
    const seenSubs = new Set(existing.map(a => a.googleSub).filter(Boolean));
    const seenEmails = new Set(existing.map(a => a.email.toLowerCase()));

    let imported = 0;
    let synced = 0;
    for (const [position, entry] of parsed.entries()) {
        const item = { index: entry.index, sub_index: entry.subIndex };
        const result = results[position];
        if (result.error) {
            items.push({ ...item, ok: false, synced: false, error: result.error.message });
            continue;
        }
        const { synced: isSynced, warning, ...account } = result.value;
        const emailKey = account.email.toLowerCase();
        if ((account.googleSub && seenSubs.has(account.googleSub)) || seenEmails.has(emailKey)) {
            items.push({ ...item, email: account.email, ok: false, synced: false, error: 'Google account already exists, skipped' });
            continue;
        }
        try {
            await addAccount({ ...account, enabled: !entry.document.disabled });
            if (account.googleSub) seenSubs.add(account.googleSub);
            seenEmails.add(emailKey);
            imported++;
            if (isSynced) synced++;
            items.push({ ...item, email: account.email, ok: true, synced: isSynced, ...(warning ? { warning } : {}) });
        } catch (error) {
            items.push({ ...item, email: account.email, ok: false, synced: false, error: error.message });
        }
    }

    items.sort((a, b) => a.index - b.index || (a.sub_index ?? 0) - (b.sub_index ?? 0));
    const total = parsed.length + parseErrors;
    const degraded = items.filter(i => i.ok && (!i.synced || i.warning)).length;
    logger.info(`[WebUI] Import complete: total=${total} imported=${imported} synced=${synced} degraded=${degraded} failed=${total - imported}`);
    return { total, imported, synced, degraded, failed: total - imported, items };
}

// --- export ---

/**
 * Build the portable document for one account.
 * @param {object} account - Account as returned by loadAccounts()
 * @returns {object} Export document
 */
export function buildExportDocument(account) {
    const document = {
        type: EXPORT_TYPE,
        version: EXPORT_VERSION,
        auth_kind: account.apiKey ? AUTH_API_KEY : AUTH_OAUTH,
        email: account.email,
        disabled: account.enabled === false
    };
    if (account.name) document.name = account.name;
    if (account.apiKey) {
        document.api_key = account.apiKey;
        return document;
    }
    const { refreshToken, managedProjectId } = parseRefreshParts(account.refreshToken ?? '');
    if (refreshToken) document.refresh_token = refreshToken;
    const projectId = managedProjectId || account.projectId;
    if (projectId) document.project_id = projectId;
    document.oauth_client_key = 'official';
    document.client_id = OAUTH_CONFIG.clientId;
    return document;
}
