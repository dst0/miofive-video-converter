const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {spawn} = require('node:child_process');
const {once} = require('node:events');

const {parseDiskutilList, resolveExecutable, runCapture, runProcess} = require('../../index');

const LINEAR_TIME_BUDGET_MS = 1000;

function timed(callback) {
    const startedAt = process.hrtime.bigint();
    const result = callback();
    return {result, elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6};
}

test('diskutil parsing stays linear on hostile disk header lines', () => {
    const hostile = '/dev/disk0\t(('.repeat(3000);
    const {elapsedMs} = timed(() => parseDiskutilList(hostile, []));
    assert.ok(elapsedMs < LINEAR_TIME_BUDGET_MS, `disk header parsing took ${elapsedMs}ms`);
});

test('diskutil parsing stays linear on hostile size lines', () => {
    const output = ['/dev/disk4 (external, physical):', `0: GUID_partition_scheme *0${'00'.repeat(8000)}`].join('\n');
    const {elapsedMs} = timed(() => parseDiskutilList(output, []));
    assert.ok(elapsedMs < LINEAR_TIME_BUDGET_MS, `size parsing took ${elapsedMs}ms`);
});

test('diskutil parsing stays linear on hostile partition lines', () => {
    const output = ['/dev/disk4 (external, physical):', `\t0:\t${'\t\t'.repeat(4000)}`].join('\n');
    const {elapsedMs} = timed(() => parseDiskutilList(output, []));
    assert.ok(elapsedMs < LINEAR_TIME_BUDGET_MS, `partition parsing took ${elapsedMs}ms`);
});

test('diskutil parsing keeps names with internal spacing and trailing columns', () => {
    const output = [
        '/dev/disk4 (external, physical):',
        '   0: GUID_partition_scheme                        *32.0 GB    disk4',
        '   2:       Microsoft Basic Data MY  CAM 2                31.9 GB    disk4s2   extra',
    ].join('\n');
    const devices = parseDiskutilList(output, ['MY  CAM 2']);
    assert.deepEqual(devices.map((device) => device.deviceName), ['MY  CAM 2']);
    assert.equal(devices[0].sizeBytes, Math.round(32 * 1024 ** 3));
});

test('process helpers refuse commands that are neither absolute nor a known tool name', async () => {
    for (const command of ['./relative-tool', 'sh', '', 'bin/ffmpeg', `${process.execPath}\0`]) {
        await assert.rejects(() => runCapture(command, ['-version']), /Refusing to run/, `runCapture ${JSON.stringify(command)}`);
        await assert.rejects(() => runProcess(command, ['-version']), /Refusing to run/, `runProcess ${JSON.stringify(command)}`);
    }
    const {stdout} = await runCapture(process.execPath, ['-p', '1+1']);
    assert.equal(stdout.trim(), '2');
});

test('a media tool override must be an absolute executable path', () => {
    const env = {MIOFIVE_FFMPEG_PATH: 'relative/ffmpeg'};
    assert.throws(() => resolveExecutable('ffmpeg', {env}), /must point to an executable file/);
});

test('PATH search results are always absolute or the bare tool name', () => {
    const env = {PATH: ['relative-dir', os.tmpdir()].join(path.delimiter)};
    const resolved = resolveExecutable('ffmpeg', {env, bundled: false, platform: 'linux'});
    assert.ok(resolved === 'ffmpeg' || path.isAbsolute(resolved), resolved);
});

function request({port, requestPath, method = 'GET', body}) {
    return new Promise((resolve, reject) => {
        const clientRequest = http.request({
            hostname: '127.0.0.1', port, path: requestPath, method,
            headers: body ? {'Content-Type': 'application/json'} : {},
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({status: response.statusCode, body: Buffer.concat(chunks).toString()}));
        });
        clientRequest.on('error', reject);
        if (body) clientRequest.write(JSON.stringify(body));
        clientRequest.end();
    });
}

async function startDemoServer() {
    const entry = path.resolve('index.js');
    const program = `const {startServer}=require(${JSON.stringify(entry)});startServer({port:0,host:'127.0.0.1',silent:true}).then(({server,port})=>{process.stdout.write(String(port)+'\\n');process.on('SIGTERM',()=>server.close(()=>process.exit(0)));}).catch(()=>process.exit(1));`;
    const child = spawn(process.execPath, ['-e', program], {
        cwd: path.dirname(entry),
        env: {...process.env, DEMO_MODE: 'true'},
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const port = await new Promise((resolve, reject) => {
        let stdout = '';
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
            const lineEnd = stdout.indexOf('\n');
            if (lineEnd !== -1) resolve(Number(stdout.slice(0, lineEnd)));
        });
        child.once('exit', (code) => reject(new Error(`Demo server exited with ${code}`)));
        child.once('error', reject);
    });
    return {child, port};
}

test('demo mode answers identically for existing and missing paths outside test-data', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'miofive-oracle-'));
    const existingVideo = path.join(directory, 'secret.MP4');
    const missingVideo = path.join(directory, 'missing.MP4');
    await fs.writeFile(existingVideo, 'not really a video');
    const {child, port} = await startDemoServer();
    try {
        const probes = [
            (target) => request({port, requestPath: `/video?path=${encodeURIComponent(target)}`}),
            (target) => request({port, requestPath: '/scan', method: 'POST', body: {folderPath: target, includeDurations: false}}),
            (target) => request({port, requestPath: '/list-directories', method: 'POST', body: {path: target}}),
        ];
        for (const [index, probe] of probes.entries()) {
            const existing = await probe(index === 0 ? existingVideo : directory);
            const missing = await probe(index === 0 ? missingVideo : path.join(directory, 'nope'));
            assert.equal(existing.status, 403, `probe ${index} existing`);
            assert.deepEqual(existing, missing, `probe ${index} must not reveal whether the path exists`);
        }
        const inside = await request({port, requestPath: '/list-directories', method: 'POST', body: {path: path.resolve('test-data')}});
        assert.equal(inside.status, 200);
    } finally {
        child.kill('SIGTERM');
        await once(child, 'exit');
        await fs.rm(directory, {recursive: true, force: true});
    }
});
