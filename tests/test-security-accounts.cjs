'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const repoRoot = path.resolve(__dirname, '..');

async function runChild(strategy, endpoint, stream) {
    const home = process.env.HOME;
    const dir = path.join(home, '.config', 'antigravity-proxy');
    fs.mkdirSync(dir, { recursive: true });
    const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
    const model = 'claude-sonnet-4-6';
    const fallback = 'gemini-3-flash';
    const fixture = (name, extra = {}) => ({
        email: `${name}@example.test`, source: 'manual', apiKey: `test-${name}`,
        projectId: 'test-project', subscription: { tier: 'pro', projectId: 'test-project' }, ...extra
    });
    const accounts = [fixture('outside'), fixture('other'), fixture('allowed'),
        fixture('disabled', { enabled: false }),
        fixture('invalid', { isInvalid: true, verifyUrl: 'https://example.test/verify' })];
    const accountPath = path.join(dir, 'accounts.json');
    const keysPath = path.join(dir, 'api-keys.json');
    writeJson(path.join(dir, 'config.json'), {
        apiKey: 'test-primary', requestThrottlingEnabled: false,
        autoModel: { enabled: true, models: [{ model, priority: 1 }, { model: fallback, priority: 2 }] },
        accountSelection: { strategy, tokenBucket: { initialTokens: 100, maxTokens: 100 } }
    });
    writeJson(accountPath, { accounts, settings: {}, activeIndex: 0 });
    fs.mkdirSync(process.env.CLAUDE_CONFIG_PATH, { recursive: true });
    writeJson(path.join(process.env.CLAUDE_CONFIG_PATH, 'settings.json'), {});
    const bindings = { bound: ['allowed@example.test'], stale: ['deleted@example.test'],
        disabled: ['disabled@example.test'], invalid: ['invalid@example.test'], empty: [] };
    writeJson(keysPath, { version: 1, keys: Object.entries(bindings).map(([id, allowedAccounts]) => ({
        id, name: id, key: `test-${id}`, allowedAccounts
    })) });

    const calls = [];
    global.fetch = async (url, options) => {
        const body = JSON.parse(options.body || '{}');
        calls.push({ url: String(url), token: options.headers.Authorization, model: body.model });
        assert.match(String(url), /\/v1internal:(fetchAvailableModels|streamGenerateContent|generateContent)(?:\?|$)/);
        const data = String(url).includes(':fetchAvailableModels')
            ? { models: { [model]: {}, [fallback]: {} } }
            : { response: { candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } };
        const chunks = [Buffer.from(`data: ${JSON.stringify(data)}\n\n`)];
        return { ok: true, status: 200, json: async () => data, body: { getReader: () => ({
            read: async () => chunks.length ? { done: false, value: chunks.shift() } : { done: true }
        }) } };
    };
    const { default: AccountManager } = await import('../src/account-manager/index.js');
    const { initApiKeysManager } = await import('../src/api-keys/manager.js');
    const { sendMessage, sendMessageStream, sendMessageAuto, sendMessageStreamAuto } = await import('../src/cloudcode/index.js');
    const { registerMessagesRoutes } = await import('../src/server/routes-messages.js');
    const { registerOpenAIRoutes } = await import('../src/server/routes-openai.js');
    const { registerMiscRoutes } = await import('../src/server/routes-misc.js');
    await initApiKeysManager();
    const manager = new AccountManager(accountPath);
    await manager.initialize(strategy);
    const allowed = bindings.bound;
    for (const unrestricted of [null, []]) {
        assert.equal(manager.getAvailableAccounts(null, unrestricted).length, 3);
        assert.ok(manager.selectAccount(model, { allowedEmails: unrestricted }).account);
    }
    for (const emails of [allowed, [...allowed, 'deleted@example.test']]) {
        assert.equal(manager.selectAccount(model, { allowedEmails: emails }).account.email, allowed[0]);
    }
    for (const key of ['stale', 'disabled', 'invalid']) {
        assert.deepEqual(manager.getAvailableAccounts(null, bindings[key]), []);
        assert.deepEqual(manager.selectAccount(model, { allowedEmails: bindings[key] }), { account: null, waitMs: 0 });
        assert.equal(manager.isAllRateLimited(model, bindings[key]), false);
    }
    assert.equal(manager.getStatus().total, 5);

    const request = { model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, stream };
    for (const auto of [false, true]) {
        const filter = { allowedEmails: bindings.stale };
        const invoke = stream
            ? async () => { for await (const event of (auto ? sendMessageStreamAuto(request, manager, filter) : sendMessageStream(request, manager, true, filter))) assert.fail(event.type); }
            : () => auto ? sendMessageAuto(request, manager, filter) : sendMessage(request, manager, true, filter);
        await assert.rejects(invoke, /No accounts available/);
    }
    assert.equal(calls.length, 0);
    const routes = new Map();
    const app = { post: (url, ...handlers) => routes.set(url, handlers.at(-1)),
        get: (url, ...handlers) => routes.set(url, handlers.at(-1)) };
    const ctx = { accountManager: manager, ensureInitialized: async () => {}, fallbackEnabled: true };
    registerMessagesRoutes(app, ctx);
    registerOpenAIRoutes(app, ctx);
    registerMiscRoutes(app, ctx);
    const invoke = async (url, key, chosenModel = model) => {
        const res = { statusCode: 200, headersSent: false, writableEnded: false, chunks: [],
            status(code) { this.statusCode = code; return this; },
            json(value) { this.payload = value; this.writableEnded = true; return this; },
            setHeader() {}, flushHeaders() { this.headersSent = true; },
            write(value) { this.chunks.push(value); }, end() { this.writableEnded = true; } };
        await routes.get(url)({ body: { ...request, model: chosenModel }, _apiKeyId: key,
            get: () => '', destroyed: false }, res);
        return res;
    };
    const success = await invoke(endpoint, 'bound');
    assert.equal(success.statusCode, 200);
    assert.match(JSON.stringify(success.payload ?? success.chunks), /answer/);
    assert.ok(calls[0].url.endsWith(':fetchAvailableModels'));
    assert.ok(calls.every(call => call.token === 'Bearer test-allowed'));
    calls.length = 0;
    const listed = await invoke('/v1/models', 'bound');
    assert.equal(listed.statusCode, 200);
    assert.ok(listed.payload.data.some(entry => entry.id === model));
    assert.deepEqual(calls.map(call => call.token), ['Bearer test-allowed']);
    for (const key of ['stale', 'disabled', 'invalid']) {
        for (const url of [endpoint, '/v1/models']) {
            for (const chosenModel of [model, 'auto']) {
                calls.length = 0;
                const denied = await invoke(url, key, chosenModel);
                assert.equal(denied.statusCode, 503);
                assert.equal(denied.payload.error.type, url === '/v1/chat/completions' ? 'server_error' : 'api_error');
                assert.equal(denied.headersSent, false);
                assert.equal(calls.length, 0);
            }
        }
    }
    for (const key of [null, 'empty']) {
        assert.equal((await invoke(endpoint, key)).statusCode, 200);
    }
    const bound = manager.getAllAccounts().find(account => account.email === allowed[0]);
    const outside = manager.getAllAccounts()[0];
    bound.modelRateLimits[model] = { isRateLimited: true, resetTime: Date.now() + 3600_000, reason: 'QUOTA_EXHAUSTED' };
    assert.equal(manager.isAllRateLimited(model, allowed), true);
    assert.equal(manager.isAllRateLimited(model), false);
    outside.modelRateLimits[fallback] = { isRateLimited: true, resetTime: Date.now() + 60_000 };
    manager.resetAllRateLimits(allowed);
    assert.equal(outside.modelRateLimits[fallback].isRateLimited, true);
    for (const chosenModel of [model, 'auto']) {
        calls.length = 0;
        const result = await invoke(endpoint, 'bound', chosenModel);
        assert.equal(result.statusCode, 200);
        const generated = calls.filter(call => call.model);
        assert.deepEqual(generated.map(call => call.model), [fallback]);
        assert.ok(calls.every(call => call.token === 'Bearer test-allowed'));
    }
    await manager.saveToDisk();
    if (strategy === 'sticky' && endpoint === '/v1/messages' && !stream) {
        await testStorage(dir, accountPath, accounts, keysPath);
    }
    console.log(`通过 ${strategy} ${endpoint} stream=${stream}`);
}
async function testStorage(dir, accountPath, accounts, keysPath) {
    const { saveAccounts } = await import('../src/account-manager/storage.js');
    const { saveApiKeys } = await import('../src/api-keys/storage.js');
    const presets = await import('../src/utils/server-presets.js');
    const fsPromises = require('node:fs/promises');
    const { syncBuiltinESMExports } = require('node:module');
    const { default: AccountManager } = await import('../src/account-manager/index.js');
    const { addAccount } = await import('../src/webui/account-ops.js');
    const mode = file => fs.statSync(file).mode & 0o777;
    const privateFile = file => {
        if (process.platform !== 'win32') assert.equal(mode(file), 0o600, file);
        JSON.parse(fs.readFileSync(file, 'utf8'));
    };
    const manager = new AccountManager(accountPath);
    await manager.initialize('sticky');
    const before = fs.readFileSync(accountPath);
    const denied = Object.assign(new Error('test chmod denied'), { code: 'EACCES' });
    const originalChmod = fsPromises.chmod;
    fsPromises.chmod = async (file, ...args) => {
        if (file === accountPath + '.tmp') throw denied;
        return originalChmod(file, ...args);
    };
    syncBuiltinESMExports();
    try {
        await assert.rejects(() => saveAccounts(accountPath, accounts, {}, 0), error => error === denied);
        await assert.rejects(() => addAccount({
            ...accounts[2], source: 'oauth', refreshToken: 'test-refresh'
        }), error => error === denied);
        manager.selectAccount(null, { allowedEmails: [accounts[2].email] });
        await assert.rejects(() => manager.saveToDisk(), error => error === denied);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(fs.readFileSync(accountPath), before);
    } finally {
        fsPromises.chmod = originalChmod;
        syncBuiltinESMExports();
    }
    await manager.saveToDisk();
    privateFile(accountPath);
    assert.equal(fs.existsSync(accountPath + '.tmp'), false);

    const keyState = { version: 1, keys: [{ id: 'fixture', key: 'test-secret' }] };
    const writers = [[accountPath, file => saveAccounts(file, accounts, {}, 0)],
        [keysPath, file => saveApiKeys(keyState, file)]];
    for (const [file, save] of writers) {
        fs.chmodSync(dir, 0o755);
        fs.chmodSync(file, 0o644);
        fs.writeFileSync(file + '.tmp', 'old temporary data');
        fs.chmodSync(file + '.tmp', 0o666);
        await save(file);
        privateFile(file);
        if (process.platform !== 'win32') assert.equal(mode(dir), 0o700);
        fs.writeFileSync(file + '.tmp', 'old temporary data');
        fs.chmodSync(file + '.tmp', 0o666);
        await save(file);
        privateFile(file);
        assert.equal(fs.existsSync(file + '.tmp'), false);
        fs.unlinkSync(file);
        await save(file);
        privateFile(file);
    }
    for (const parent of [process.env.HOME, path.dirname(dir)]) {
        fs.chmodSync(parent, 0o755);
        for (const [file, save] of writers) {
            const target = path.join(parent, path.basename(file));
            await save(target);
            privateFile(target);
        }
        if (process.platform !== 'win32') assert.equal(mode(parent), 0o755);
    }
    const presetPath = presets.getServerPresetsPath();
    await presets.readServerPresets();
    await presets.saveServerPreset('private', { apiKey: 'test-secret', webuiPassword: 'test-password' });
    for (const action of [
        () => presets.readServerPresets(),
        () => presets.saveServerPreset('private', { apiKey: 'test-secret' }),
        () => presets.updateServerPreset('private', { description: 'updated' }),
        () => presets.deleteServerPreset('private')
    ]) {
        fs.chmodSync(dir, 0o755);
        fs.chmodSync(presetPath, 0o644);
        await action();
        privateFile(presetPath);
        if (process.platform !== 'win32') assert.equal(mode(dir), 0o700);
    }
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(accountPath, 0o644);
    fs.writeFileSync(accountPath + '.tmp', 'old temporary data');
    fs.chmodSync(accountPath + '.tmp', 0o666);
    await new Promise((resolve, reject) => {
        const cli = spawn(process.execPath, [path.join(repoRoot, 'src/cli/accounts.js'), 'clear'], {
            cwd: process.env.HOME, env: { ...process.env, PORT: '0' }, stdio: ['pipe', 'pipe', 'pipe']
        });
        let output = '';
        cli.stdout.on('data', chunk => {
            output += chunk;
            if (output.includes('[y/N]: ') && !cli.stdin.writableEnded) cli.stdin.end('y\n');
        });
        cli.stderr.on('data', chunk => { output += chunk; });
        cli.on('error', reject);
        cli.on('close', code => {
            try { assert.equal(code, 0, output); resolve(); } catch (error) { reject(error); }
        });
    });
    privateFile(accountPath);
    assert.deepEqual(JSON.parse(fs.readFileSync(accountPath, 'utf8')).accounts, []);
    if (process.platform !== 'win32') assert.equal(mode(dir), 0o700);
    assert.equal(fs.existsSync(accountPath + '.tmp'), false);
}

