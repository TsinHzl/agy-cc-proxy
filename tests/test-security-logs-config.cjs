#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

if (process.argv[2] !== '--isolated') {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-security-')));
    try {
        const result = spawnSync(process.execPath, [__filename, '--isolated'], {
            cwd: home, stdio: 'inherit', timeout: 30000,
            env: {
                PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '',
                HOME: home, USERPROFILE: home, CLAUDE_CONFIG_PATH: path.join(home, '.claude'),
                API_KEY: 'fake-security-api-key',
                ANTIGRAVITY_SIGNATURE_STORE: path.join(home, 'signatures.json'),
                FALLBACK_ANTIGRAVITY_VERSION: '1.2.12', ANTIGRAVITY_CLIENT_VERSION: '1.110.0'
            }
        });
        if (result.error) throw result.error;
        process.exitCode = result.status === 0 ? 0 : 1;
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
} else {
    main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
}

async function main() {
    assert.equal(os.homedir(), process.env.HOME);
    assert.equal(process.cwd(), process.env.HOME);
    assert.ok(path.basename(os.homedir()).startsWith('agy-security-'));
    assert.equal(process.env.CLAUDE_CONFIG_PATH, path.join(os.homedir(), '.claude'));
    let networkAttempts = 0;
    const denyNetwork = () => { networkAttempts++; throw new Error('Network forbidden in security tests'); };
    require('node:net').Socket.prototype.connect = denyNetwork;
    require('node:tls').connect = denyNetwork;
    for (const mod of ['node:http', 'node:https']) {
        require(mod).request = denyNetwork;
        require(mod).get = denyNetwork;
    }
    global.fetch = denyNetwork;
    const dataDir = path.join(os.homedir(), '.config', 'antigravity-proxy');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ apiKey: process.env.API_KEY }), { mode: 0o600 });
    const load = file => import(pathToFileURL(path.join(__dirname, '..', file)).href);
    const utils = await load('src/utils/claude-config.js');
    const { registerClaudeRoutes } = await load('src/webui/routes/claude.js');
    const { logger } = await load('src/utils/logger.js');
    const logs = [];
    logger.on('log', entry => logs.push(entry.message));
    logger.setDebug(true);
    const routes = new Map();
    registerClaudeRoutes(Object.fromEntries(['get', 'post', 'delete'].map(method =>
        [method, (url, handler) => routes.set(`${method} ${url}`, handler)])), {});
    const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
    const call = async (method, suffix, body, params = {}) => {
        const res = response();
        await routes.get(`${method} /api/claude/${suffix}`)({ body, params }, res);
        assert.ok(!JSON.stringify(res.body).includes('PRIVATE_CONFIG_MARKER'));
        if (res.body.config) assert.deepEqual(Object.keys(res.body.config), ['env']);
        return res;
    };
    const configPath = utils.getClaudeConfigPath();
    const original = {
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'PRIVATE_CONFIG_MARKER' }] }] },
        permissions: { allow: ['Read(PRIVATE_CONFIG_MARKER)'] }, privateSetting: 'PRIVATE_CONFIG_MARKER',
        env: { NODE_OPTIONS: '--require PRIVATE_CONFIG_MARKER', CUSTOM_SECRET: 'PRIVATE_CONFIG_MARKER', ANTHROPIC_MODEL: 'old-model' }
    };
    const seed = () => {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify(original));
        fs.chmodSync(path.dirname(configPath), 0o755);
        fs.chmodSync(configPath, 0o644);
    };
    const mode = (file, expected) => {
        if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, expected, file);
    };
    const preserved = async () => {
        const disk = await utils.readClaudeConfig();
        for (const key of ['hooks', 'permissions', 'privateSetting']) assert.deepEqual(disk[key], original[key]);
        for (const key of ['NODE_OPTIONS', 'CUSTOM_SECRET']) assert.equal(disk.env[key], original.env[key]);
        mode(configPath, 0o600); mode(path.dirname(configPath), 0o700);
    };
    await utils.updateClaudeConfig({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345' } });
    mode(configPath, 0o600); mode(path.dirname(configPath), 0o700);
    seed();
    assert.equal((await call('get', 'config')).body.config.env.ANTHROPIC_MODEL, 'old-model');
    const badEnvs = [null, [], 'bad', { NODE_OPTIONS: '--require evil' }, { hooks: {} }, { ANTHROPIC_MODEL: {} },
        { ANTHROPIC_AUTH_TOKEN: 7 }, { ANTHROPIC_BASE_URL: '' }, { ANTHROPIC_BASE_URL: 'file:///tmp/a' },
        { ANTHROPIC_BASE_URL: 'https://user:password@example.test' }, { ENABLE_EXPERIMENTAL_MCP_CLI: 'yes' },
        { ENABLE_EXPERIMENTAL_MCP_CLI: true }, ...['__proto__', 'constructor', 'prototype'].map(key => JSON.parse(`{"${key}":{}}`))];
    const badConfigs = [null, [], 'bad', {}, { hooks: {} }, { permissions: {} }, { env: {}, extra: true },
        ...['__proto__', 'constructor', 'prototype'].map(key => JSON.parse(`{"env":{},"${key}":{}}`)),
        ...badEnvs.map(env => ({ env }))];
    const before = fs.readFileSync(configPath, 'utf8');
    for (const body of badConfigs) {
        assert.equal((await call('post', 'config', body)).statusCode, 400);
        await assert.rejects(utils.updateClaudeConfig(body), { status: 400 });
        await assert.rejects(utils.replaceClaudeConfig(body), { status: 400 });
        assert.equal(fs.readFileSync(configPath, 'utf8'), before);
    }
    const env = {
        ANTHROPIC_BASE_URL: 'https://example.test/proxy', ANTHROPIC_AUTH_TOKEN: 'fake-cli-token',
        ANTHROPIC_MODEL: 'custom/model:experimental[1m]', CLAUDE_CODE_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus-custom', ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet-custom',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku-custom', ENABLE_EXPERIMENTAL_MCP_CLI: 'false'
    };
    assert.deepEqual((await call('post', 'config', { env })).body.config, { env });
    await preserved();
    for (const [suffix, body] of [['mode', { mode: 'paid', env: {} }], ['config/restore', { hooks: {} }]]) {
        assert.equal((await call('post', suffix, body)).statusCode, 400);
    }
    for (const target of ['proxy', 'paid']) {
        const res = await call('post', 'mode', { mode: target });
        assert.equal(res.statusCode, 200); await preserved();
        assert.equal((await call('get', 'mode')).body.mode, target);
        if (target === 'paid') assert.deepEqual(res.body.config, { env: {} });
    }
    await call('post', 'config', { env });
    assert.deepEqual((await call('post', 'config/restore')).body.config, { env: {} });
    await preserved();
    const presetsPath = utils.getPresetsPath();
    for (const config of badEnvs) {
        assert.equal((await call('post', 'presets', { name: 'bad', config })).statusCode, 400);
        await assert.rejects(utils.savePreset('bad', config), { status: 400 });
    }
    assert.equal(fs.existsSync(presetsPath), false);
    assert.equal((await call('post', 'presets', { name: 'bad', config: env, hooks: {} })).statusCode, 400);
    assert.equal((await call('get', 'presets')).statusCode, 200);
    mode(presetsPath, 0o600); mode(path.dirname(presetsPath), 0o700);
    fs.chmodSync(presetsPath, 0o644); fs.chmodSync(path.dirname(presetsPath), 0o755);
    const saved = await call('post', 'presets', { name: 'safe', config: env });
    assert.equal(saved.statusCode, 200); mode(presetsPath, 0o600); mode(path.dirname(presetsPath), 0o700);
    const selected = saved.body.presets.find(p => p.name === 'safe');
    assert.deepEqual(selected, { name: 'safe', config: env });
    assert.deepEqual((await call('post', 'config', { env: { ...selected.config } })).body.config, { env });
    await preserved();
    fs.chmodSync(presetsPath, 0o644);
    assert.equal((await call('delete', 'presets/:name', undefined, { name: 'safe' })).statusCode, 200);
    mode(presetsPath, 0o600);
    fs.writeFileSync(presetsPath, JSON.stringify([{ name: 'legacy', config: { NODE_OPTIONS: 'PRIVATE_CONFIG_MARKER' } }]));
    assert.equal((await call('get', 'presets')).statusCode, 400);

    const { convertAnthropicToGoogle } = await load('src/format/request-converter.js');
    const markers = ['SYSTEM_SECRET_MARKER', 'USER_SECRET_MARKER', 'TOOL_SECRET_MARKER', 'ARGS_SECRET_MARKER', 'PROXY_SECRET_MARKER'];
    for (const blocks of [false, true]) {
        const system = `<system-reminder>compaction ${markers[0]}`;
        const result = convertAnthropicToGoogle({ model: 'claude-sonnet-4-6',
            system: blocks ? [{ type: 'text', text: system }] : system,
            messages: [{ role: 'user', content: blocks ? [{ type: 'text', text: markers[1] }] : markers[1] }],
            tools: [{ name: 'private_tool', description: markers[2], input_schema: { type: 'object', properties: {} } }]
        });
        assert.ok(JSON.stringify(result).includes(markers[1]));
    }
    const { streamSSEResponse } = await load('src/cloudcode/sse-streamer.js');
    const payload = { candidates: [{ content: { parts: [{ functionCall: { name: 'private_tool', args: { secret: markers[3] } } }] }, finishReason: 'STOP' }] };
    const body = new Response(`data: ${JSON.stringify(payload)}\n\n`).body;
    const events = [];
    for await (const event of streamSSEResponse({ body }, 'claude-sonnet-4-6')) events.push(event);
    assert.ok(events.some(event => event.delta?.partial_json?.includes(markers[3])));
    process.env.http_proxy = `http://test-user:${markers[4]}@127.0.0.1:9`;
    const { initProxy } = await load('src/utils/proxy.js');
    process.env.http_proxy = `${markers[4]}:invalid`;
    initProxy();
    const logText = logs.join('\n');
    for (const marker of [...markers, 'test-user', 'PRIVATE_CONFIG_MARKER']) assert.ok(!logText.includes(marker), marker);
    assert.ok(logText.includes('systemLen=') && logText.includes('fcArgsLen'));

    const { registerCoreMiddleware, apiKeyAuth } = await load('src/server/middleware.js');
    const dumpDir = path.join(os.homedir(), 'dumps');
    const fsMethods = ['mkdirSync', 'lstatSync', 'chmodSync', 'readdirSync', 'writeFileSync'];
    const originals = Object.fromEntries(fsMethods.map(name => [name, fs[name]]));
    for (const name of fsMethods) fs[name] = (file, ...args) => originals[name](
        typeof file === 'string' && (file === '/tmp/agy-dump' || file.startsWith('/tmp/agy-dump/'))
            ? dumpDir + file.slice('/tmp/agy-dump'.length) : file, ...args);
    try {
        const register = enabled => {
            if (enabled) process.env.ANTIGRAVITY_DUMP_REQUEST_BODY = '1';
            else delete process.env.ANTIGRAVITY_DUMP_REQUEST_BODY;
            const layers = [];
            registerCoreMiddleware({ use: (...args) => layers.push(args), set() {} });
            return layers;
        };
        const dispatch = (layers, key, enabled) => {
            const authIndex = layers.findIndex(layer => layer[1] === apiKeyAuth);
            const chain = layers.slice(0, authIndex + (enabled ? 2 : 1))
                .filter(layer => layer[0] === '/v1' || layer[0] === '/v1/messages');
            const req = { method: 'POST', path: '/messages', originalUrl: '/v1/messages', ip: '127.0.0.1',
                headers: key ? { 'x-api-key': key } : {}, body: { model: 'test-model', prompt: 'DUMP_SECRET_MARKER' } };
            const res = response();
            let i = 0;
            const next = () => { if (chain[i]) chain[i++][1](req, res, next); };
            next(); return res;
        };
        dispatch(register(false), process.env.API_KEY, false);
        assert.equal(fs.existsSync(dumpDir), false);
        fs.mkdirSync(dumpDir); fs.chmodSync(dumpDir, 0o755);
        const oldDump = path.join(dumpDir, 'old.json');
        fs.writeFileSync(oldDump, '{}'); fs.chmodSync(oldDump, 0o644);
        const layers = register(true);
        mode(dumpDir, 0o700); mode(oldDump, 0o600);
        assert.equal(dispatch(layers, undefined, true).statusCode, 401);
        assert.equal(dispatch(layers, 'wrong-key', true).statusCode, 401);
        assert.deepEqual(fs.readdirSync(dumpDir), ['old.json']);
        assert.equal(dispatch(layers, process.env.API_KEY, true).statusCode, 200);
        const fresh = fs.readdirSync(dumpDir).filter(name => name !== 'old.json');
        assert.equal(fresh.length, 1);
        mode(path.join(dumpDir, fresh[0]), 0o600);
        assert.ok(fs.readFileSync(path.join(dumpDir, fresh[0]), 'utf8').includes('DUMP_SECRET_MARKER'));
        assert.ok(!logs.join('\n').includes('DUMP_SECRET_MARKER'));
    } finally {
        Object.assign(fs, originals);
    }
    assert.equal(networkAttempts, 0);
    console.log('PASS: isolated configuration, routes, private permissions, logging and authenticated dumps');
}
