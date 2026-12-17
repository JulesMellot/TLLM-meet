'use strict';

// Run with node tests/bench/room-broadcast.js. Measures signalling only, without audio/video.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');
const Room = require('../../app/src/Room');

async function run() {
    const people = 30;
    const count = 1000;
    const io = new Server(0, { transports: ['websocket'], connectionStateRecovery: {} });
    const clients = [];
    const timeout = setTimeout(() => {
        console.error('Timed out waiting for all deliveries');
        process.exit(1);
    }, 30000);
    try {
        await once(io.httpServer, 'listening');
        const url = 'http://127.0.0.1:' + io.httpServer.address().port;
        const room = Object.create(Room.prototype);
        room.io = io;
        room.peers = new Map();
        const received = Array(people).fill(0);
        const done = Array.from({ length: people }, (_, i) => {
            const client = connect(url, { transports: ['websocket'], reconnection: false });
            clients.push(client);
            client.on('meetingTranscript', ({ number }) => assert.equal(number, received[i]++));
            return once(client, 'finished');
        });
        await Promise.all(clients.map((client) => once(client, 'connect')));
        for (const client of clients) room.peers.set(client.id, {});
        const adapter = io.of('/').adapter;
        const before = adapter.packets.length;
        const start = performance.now();
        for (let number = 0; number < count; number++) {
            room.sendToAll('meetingTranscript', { number, text: 'On passe au point suivant.' });
        }
        const dispatchMs = Math.round(performance.now() - start);
        const stored = adapter.packets.length - before;
        room.sendToAll('finished', true);
        await Promise.all(done);
        for (const n of received) assert.equal(n, count);
        console.log({ people, count, deliveries: people * count, stored, dispatchMs });
    } finally {
        clearTimeout(timeout);
        for (const client of clients) client.disconnect();
        await io.close();
    }
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