if (process.argv[2] === '--child') {
    runChild(process.argv[3], process.argv[4], process.argv[5] === 'true').then(() => process.exit(0), error => {
        console.error(error);
        process.exit(1);
    });
} else {
    for (const strategy of ['sticky', 'round-robin', 'hybrid']) {
        for (const endpoint of ['/v1/messages', '/v1/chat/completions']) {
            for (const stream of [false, true]) {
                const home = fs.mkdtempSync(path.join(os.tmpdir(), 'security-accounts-'));
                try {
                    execFileSync(process.execPath, [__filename, '--child', strategy, endpoint, String(stream)], {
                        cwd: home, stdio: 'inherit', timeout: 30000, killSignal: 'SIGKILL',
                        env: { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '',
                            HOME: home, USERPROFILE: home, CLAUDE_CONFIG_PATH: path.join(home, '.claude'),
                            ANTIGRAVITY_SIGNATURE_STORE: path.join(home, 'signatures.json'),
                            FALLBACK_ANTIGRAVITY_VERSION: '1.2.12', ANTIGRAVITY_CLIENT_VERSION: '1.110.0',
                            TMPDIR: home, TEMP: home, TMP: home }
                    });
                } finally {
                    fs.rmSync(home, { recursive: true, force: true });
                }
            }
        }
    }
}
