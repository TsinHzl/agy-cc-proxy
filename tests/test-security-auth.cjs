const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const repo = path.resolve(__dirname, '..');
const cwd = process.cwd();
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-security-auth-'));
const dir = path.join(home, '.config', 'antigravity-proxy');
const configFile = path.join(dir, 'config.json');
const accountsFile = path.join(dir, 'accounts.json');
// Isolate before importing ANY project module; never copy the user's configuration.
Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_PATH: path.join(home, '.claude'),
    APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    ANTIGRAVITY_SIGNATURE_STORE: path.join(dir, 'signatures.json'),
    ANTIGRAVITY_CLIENT_VERSION: '1.110.0', FALLBACK_ANTIGRAVITY_VERSION: '1.2.12',
    API_KEY: '', WEBUI_PASSWORD: '', GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    HOST: '0.0.0.0', OAUTH_CALLBACK_PORT: '0'
});
process.chdir(home);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(configFile, JSON.stringify({ apiKey: '', webuiPassword: 'test-admin' }));
fs.writeFileSync(accountsFile, JSON.stringify({ accounts: [], settings: {}, activeIndex: 0 }));
fs.chmodSync(dir, 0o755);
fs.chmodSync(configFile, 0o644);
const parentMode = fs.statSync(path.dirname(dir)).mode & 0o777;
const saved = { fetch: global.fetch, createServer: http.createServer, setInterval, setTimeout };
const timers = new Set(), servers = new Set();
for (const name of ['setInterval', 'setTimeout']) {
    global[name] = (...args) => { const timer = saved[name](...args); timers.add(timer); return timer; };
}
http.createServer = (...args) => { const server = saved.createServer(...args); servers.add(server); return server; };
const signals = new Map(['SIGINT', 'SIGTERM', 'exit'].map(name => [name, process.listeners(name)]));
let onExchange = async () => {}, exchanges = 0, unexpectedNetwork = 0;
global.fetch = async url => {
    const target = String(url);
    let data;
    if (target === 'https://oauth2.googleapis.com/token') {
        exchanges++;
        await onExchange();
        data = { access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 };
    } else if (target === 'https://www.googleapis.com/oauth2/v1/userinfo') data = { email: 'fake@example.invalid' };
    else if (target.endsWith('/v1internal:loadCodeAssist')) data = { cloudaicompanionProject: 'test-project' };
    else { unexpectedNetwork++; throw new Error(`Blocked upstream request: ${target}`); }
    return { ok: true, status: 200, json: async () => data };
};
const load = name => { const [file, query] = name.split('?'); return import(pathToFileURL(path.join(repo, file)).href + (query ? `?${query}` : '')); };
const waitFor = async condition => {
    const deadline = Date.now() + 3000;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('Condition timed out');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};
