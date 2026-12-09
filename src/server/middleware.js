/**
 * Core middleware registration (moved verbatim from src/server.js).
 * Registers cors, body parser, trust proxy, /v1 access logging, /v1 API key
 * auth, optional authenticated request-body dumps, usage stats middleware,
 * usage log init, and the silent handler for
 * Claude Code CLI heartbeat requests.
 */

import fs from 'fs';
import express from 'express';
import cors from 'cors';
import { config, verifyApiKey } from '../config.js';
import { REQUEST_BODY_LIMIT } from '../constants.js';
import { logger } from '../utils/logger.js';
import { findKeyBySecret, checkAndActivate, isExpired, checkQuota } from '../api-keys/manager.js';
import usageStats from '../modules/usage-stats.js';
import usageLog from '../modules/usage-log.js';

/**
 * Send an auth/quota error in the format expected by the client.
 * OpenAI-compat endpoints (/v1/chat/completions) receive the OpenAI error
 * envelope; every other path keeps the Anthropic envelope byte-for-byte.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} type Anthropic-style error type
 * @param {string} message
 */
function sendAuthError(req, res, status, type, message) {
    // req.path excludes the '/v1' mount prefix, so use the full URL.
    // Express non-strict routing accepts trailing slashes — normalize before matching.
    const pathname = req.originalUrl.split('?')[0].replace(/\/+$/, '');
    if (pathname === '/v1/chat/completions') {
        return res.status(status).json({
            error: {
                message,
                type: type === 'rate_limit_error' ? 'rate_limit_exceeded' : 'invalid_api_key',
                code: type === 'rate_limit_error' ? null : 'invalid_api_key'
            }
        });
    }
    return res.status(status).json({
        type: 'error',
        error: { type, message }
    });
}

/**
 * API key auth middleware (shared by /v1 routes and POST /refresh-token).
 */
export function apiKeyAuth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const xApiKey = req.headers['x-api-key'];

    let providedKey = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
        providedKey = authHeader.substring(7).trim();
    } else if (xApiKey && typeof xApiKey === 'string') {
        providedKey = xApiKey.trim();
    }

    if (!providedKey) {
        logger.warn(`[API] Unauthorized request from ${req.ip || req.socket?.remoteAddress}, invalid or missing API key`);
        return sendAuthError(req, res, 401, 'authentication_error', 'Invalid or missing API key');
    }

    // Primary key (config.apiKey) is checked first (id: null, zero regression),
    // then managed keys from the api-keys store.
    if (verifyApiKey(providedKey, config.apiKey)) {
        req._apiKeyId = null;
        return next();
    }

    // Managed key match + state checks (order: enabled -> lazy activation -> expiry -> quota)
    const keyRecord = findKeyBySecret(providedKey);
    if (!keyRecord) {
        logger.warn(`[API] Unauthorized request from ${req.ip || req.socket?.remoteAddress}, invalid or missing API key`);
        return sendAuthError(req, res, 401, 'authentication_error', 'Invalid or missing API key');
    }

    if (!keyRecord.enabled) {
        return sendAuthError(req, res, 401, 'authentication_error', 'API key has been disabled');
    }

    // Lazy activation: first use starts the validity window; this request passes
    checkAndActivate(keyRecord);

    if (isExpired(keyRecord)) {
        return sendAuthError(req, res, 401, 'authentication_error', 'API key has expired');
    }

    if (checkQuota(keyRecord)) {
        return sendAuthError(req, res, 429, 'rate_limit_error', 'API key spending limit exceeded');
    }

    req._apiKeyId = keyRecord.id;
    next();
}

export function registerCoreMiddleware(app) {
    // Middleware
    app.use(cors());
    app.use(express.json({ limit: REQUEST_BODY_LIMIT }));

    // Trust proxy headers (for X-Forwarded-For behind reverse proxies)
    app.set('trust proxy', true);

    // Access logging middleware - record client IP for all API requests
    app.use('/v1', (req, res, next) => {
        const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
        req._clientIp = clientIp;
        if (req.method === 'POST') {
            logger.info(`[Access] ${req.method} ${req.path} from ${clientIp} model=${req.body?.model || '-'}`);
        }
        next();
    });

    // API Key authentication for /v1/* endpoints (shared apiKeyAuth middleware)
    app.use('/v1', apiKeyAuth);

    // Request body dump switch (diagnostics, default OFF — zero overhead when unset).
    // Enable with ANTIGRAVITY_DUMP_REQUEST_BODY=1 to write each /v1/messages body
    // to /tmp/agy-dump/<timestamp>-<seq>-<model>.json for upstream 429 debugging.
    // Dumps contain unredacted prompts and tool data; enable only for local diagnostics.
    const DUMP_REQUEST_BODY = process.env.ANTIGRAVITY_DUMP_REQUEST_BODY === '1';
    if (DUMP_REQUEST_BODY) {
        let dumpSeq = 0;
        const dumpDir = '/tmp/agy-dump';
        fs.mkdirSync(dumpDir, { recursive: true, mode: 0o700 });
        const dumpStat = fs.lstatSync(dumpDir);
        if (!dumpStat.isDirectory() || (process.getuid && dumpStat.uid !== process.getuid())) {
            throw new Error('Request dump directory must be owned by the current user and not be a symlink');
        }
        fs.chmodSync(dumpDir, 0o700);
        for (const entry of fs.readdirSync(dumpDir, { withFileTypes: true })) {
            if (entry.isFile()) fs.chmodSync(`${dumpDir}/${entry.name}`, 0o600);
        }
        logger.warn('[Dump] Unredacted request-body dumps enabled; files contain sensitive prompts and tool data');
        app.use('/v1/messages', (req, res, next) => {
            if (req.method !== 'POST') return next();
            try {
                const seq = String(++dumpSeq).padStart(4, '0');
                const model = String(req.body?.model || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
                const file = `${dumpDir}/${Date.now()}-${seq}-${model}.json`;
                fs.writeFileSync(file, JSON.stringify(req.body, null, 2), { mode: 0o600, flag: 'wx' });
            } catch (err) {
                logger.warn(`[Dump] Failed to dump request body: ${err.message}`);
            }
            next();
        });
    }

    // Setup usage statistics middleware
    usageStats.setupMiddleware(app);

    // Initialize usage log module
    usageLog.init();

    /**
     * Silent handler for Claude Code CLI root POST requests
     * Claude Code sends heartbeat/event requests to POST / which we don't need
     * Using app.use instead of app.post for earlier middleware interception
     */
    app.use((req, res, next) => {
        // Handle Claude Code event logging requests silently
        if (req.method === 'POST' && req.path === '/api/event_logging/batch') {
            return res.status(200).json({ status: 'ok' });
        }
        // Handle Claude Code root POST requests silently
        if (req.method === 'POST' && req.path === '/') {
            return res.status(200).json({ status: 'ok' });
        }
        next();
    });
}
