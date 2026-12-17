'use strict';

const { setTimeout: wait } = require('node:timers/promises');

// Each worker owns a slot (and potentially a fixed WebRTC port). Keep the other
// slots serving meetings while a failed worker and its rooms are coming back.
class MediaWorkers {
    constructor({ create, onLoss, log }) {
        this.create = create;
        this.onLoss = onLoss;
        this.log = log;
        this.slots = [];
        this.cursor = 0;
        this.stopped = false;
    }

    get available() {
        return this.slots.filter((w) => !w.closed && !w.died);
    }

    next() {
        for (let n = 0; n < this.slots.length; n++) {
            const worker = this.slots[this.cursor];
            this.cursor = (this.cursor + 1) % this.slots.length;
            if (!worker.closed && !worker.died) return worker;
        }
        throw new Error('No media worker available');
    }

    async start(count) {
        for (let i = 0; i < count; i++) await this.install(i);
    }

    async install(index, delay = 250) {
        const worker = await this.create(index);
        if (this.stopped) {
            worker.close();
            return null;
        }
        if (worker.closed || worker.died) throw new Error('Worker died during setup');
        this.slots[index] = worker;
        const startedAt = Date.now();
        worker.once('died', () => {
            if (this.stopped) return;
            this.log.error('Mediasoup worker died, replacing', worker.pid);
            const backoff = Date.now() - startedAt > 30000 ? 250 : delay;
            this.onLoss(worker, this.replace(index, backoff));
        });
        return worker;
    }

    async replace(index, delay) {
        while (!this.stopped) {
            await wait(delay);
            if (this.stopped) break;
            delay = Math.min(delay * 2, 10000);
            try {
                return await this.install(index, delay);
            } catch (error) {
                this.log.error('Media worker replacement failed', { index, error: error.message });
            }
        }
        return null;
    }

    close() {
        this.stopped = true;
        for (const worker of this.slots) worker.close();
    }
}

module.exports = MediaWorkers;