function request(port, url, cookie = '', body, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: url, agent: false,
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers } }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
                body: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : text }));
        });
        req.on('error', reject);
        req.setTimeout(4000, () => req.destroy(new Error('Request timed out')));
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}
async function main() {
    let passed = 0, failed = 0;
    try {
        const cfg = await load('src/config.js');
        const { logger } = await load('src/utils/logger.js');
        const { sessions } = await load('src/webui/session.js');
        const { createAuthMiddleware } = await load('src/webui/auth.js');
        const { apiKeyAuth } = await load('src/server/middleware.js');
        const { registerAuthRoutes } = await load('src/webui/routes/auth.js');
        const { registerConfigRoutes } = await load('src/webui/routes/config.js');
        const { registerOAuthRoutes } = await load('src/webui/routes/oauth.js');
        const { registerHealthRoutes } = await load('src/server/routes-health.js');
        const { startCallbackServer } = await load('src/auth/oauth.js');
        const { parseError } = await load('src/server/parse-error.js');
        const express = require('express'), app = express(), flows = new Map();
        let initialized = 0, reloads = 0;
        const ctx = { pendingOAuthFlows: flows, packageVersion: 'test',
            ensureInitialized: async () => { initialized++; }, accountManager: {
                reload: async () => { reloads++; }, getStatus: () => ({ total: 1, invalid: 1, summary: 'test' }),
                getAllAccounts: () => [{ email: 'fake@example.invalid', isInvalid: true, invalidReason: 'test' }]
            } };
        app.use(express.json()); app.use('/v1', apiKeyAuth); app.use(createAuthMiddleware());
        app.use(express.static(path.join(repo, 'public')));
        for (const register of [registerAuthRoutes, registerConfigRoutes, registerOAuthRoutes, registerHealthRoutes]) register(app, ctx);
        app.get('/v1/models', (req, res) => res.json({ data: [] }));
        const server = app.listen(0, '127.0.0.1');
        await waitFor(() => server.listening);
        const call = (...args) => request(server.address().port, ...args);
        const login = async () => {
            const response = await call('/api/auth/login', '', { password: 'test-admin' });
            assert.equal(response.status, 200);
            return response.headers['set-cookie'][0].split(';')[0];
        };
        const start = async cookie => {
            const response = await call('/api/auth/url', cookie);
            assert.equal(response.status, 200);
            const callback = [...servers].at(-1);
            await waitFor(() => callback.listening);
            return { state: response.body.state, flow: flows.get(response.body.state), callback };
        };
        const complete = (flow, cookie, callbackInput = '4/test-authorization-code') =>
            call('/api/auth/complete', cookie, { state: flow.state, callbackInput });
        const auto = flow => request(flow.callback.address().port, `/oauth-callback?state=${flow.state}&code=4/test-code`);
        const invalidate = async (kind, cookie, flow) => {
            if (kind === 'logout') assert.equal((await call('/api/auth/logout', cookie, {})).status, 200);
            if (kind === 'password') assert.equal((await call('/api/config/password', cookie, { oldPassword: 'test-admin', newPassword: 'changed-test-password' })).status, 200);
            if (kind === 'session') sessions.get(cookie.split('=')[1]).expiresAt = Date.now() - 1;
            if (kind === 'flow') flow.flow.timestamp = Date.now() - 11 * 60 * 1000;
        };
        async function test(name, fn) {
            let deadline;
            try {
                await Promise.race([fn(), new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Test timed out')), 5000); })]);
                passed++; console.log(`通过 ${name}`);
            } catch (error) { failed++; console.error(`失败 ${name}: ${error.message}`); }
            finally {
                clearTimeout(deadline);
                for (const flow of flows.values()) flow.abortServer();
                flows.clear(); sessions.clear(); onExchange = async () => {}; cfg.config.webuiPassword = 'test-admin';
            }
        }
        const mode = (file, expected) => { if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, expected); };
        await test('配置权限迁移、新建、更新与日志脱敏', async () => {
            const generated = cfg.config.apiKey;
            assert.ok(generated); assert.ok(!JSON.stringify(logger.getHistory()).includes(generated));
            mode(dir, 0o700); mode(configFile, 0o600); mode(path.dirname(dir), parentMode);
            fs.chmodSync(dir, 0o755); fs.chmodSync(configFile, 0o644);
            assert.equal(cfg.saveConfig({ apiKey: 'test-only-api-key' }), true);
            mode(dir, 0o700); mode(configFile, 0o600);
            fs.unlinkSync(configFile);
            const fresh = await load('src/config.js?security-fresh');
            assert.ok(fresh.config.apiKey); mode(configFile, 0o600);
            assert.ok(!JSON.stringify(logger.getHistory()).includes(fresh.config.apiKey));
            assert.equal(cfg.saveConfig({ apiKey: 'test-only-api-key' }), true);
        });
        await test('无密码管理入口关闭，模型 API 仍单独校验 Key', async () => {
            const cookie = await login(); cfg.config.webuiPassword = '';
            for (const url of ['/api/config', '/api/auth/url']) assert.equal((await call(url, cookie)).status, 401);
            assert.equal((await call('/api/auth/complete', cookie, {})).status, 401);
            assert.equal((await call('/api/config/password', '', { newPassword: 'attacker' })).status, 401);
            assert.equal((await call('/login.html')).status, 200);
            assert.equal((await call('/v1/models')).status, 401);
            assert.equal((await call('/v1/models', '', undefined, { 'x-api-key': cfg.config.apiKey })).status, 200);
            assert.equal(flows.size, 0);
        });
        await test('匿名健康检查不初始化、不访问上游，管理员保留详情', async () => {
            const before = initialized, count = exchanges;
            for (const cookie of ['', 'webui_session=invalid']) assert.deepEqual((await call('/health', cookie)).body, { status: 'ok' });
            assert.equal(initialized, before); assert.equal(exchanges, count);
            const health = await call('/health', await login());
            assert.equal(health.body.accounts[0].email, 'fake@example.invalid');
            assert.equal(health.headers['cache-control'], 'no-store'); assert.equal(initialized, before + 1);
        });
        await test('回调只监听回环，错误 state 与缺 code 不终止授权', async () => {
            const callback = startCallbackServer('expected'); callback.promise.catch(() => {});
            const listener = [...servers].at(-1); await waitFor(() => listener.listening);
            assert.equal(listener.address().address, '127.0.0.1');
            const attack = encodeURIComponent('<img src=x onerror=alert(1)>');
            for (const query of [`state=wrong&error=${attack}`, 'state=expected']) {
                assert.equal((await request(listener.address().port, `/oauth-callback?${query}`)).status, 400);
                assert.equal(listener.listening, true);
            }
            const response = await request(listener.address().port, `/oauth-callback?state=expected&error=${attack}`);
            assert.match(response.headers['content-type'], /^text\/plain/); assert.ok(!response.body.includes('<img'));
            await assert.rejects(callback.promise, /OAuth/);
        });
        await test('立即中止回调会拒绝 promise 且不留下监听器', async () => {
            const callback = startCallbackServer('abort'); const rejection = assert.rejects(callback.promise, /aborted/);
            const listener = [...servers].at(-1); callback.abort(); await rejection;
            await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(listener.listening, false);
        });
        await test('手工完成绑定同一会话及 URL state，成功只添加一次', async () => {
            const owner = await login(), other = await login(), flow = await start(owner), before = reloads, count = exchanges;
            assert.equal((await complete(flow, other)).status, 403);
            for (const suffix of ['', '&state=wrong']) assert.equal((await complete(flow, owner, `http://localhost/oauth-callback?code=test-code${suffix}`)).status, 400);
            assert.equal(exchanges, count);
            assert.equal((await complete(flow, owner)).status, 200);
            assert.equal(reloads, before + 1); assert.equal(exchanges, count + 1); assert.equal(flows.has(flow.state), false);
            assert.equal((await complete(flow, owner)).status, 400);
            assert.equal(JSON.parse(fs.readFileSync(accountsFile, 'utf8')).accounts[0].email, 'fake@example.invalid');
        });
        for (const delivery of ['manual', 'auto']) for (const kind of ['logout', 'password', 'session', 'flow']) {
            await test(`${delivery} 在 ${kind} 失效后不能交换 token`, async () => {
                const cookie = await login(), flow = await start(cookie), before = reloads, count = exchanges;
                await invalidate(kind, cookie, flow);
                if (delivery === 'manual') assert.ok([401, 409].includes((await complete(flow, cookie)).status));
                else { await auto(flow); await waitFor(() => !flows.has(flow.state)); }
                assert.equal(exchanges, count); assert.equal(reloads, before);
            });
            await test(`${delivery} 在 token 交换期间 ${kind} 失效后不能落盘`, async () => {
                const cookie = await login(), flow = await start(cookie), before = reloads;
                const accounts = fs.readFileSync(accountsFile, 'utf8');
                onExchange = () => invalidate(kind, cookie, flow);
                if (delivery === 'manual') assert.equal((await complete(flow, cookie)).status, 500);
                else { await auto(flow); await waitFor(() => !flows.has(flow.state)); }
                assert.equal(reloads, before); assert.equal(fs.readFileSync(accountsFile, 'utf8'), accounts);
            });
        }
        await test('自动回调与手工请求并发时只认领一次', async () => {
            const cookie = await login(), flow = await start(cookie), before = reloads, count = exchanges;
            onExchange = async () => { assert.equal((await complete(flow, cookie)).status, 409); };
            await auto(flow); await waitFor(() => !flows.has(flow.state));
            assert.equal(reloads, before + 1); assert.equal(exchanges, count + 1);
        });
        await test('错误不泄露邮箱或上游正文，429/503 与配额窗口保持兼容', () => {
            for (const [prefix, status] of [['unknown', 500], ['INVALID_ARGUMENT', 400], ['PERMISSION_DENIED', 403], ['UNAUTHENTICATED', 401], ['All endpoints failed', 503]]) {
                const result = parseError(new Error(`${prefix}: fake@example.invalid private-upstream-body`));
                assert.equal(result.statusCode, status); assert.doesNotMatch(result.errorMessage, /example\.invalid|private-upstream-body/);
            }
            const result = parseError(new Error('QUOTA_EXHAUSTED: Rate limited on gemini-3.8-flash-tiered. Quota will reset after 15h0m0s.'));
            assert.equal(result.statusCode, 429); assert.equal(result.retryAfterMs, 300000);
            assert.match(result.errorMessage, /gemini-3\.8-flash-tiered/); assert.match(result.errorMessage, /15h0m0s/);
            assert.doesNotMatch(parseError(new Error('429 {"model":"fake@example.invalid"}')).errorMessage, /example\.invalid/);
        });
        assert.equal(unexpectedNetwork, 0);
        console.log(`结果 ${passed} 通过，${failed} 失败；Windows 不验证 POSIX 权限或 ACL。`);
        process.exitCode = failed ? 1 : 0;
    } finally {
        for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
        await Promise.all([...servers].map(server => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); })));
        for (const [name, original] of signals) for (const listener of process.listeners(name)) if (!original.includes(listener)) process.removeListener(name, listener);
        Object.assign(global, { fetch: saved.fetch, setInterval: saved.setInterval, setTimeout: saved.setTimeout });
        http.createServer = saved.createServer;
        process.chdir(cwd); fs.rmSync(home, { recursive: true, force: true });
    }
}
main().catch(error => { console.error('失败 安全测试异常:', error); process.exitCode = 1; });
