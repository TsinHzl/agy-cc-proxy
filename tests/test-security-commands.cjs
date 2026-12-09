const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { pathToFileURL } = require('url');
const { syncBuiltinESMExports } = require('module');

const root = path.resolve(__dirname, '..');
const load = file => import(pathToFileURL(path.join(root, file)).href);

async function testCli(test, calls, exits) {
    Object.defineProperty(process, 'platform', { value: test.platform });
    const pidFile = path.join(process.env.HOME, '.config', 'antigravity-proxy', 'server.pid');
    const read = fs.readFileSync;
    let probes = 0;
    fs.existsSync = file => { probes++; return file === pidFile; };
    fs.readFileSync = (file, ...args) => file === pidFile ? String(process.pid) : read(file, ...args);
    process.kill = (pid, signal) => { assert.equal(pid, process.pid); assert.equal(signal, 0); };
    cp.execFile = (...args) => { calls.push(['execFile', ...args]); args[2](null); };
    process.argv = [process.execPath, path.join(root, 'bin/cli.js'), 'ui'];
    syncBuiltinESMExports();
    await load('bin/cli.js');
    await new Promise(setImmediate);
    if (test.valid) {
        assert.deepEqual(exits, []);
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], 'execFile');
        const commands = { darwin: 'open', linux: 'xdg-open', win32: 'rundll32.exe' };
        const url = `http://localhost:${Number(test.port ?? 12345)}/`;
        assert.equal(calls[0][1], commands[test.platform]);
        assert.deepEqual(calls[0][2], test.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]);
        assert.equal(calls[0].length, 4);
        assert.equal(typeof calls[0][3], 'function');
    } else {
        assert.deepEqual(calls, []);
        assert.deepEqual(exits, [1]);
        assert.equal(probes, 0);
    }
}

async function testVersion(test, calls) {
    os.platform = () => 'win32';
    const parts = test.location === 'LOCALAPPDATA' ? ['Programs', 'Antigravity'] : ['Antigravity'];
    const exe = path.join(process.env[test.location], ...parts, 'Antigravity.exe');
    fs.existsSync = file => file === exe;
    cp.execFileSync = (...args) => { calls.push(['execFileSync', ...args]); return '9.8.7.6\r\n'; };
    syncBuiltinESMExports();
    const detector = await load('src/utils/version-detector.js');
    assert.match(detector.generateSmartUserAgent(), /^antigravity\/cli\/9\.8\.7 /);
    assert.equal(calls.length, 1);
    const [method, file, args, options] = calls[0];
    assert.equal(method, 'execFileSync');
    assert.equal(file, 'powershell');
    assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Item -LiteralPath $env:ANTIGRAVITY_VERSION_EXE).VersionInfo.FileVersion']);
    assert.equal(options.env.ANTIGRAVITY_VERSION_EXE, exe);
    assert.equal(options.env.HOME, process.env.HOME);
    assert.equal(options.encoding, 'utf8');
    assert.notEqual(options.shell, true);
}

async function testFrontend(test, calls, exits) {
    const dir = path.join(process.env.HOME, "repo ' $labels [x] & (data)");
    fs.mkdirSync(dir, { recursive: true });
    const runner = path.join(dir, 'test-frontend-all.cjs');
    fs.copyFileSync(path.join(root, 'tests/frontend/test-frontend-all.cjs'), runner);
    cp.execFileSync = (...args) => {
        calls.push(['execFileSync', ...args]);
        if (test.fail && calls.length === 2) {
            throw Object.assign(new Error('fixture failure'), { stdout: 'Results: 1 passed, 1 failed', stderr: '' });
        }
        return 'Results: 2 passed, 0 failed';
    };
    require(runner);
    await new Promise(setImmediate);
    assert.deepEqual(exits, [test.fail ? 1 : 0]);
    const files = ['dashboard', 'logs', 'accounts', 'settings'];
    assert.equal(calls.length, files.length);
    calls.forEach(([method, file, args, options], index) => {
        assert.equal(method, 'execFileSync');
        assert.equal(file, process.execPath);
        assert.deepEqual(args, [path.join(dir, `test-frontend-${files[index]}.cjs`)]);
        assert.equal(options.encoding, 'utf8');
        assert.notEqual(options.shell, true);
    });
}

