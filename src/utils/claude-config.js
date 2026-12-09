/**
 * Claude CLI Configuration Utility
 *
 * Handles reading and writing to the global Claude CLI settings file.
 * Location: ~/.claude/settings.json (Windows: %USERPROFILE%\.claude\settings.json)
 *
 * When running as a system service (e.g. systemd), os.homedir() resolves to the
 * service user's home directory, not the actual user's. Set CLAUDE_CONFIG_PATH to
 * the real user's ~/.claude directory to fix this.
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { logger } from './logger.js';
import { DEFAULT_PRESETS } from '../constants.js';

const PROXY_ENV_KEYS = Object.freeze([
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ENABLE_EXPERIMENTAL_MCP_CLI'
]);

// Shared by config, preset and mode request boundaries; never echo input values.
export function validateClaudeInput(value, allowedKeys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        Object.keys(value).some(key => !allowedKeys.includes(key))) {
        throw Object.assign(new Error('Invalid or unsupported Claude configuration fields'), { status: 400 });
    }
}

function validateProxyEnv(env) {
    validateClaudeInput(env, PROXY_ENV_KEYS);
    for (const [key, value] of Object.entries(env)) {
        if (typeof value !== 'string') {
            throw Object.assign(new Error('Claude environment values must be strings'), { status: 400 });
        }
        if (key === 'ANTHROPIC_BASE_URL') {
            let url;
            try { url = new URL(value); } catch { /* Rejected below without exposing the URL. */ }
            if (!/^https?:\/\//i.test(value) || !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
                throw Object.assign(new Error('ANTHROPIC_BASE_URL must be an HTTP(S) URL without credentials'), { status: 400 });
            }
        }
        if (key === 'ENABLE_EXPERIMENTAL_MCP_CLI' && !['true', 'false'].includes(value)) {
            throw Object.assign(new Error('ENABLE_EXPERIMENTAL_MCP_CLI must be "true" or "false"'), { status: 400 });
        }
    }
    return { ...env };
}

export function getClaudeProxyConfig(config) {
    return { env: Object.fromEntries(PROXY_ENV_KEYS
        .filter(key => Object.prototype.hasOwnProperty.call(config.env || {}, key) && typeof config.env[key] === 'string')
        .map(key => [key, config.env[key]])) };
}

