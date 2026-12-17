'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const MediaWorkers = require('../app/src/MediaWorkers');
const Room = require('../app/src/Room');

const log = { error() {} };
function worker() {
    return Object.assign(new EventEmitter(), {
        closed: false,
        appData: {},
        close() {
            this.closed = true;
        },
        crash() {
            this.closed = this.died = true;
            this.emit('died');
        },
    });
}

describe('Media worker recovery', () => {
    it('serves other rooms, retries setup and reuses the failed worker’s slot', async () => {
        let replacement;
        const slots = [];
        const pool = new MediaWorkers({
            log,
            create: async (index) => {
                slots.push(index);
                if (slots.length === 3) throw new Error('Port still in use');
                return worker();
            },
            onLoss: (_, pending) => (replacement = pending),
        });
        await pool.start(2);
        const [first, second] = pool.available;
        first.crash();
        assert.deepEqual(pool.available, [second]);
        assert.equal(pool.next(), second);
        const back = await replacement;
        assert.deepEqual(slots, [0, 1, 0, 0]);
        assert.equal(pool.next(), back);
        assert.equal(pool.next(), second);
        pool.close();
        assert.equal(back.closed, true);
        assert.equal(second.closed, true);
    });

    it('never sends a meeting to a dead worker or respawns one during shutdown', async () => {
        let replacement;
        let starts = 0;
        const pool = new MediaWorkers({
            log,
            create: () => {
                starts++;
                return worker();
            },
            onLoss: (_, pending) => (replacement = pending),
        });
        await pool.start(1);
        pool.next().crash();
        assert.throws(() => pool.next(), /No media worker/);
        pool.close();
        assert.equal(await replacement, null);
        assert.equal(starts, 1);
    });

    function makeRoom() {
        const room = Object.create(Room.prototype);
        return Object.assign(room, {
            id: 'meeting',
            interruptedTransports: new Map([
                ['old', 'still-here'],
                ['other', 'gone'],
            ]),
            peers: new Map([['still-here', {}]]),
            videoTextAnnotations: new Map(),
            videoDrawingAnnotations: new Map(),
            videoDrawingPermissions: new Map(),
            routerSettings: { mediaCodecs: [] },
        });
    }

    it('waits for the replacement router before asking remaining peers to rebuild their media', async () => {
        const room = makeRoom();
        const calls = [];
        room.send = (...args) => calls.push(args);
        const next = worker();
        next.appData.webRtcServer = {};
        let tries = 0;
        next.createRouter = async () => {
            if (++tries === 1) throw new Error('not ready');
            assert.deepEqual(calls, []);
            return { observer: new EventEmitter() };
        };
        room.recoverMedia(Promise.resolve(next));
        await room.ready();
        assert.equal(tries, 2);
        assert.equal(room.webRtcServer, next.appData.webRtcServer);
        assert.deepEqual(calls, [['still-here', 'transportClosed', { transport_id: 'old', workerRestarted: true }]]);
        assert.equal(room.interruptedTransports.size, 0);
    });

    it('does not reopen a meeting that ended while waiting for the replacement', async () => {
        const room = makeRoom();
        const next = worker();
        const pending = room.recoverMedia(Promise.resolve(next));
        await room.close();
        await pending;
        assert.equal(room.worker, undefined);
    });

    it('discards a transport if the router changes during setup', async () => {
        const room = makeRoom();
        const transport = {
            setMaxIncomingBitrate: async () => (room.router = {}),
            close() {
                this.closed = true;
            },
        };
        room.webRtcTransport = { maxIncomingBitrate: 3500000 };
        room.router = { createWebRtcTransport: async () => transport };
        await assert.rejects(room.createWebRtcTransport('still-here'), /router changed/);
        assert.equal(transport.closed, true);
    });
});
