'use strict';

require('should');

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('node:events');
const sinon = require('sinon');

const roomClientSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'RoomClient.js'), 'utf8');

describe('test-Reconnect', () => {
    let getReconnectDirectJoinURL;
    let prototype;
    let context;

    before(() => {
        context = vm.createContext({
            window: { location: { origin: 'https://localhost:3010' } },
            isExiting: false,
        });
        vm.runInContext(`${roomClientSource}; globalThis.RoomClientForTest = RoomClient;`, context);
        prototype = context.RoomClientForTest.prototype;
        getReconnectDirectJoinURL = prototype.getReconnectDirectJoinURL;
    });

    it('retries when ICE accepts the credentials but the media path stays down', async () => {
        const clock = sinon.useFakeTimers();
        try {
            Object.assign(context, { setTimeout, clearTimeout });
            const client = Object.create(prototype);
            client.socket = { connected: true, request: async () => ({}) };
            const transport = Object.assign(new EventEmitter(), {
                id: 'one',
                observer: new EventEmitter(),
                connectionState: 'disconnected',
                restartIce: sinon.stub().resolves(),
            });
            const first = client.restartTransportWithRetry(transport, 'Producer');
            const second = client.restartTransportWithRetry(transport, 'Producer');
            await clock.tickAsync(5001);
            transport.restartIce.callCount.should.equal(2);
            transport.connectionState = 'connected';
            transport.emit('connectionstatechange', 'connected');
            (await first).should.be.true();
            (await second).should.be.true();
            transport.listenerCount('connectionstatechange').should.equal(0);
            transport.observer.listenerCount('close').should.equal(0);
            client.iceRestartsRunning.size.should.equal(0);
        } finally {
            clock.restore();
        }
    });

    it('saves the recording before closing tracks and keeps push-to-talk muted', async () => {
        const client = Object.create(prototype);
        const actions = [];
        Object.assign(context, {
            isVideoPrivacyActive: false,
            isPushToTalkActive: true,
            isPushToTalkPressed: true,
            switchPushToTalk: { checked: true },
            updatePushToTalkUi() {},
        });
        Object.assign(client, {
            socket: { connected: true, emit() {} },
            peer_info: { peer_audio: true, peer_video: true },
            producerLabel: new Map([
                ['audioType', 'mic'],
                ['videoType', 'cam'],
            ]),
            producers: new Map(['mic', 'cam'].map((id) => [id, { track: { readyState: 'live' } }])),
            hasActiveRecorder: () => true,
            saveRecording: () => actions.push('save'),
            userLog() {},
            getId() {},
            producerTransport: { close: () => actions.push('close') },
            initTransports: async () => {
                // A moderator hides the camera during the reset.
                client.producerLabel.clear();
                client.closeProducer('videoType', 'moderator');
            },
            initChatDataProducer() {},
            produce: (type) => actions.push(type),
        });
        await client.rebuildMedia();
        actions.should.eql(['save', 'close']);
        context.isPushToTalkPressed.should.be.false();
        context.isPushToTalkActive.should.be.false();
        context.switchPushToTalk.checked.should.be.false();
    });

    it('does not include the stale client presenter flag in reconnect URLs', () => {
        const client = {
            room_id: 'test',
            RoomPassword: false,
            peer_name: 'Presenter',
            getPeerInfoFromLocalStorage: () => ({
                peer_presenter: true,
                peer_audio: false,
                peer_video: false,
                peer_screen: false,
                peer_token: 'signed-token',
            }),
        };

        const reconnectUrl = getReconnectDirectJoinURL.call(client);

        reconnectUrl.includes('isPresenter').should.be.false();
        reconnectUrl.includes('token=signed-token').should.be.true();
        reconnectUrl.should.equal(
            'https://localhost:3010/join?room=test&roomPassword=false&name=Presenter&audio=false&video=false&screen=false&notify=0&token=signed-token'
        );
    });
});
