'use strict';

const fs = require('fs');
const path = require('path');

const { validatePoll, normalizePoll, toChatList } = require('./pollSchema');
const { retireFile } = require('./history');

const COLLECTION = 'polls';

/**
 * Poll definitions, stored in MongoDB.
 *
 * The full set is small and read on every scheduler tick and API call, so it is
 * held in memory and written through to Mongo on each change. Reads stay
 * synchronous; writes are async.
 */
class PollStore {
    constructor({ mongoose, defaultTimezone, legacyFile = null } = {}) {
        this.mongoose = mongoose;
        this.defaultTimezone = defaultTimezone;
        this.legacyFile = legacyFile ? path.resolve(legacyFile) : null;
        this.polls = [];
        this.listeners = [];
    }

    get collection() {
        return this.mongoose.connection.db.collection(COLLECTION);
    }

    async init() {
        await this.collection.createIndex({ id: 1 }, { unique: true });
        await this.importLegacyFile();
        await this.load();
    }

    /** One-time move of an existing data/polls.json into Mongo. */
    async importLegacyFile() {
        if (!this.legacyFile || !fs.existsSync(this.legacyFile)) return;
        if ((await this.collection.countDocuments()) > 0) return;

        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8'));
        } catch (err) {
            console.warn(`Could not read ${this.legacyFile}: ${err.message}`);
            return;
        }
        if (!Array.isArray(parsed) || !parsed.length) return;

        const docs = parsed.map((poll) =>
            normalizePoll(
                // Upgrade rows written before multi-chat support.
                Array.isArray(poll.chats) ? poll : { ...poll, chats: toChatList(poll) },
                { defaultTimezone: this.defaultTimezone }
            )
        );

        await this.collection.insertMany(docs);
        retireFile(this.legacyFile);
        console.log(`Imported ${docs.length} poll(s) into MongoDB.`);
    }

    async load() {
        this.polls = await this.collection
            .find({}, { projection: { _id: 0 }, sort: { id: 1 } })
            .toArray();
    }

    onChange(listener) {
        this.listeners.push(listener);
    }

    emitChange() {
        this.listeners.forEach((listener) => {
            try {
                listener(this.polls);
            } catch (err) {
                console.error('Poll change listener failed:', err.message);
            }
        });
    }

    all() {
        return this.polls;
    }

    enabled() {
        return this.polls.filter((p) => p.enabled);
    }

    get(id) {
        return this.polls.find((p) => p.id === id) || null;
    }

    async create(data) {
        const errors = validatePoll(data, { existingIds: this.polls.map((p) => p.id) });
        if (errors.length) return { errors };

        const poll = normalizePoll(data, { defaultTimezone: this.defaultTimezone });

        try {
            await this.collection.insertOne({ ...poll });
        } catch (err) {
            if (err.code === 11000) return { errors: [`Id "${poll.id}" is already used.`] };
            return { errors: [`Could not save poll: ${err.message}`] };
        }

        this.polls.push(poll);
        this.emitChange();
        return { poll };
    }

    async update(id, data) {
        const index = this.polls.findIndex((p) => p.id === id);
        if (index === -1) return { errors: [`No poll with id "${id}".`] };

        const existing = this.polls[index];
        const merged = { ...existing, ...data, id: data.id || id };

        // A partial update (the enable/disable toggle, say) must not lose the
        // stored chats; an explicit chats array must fully replace them.
        if (!Object.prototype.hasOwnProperty.call(data, 'chats') &&
            !Object.prototype.hasOwnProperty.call(data, 'chat')) {
            merged.chats = existing.chats;
        }

        const errors = validatePoll(merged, {
            // Its own id must not count as a collision, but a rename onto
            // another poll's id must.
            existingIds: this.polls.filter((p) => p.id !== id).map((p) => p.id)
        });
        if (errors.length) return { errors };

        const poll = normalizePoll(merged, { defaultTimezone: this.defaultTimezone });

        try {
            await this.collection.replaceOne({ id }, { ...poll }, { upsert: true });
        } catch (err) {
            if (err.code === 11000) return { errors: [`Id "${poll.id}" is already used.`] };
            return { errors: [`Could not save poll: ${err.message}`] };
        }

        this.polls[index] = poll;
        this.emitChange();
        return { poll };
    }

    async remove(id) {
        const index = this.polls.findIndex((p) => p.id === id);
        if (index === -1) return { errors: [`No poll with id "${id}".`] };

        try {
            await this.collection.deleteOne({ id });
        } catch (err) {
            return { errors: [`Could not delete poll: ${err.message}`] };
        }

        const [removed] = this.polls.splice(index, 1);
        this.emitChange();
        return { poll: removed };
    }
}

module.exports = { PollStore };