async function writePrivateJson(filePath, value) {
    const dir = path.dirname(path.resolve(filePath));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (dir !== os.homedir() && dir !== path.join(os.homedir(), '.config')) {
        await fs.chmod(dir, 0o700);
    }
    try {
        await fs.chmod(filePath, 0o600);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    await fs.writeFile(filePath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function validatePreset(preset) {
    validateClaudeInput(preset, ['name', 'config']);
    if (typeof preset.name !== 'string' || !preset.name.trim()) {
        throw Object.assign(new Error('Preset name is required'), { status: 400 });
    }
    return { name: preset.name, config: validateProxyEnv(preset.config) };
}

/**
 * Get the path to the global Claude CLI settings file.
 *
 * Resolution order:
 * 1. CLAUDE_CONFIG_PATH env var (path to .claude directory, e.g. /home/user/.claude)
 * 2. Default: os.homedir()/.claude/settings.json
 *
 * @returns {string} Absolute path to settings.json
 */
export function getClaudeConfigPath() {
    const configDir = process.env.CLAUDE_CONFIG_PATH;
    if (configDir) {
        return path.join(configDir, 'settings.json');
    }
    return path.join(os.homedir(), '.claude', 'settings.json');
}

/**
 * Read the global Claude CLI configuration
 * @returns {Promise<Object>} The configuration object or empty object if file missing
 */
export async function readClaudeConfig() {
    const configPath = getClaudeConfigPath();
    try {
        const content = await fs.readFile(configPath, 'utf8');
        if (!content.trim()) return { env: {} };
        return JSON.parse(content);
    } catch (error) {
        if (error.code === 'ENOENT') {
            logger.warn(`[ClaudeConfig] Config file not found at ${configPath}, returning empty default`);
            return { env: {} };
        }
        if (error instanceof SyntaxError) {
            logger.error(`[ClaudeConfig] Invalid JSON in config at ${configPath}. Returning safe default.`);
            return { env: {} };
        }
        logger.error(`[ClaudeConfig] Failed to read config at ${configPath}:`, error.message);
        throw error;
    }
}

/**
 * Update the global Claude CLI configuration
 * Merges only allowlisted proxy environment variables, preserving private settings.
 *
 * @param {Object} updates - Proxy environment updates
 * @returns {Promise<Object>} The updated proxy configuration
 */
export async function updateClaudeConfig(updates) {
    validateClaudeInput(updates, ['env']);
    const env = validateProxyEnv(updates.env);
    const configPath = getClaudeConfigPath();
    const currentConfig = await readClaudeConfig();
    const newConfig = { ...currentConfig, env: { ...currentConfig.env, ...env } };
    try {
        await writePrivateJson(configPath, newConfig);
        logger.info(`[ClaudeConfig] Updated config at ${configPath}`);
        return getClaudeProxyConfig(newConfig);
    } catch (error) {
        logger.error(`[ClaudeConfig] Failed to write config:`, error.message);
        throw error;
    }
}

/**
 * Replace only the managed proxy environment, preserving all other CLI settings.
 *
 * @param {Object} config - The replacement proxy environment
 * @returns {Promise<Object>} The written proxy configuration
 */
export async function replaceClaudeConfig(config) {
    validateClaudeInput(config, ['env']);
    const env = validateProxyEnv(config.env);
    const configPath = getClaudeConfigPath();
    const currentConfig = await readClaudeConfig();
    const newEnv = { ...currentConfig.env };
    for (const key of PROXY_ENV_KEYS) delete newEnv[key];
    Object.assign(newEnv, env);
    const newConfig = { ...currentConfig };
    if (Object.keys(newEnv).length) newConfig.env = newEnv;
    else delete newConfig.env;
    try {
        await writePrivateJson(configPath, newConfig);
        logger.info(`[ClaudeConfig] Replaced proxy config at ${configPath}`);
        return getClaudeProxyConfig(newConfig);
    } catch (error) {
        logger.error(`[ClaudeConfig] Failed to write config:`, error.message);
        throw error;
    }
}

// ==========================================
// Claude CLI Presets
// ==========================================

/**
 * Get the path to the presets file
 * @returns {string} Absolute path to claude-presets.json
 */
export function getPresetsPath() {
    return path.join(os.homedir(), '.config', 'antigravity-proxy', 'claude-presets.json');
}

/**
 * Read all Claude CLI presets
 * Creates the file with default presets if it doesn't exist.
 * @returns {Promise<Array>} Array of preset objects
 */
export async function readPresets() {
    const presetsPath = getPresetsPath();
    try {
        const content = await fs.readFile(presetsPath, 'utf8');
        const presets = content.trim() ? JSON.parse(content) : DEFAULT_PRESETS;
        if (!Array.isArray(presets)) {
            throw Object.assign(new Error('Invalid Claude presets'), { status: 400 });
        }
        return presets.map(validatePreset);
    } catch (error) {
        if (error.code === 'ENOENT') {
            // Create with defaults
            try {
                await writePrivateJson(presetsPath, DEFAULT_PRESETS);
                logger.info(`[ClaudePresets] Created presets file with defaults at ${presetsPath}`);
            } catch (writeError) {
                logger.warn(`[ClaudePresets] Could not create presets file: ${writeError.message}`);
            }
            return DEFAULT_PRESETS;
        }
        if (error instanceof SyntaxError) {
            logger.error(`[ClaudePresets] Invalid JSON in presets at ${presetsPath}. Returning defaults.`);
            return DEFAULT_PRESETS;
        }
        logger.error(`[ClaudePresets] Failed to read presets at ${presetsPath}:`, error.message);
        throw error;
    }
}

/**
 * Save a preset (add or update)
 * @param {string} name - Preset name
 * @param {Object} config - Environment variables to save
 * @returns {Promise<Array>} Updated array of presets
 */
export async function savePreset(name, config) {
    const newPreset = validatePreset({ name, config });
    const presetsPath = getPresetsPath();
    let presets = await readPresets();

    const existingIndex = presets.findIndex(p => p.name === name);

    if (existingIndex >= 0) {
        presets[existingIndex] = newPreset;
        logger.info(`[ClaudePresets] Updated preset: ${name}`);
    } else {
        presets.push(newPreset);
        logger.info(`[ClaudePresets] Created preset: ${name}`);
    }

    try {
        await writePrivateJson(presetsPath, presets);
    } catch (error) {
        logger.error(`[ClaudePresets] Failed to save preset:`, error.message);
        throw error;
    }

    return presets;
}

/**
 * Delete a preset by name
 * @param {string} name - Preset name to delete
 * @returns {Promise<Array>} Updated array of presets
 */
export async function deletePreset(name) {
    const presetsPath = getPresetsPath();
    let presets = await readPresets();

    const originalLength = presets.length;
    presets = presets.filter(p => p.name !== name);

    if (presets.length === originalLength) {
        logger.warn(`[ClaudePresets] Preset not found: ${name}`);
        return presets;
    }

    try {
        await writePrivateJson(presetsPath, presets);
        logger.info(`[ClaudePresets] Deleted preset: ${name}`);
    } catch (error) {
        logger.error(`[ClaudePresets] Failed to delete preset:`, error.message);
        throw error;
    }

    return presets;
}