async function testRelease(test, calls) {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
    const step = workflow.match(/      - name: Update version from release tag\r?\n([\s\S]*?)(?=\r?\n      - name:)/);
    assert.ok(step, 'release version step missing');
    assert.match(step[1], /        env:\r?\n          RELEASE_TAG: \$\{\{ github\.event\.release\.tag_name \}\}/);
    const block = step[1].match(/node --input-type=module <<'NODE'\r?\n([\s\S]*?)          NODE(?:\r?\n|$)/);
    assert.ok(block, 'release validation script missing');
    cp.execFileSync = (...args) => { calls.push(['execFileSync', ...args]); };
    syncBuiltinESMExports();
    const script = block[1].replace(/^          /gm, '');
    const run = () => import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'));
    if (test.valid) {
        await run();
        assert.deepEqual(calls, [['execFileSync', 'npm',
            ['version', test.tag, '--no-git-tag-version', '--allow-same-version'], { stdio: 'inherit' }]]);
    } else {
        await assert.rejects(run, /Invalid release tag/);
        assert.deepEqual(calls, []);
    }
}

async function child(test) {
    const calls = [];
    const exits = [];
    process.exit = code => exits.push(code);
    for (const method of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
        cp[method] = (...args) => {
            calls.push([method, ...args]);
            throw new Error(`Unexpected subprocess: ${method}`);
        };
    }
    switch (test.kind) {
        case 'cli': return testCli(test, calls, exits);
        case 'version': return testVersion(test, calls);
        case 'frontend': return testFrontend(test, calls, exits);
        case 'release': return testRelease(test, calls);
        default: assert.fail('unknown test case');
    }
}

function parent() {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-command-test-')));
    try {
        const env = {
            HOME: home, USERPROFILE: home, CLAUDE_CONFIG_PATH: path.join(home, '.claude'),
            LOCALAPPDATA: path.join(home, "Local ' [x] $data & (test)"),
            ProgramFiles: path.join(home, "Programs ' [x] $data & (test)")
        };
        for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
            if (process.env[key] !== undefined) env[key] = process.env[key];
        }
        const cases = [
            ...['darwin', 'linux', 'win32'].flatMap(platform =>
                [undefined, '1', '65535', '08080'].map(port => ({ kind: 'cli', platform, port, valid: true }))),
            ...['', '0', '65536', '-1', '1.5', '1e3', ' 8080', '8080\n', '8080;', '8080&', '8080$']
                .map(port => ({ kind: 'cli', platform: 'linux', port, valid: false })),
            ...['LOCALAPPDATA', 'ProgramFiles'].map(location => ({ kind: 'version', location })),
            { kind: 'frontend', fail: false }, { kind: 'frontend', fail: true },
            ...['1.2.3', 'v1.2.3', 'v1.2.3-rc.1+build.007', '1.2.3-0', '1.2.3-01a', '1.2.3+001']
                .map(tag => ({ kind: 'release', tag, valid: true })),
            ...['', 'latest', 'patch', '01.2.3', '1.2.3-01', '1.2.3-', '1.2.3+',
                '1.2.3+one..two', '1.2.3\n', '1.2.3;', '1.2.3$', '--help']
                .map(tag => ({ kind: 'release', tag, valid: false }))
        ];
        let failed = 0;
        for (const test of cases) {
            const childEnv = { ...env };
            if (test.port !== undefined) childEnv.PORT = test.port;
            if (test.tag !== undefined) childEnv.RELEASE_TAG = test.tag;
            const result = cp.spawnSync(process.execPath, [__filename, '--child', JSON.stringify(test)], {
                env: childEnv, encoding: 'utf8', timeout: 10000, cwd: home
            });
            if (result.error || result.status !== 0) {
                failed++;
                console.error(JSON.stringify(test), result.error || result.stderr || result.stdout);
            }
        }
        assert.equal(failed, 0, `${failed}/${cases.length} command boundary tests failed`);
        console.log(`Passed ${cases.length} command boundary tests`);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
}

if (process.argv[2] === '--child') {
    child(JSON.parse(process.argv[3])).catch(error => { console.error(error); process.exitCode = 1; });
} else {
    parent();
}
