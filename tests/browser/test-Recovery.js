'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '../..');
const PORT = 4500 + Math.floor(Math.random() * 500);
const BASE = 'https://localhost:' + PORT;

// Only the test process can stop one of its own media workers. No test hooks in the server.
const launch = `
    require('mediasoup').observer.on('newworker', (worker) => {
        process.send(worker.pid);
        process.once('message', (pid) => {
            if (worker.pid === pid && !worker.closed) process.kill(pid, 'SIGKILL');
        });
    });
    require('./app/src/Server');
`;

describe('Meeting recovery with live media (browser)', function () {
    this.timeout(60000);
    let server, dataDir, browser, host, guest, otherRoom;
    const workers = [];
    const errors = [];
    const identity = (page) =>
        page.evaluate(async () => ({
            session: (await rc.socket.request('getRoomInfo')).sessionId,
            socket: rc.socket.id,
            transport: rc.producerTransport.id,
        }));
    async function playing(page, oldTransport) {
        await page.waitForFunction(
            (old) =>
                rc?.producerTransport &&
                rc.producerTransport.id !== old &&
                rc.consumerTransport?.connectionState === 'connected',
            oldTransport,
            { timeout: 15000 }
        );
        let first, media;
        for (let i = 0; i < 80; i++) {
            media = await page.evaluate(async () => {
                const stats = [...(await rc.consumerTransport.getStats()).values()].filter(
                    (s) => s.type === 'inbound-rtp'
                );
                return {
                    video: stats.reduce((total, s) => total + (s.framesDecoded || 0), 0),
                    audio: stats.filter((s) => s.kind === 'audio').reduce((total, s) => total + s.packetsReceived, 0),
                };
            });
            first ??= media;
            if (media.video > first.video + 2 && (page !== guest || media.audio > first.audio + 2)) return;
            await wait(100);
        }
        assert.fail('Media stalled: ' + JSON.stringify({ first, media }));
    }
    async function join(room, name, admin = false) {
        const page = await browser.newPage({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
        page.on('pageerror', (err) => errors.push(err.message));
        if (admin) {
            const response = await page.request.post(BASE + '/login', {
                data: { username: 'admin', password: 'Test-Recovery' },
            });
            assert.equal(response.status(), 200);
        }
        await page.goto(
            BASE + '/join/?room=' + room + '&name=' + name + '&audio=' + Number(admin) + '&video=1&notify=0'
        );
        await page.waitForFunction(
            () => window.tllmRoom?.started && rc.producerTransport?.connectionState === 'connected'
        );
        return page;
    }

    before(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tllm-recovery-'));
        server = spawn(process.execPath, ['-e', launch], {
            cwd: ROOT,
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            env: {
                ...process.env,
                SERVER_LISTEN_PORT: String(PORT),
                SFU_NUM_WORKERS: '2',
                SFU_SERVER: 'true',
                SFU_ANNOUNCED_IP: '127.0.0.1',
                JWT_SECRET: crypto.randomBytes(32).toString('hex'),
                HOST_USERS: 'admin:Test-Recovery:Jules',
                DATA_DIR: dataDir,
            },
        });
        let log = '';
        server.on('message', (pid) => workers.push(pid));
        server.stderr.on('data', (data) => (log += data));
        browser = await chromium.launch({
            args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
        });
        for (let i = 0; i < 80; i++) {
            if (
                await fetch(BASE.replace('https:', 'http:') + '/healthz').then(
                    (r) => r.ok,
                    () => false
                )
            )
                break;
            if (i === 79 || server.exitCode !== null) assert.fail('Server did not start: ' + log);
            await wait(250);
        }
        host = await join('recovery', 'Jules', true);
        guest = await join('recovery', 'Camille');
        await Promise.all([playing(host), playing(guest)]);
        if (workers.length > 1) otherRoom = await join('other', 'Jules', true);
    });

    after(async () => {
        await browser?.close();
        if (server?.exitCode === null) {
            const closed = new Promise((resolve) => server.once('close', resolve));
            server.kill('SIGTERM');
            await closed;
        }
        if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('survives a second cut while the first resume acknowledgement is outstanding', async () => {
        const before = await identity(guest);
        await guest.evaluate(() => {
            const request = rc.socket.request;
            rc.socket.request = function (type, ...args) {
                if (type !== 'resume') return request.call(this, type, ...args);
                this.request = request;
                // Keep the first request outstanding until the next recovery is complete.
                this.io.engine.close();
                return new Promise((_, reject) => {
                    window.loseFirstAck = () => reject(new Error('lost ack'));
                });
            };
            rc.socket.io.engine.close();
        });
        await guest.waitForFunction(() => window.loseFirstAck && rc.socket.recovered && rc._isConnected && !rc.cutAt);
        await guest.evaluate(() => {
            window.loseFirstAck();
            delete window.loseFirstAck;
        });
        assert.equal(await guest.evaluate(() => Boolean(rc.rejoining)), false);
        assert.deepEqual(await identity(guest), before);
        await playing(guest);
    });

    it('restores sound and picture in the affected meeting and leaves other workers alone', async () => {
        const before = await identity(host);
        const remote = await identity(guest);
        const other = otherRoom && (await identity(otherRoom));
        const count = workers.length;
        server.send(workers[0]);
        await Promise.all([playing(host, before.transport), playing(guest, remote.transport)]);
        assert.equal(workers.length, count + 1);
        for (const [page, original] of [
            [host, before],
            [guest, remote],
        ]) {
            const now = await identity(page);
            assert.notEqual(now.transport, original.transport);
            assert.equal(now.session, original.session);
            assert.equal(now.socket, original.socket);
        }
        assert.equal(await guest.evaluate(() => rc.peer_info.peer_audio), false);
        assert.equal(await guest.evaluate(() => rc.producerExist(RoomClient.mediaType.audio)), false);
        if (otherRoom) assert.deepEqual(await identity(otherRoom), other);
        assert.deepEqual(errors, []);
    });

    it('restores outgoing sound if the network lost the request to unmute', async () => {
        const before = await identity(host);
        await host.evaluate(async () => {
            const type = RoomClient.mediaType.audio;
            await rc.pauseProducer(type);
            const request = rc.socket.request;
            rc.socket.request = function (event, ...args) {
                if (event !== 'resumeProducer') return request.call(this, event, ...args);
                this.request = request;
                this.io.engine.close();
                return Promise.reject(new Error('lost unmute'));
            };
            await rc.resumeProducer(type);
        });
        await host.waitForFunction(() => rc.socket.recovered && rc._isConnected && !rc.cutAt);
        assert.deepEqual(await identity(host), before);
        await playing(guest);
        assert.deepEqual(errors, []);
    });
});
