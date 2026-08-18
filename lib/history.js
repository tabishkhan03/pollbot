'use strict';

const fs = require('fs');
const path = require('path');

const COLLECTION = 'history';

/**
 * Send history, stored in MongoDB.
 *
 * Dedupe lookups query Mongo directly on an indexed key rather than scanning an
 * in-memory window, so a poll that went out weeks ago is still recognised. Only
 * the "most recent entry per poll" is cached, because the scheduler's summary
 * needs it synchronously.
 *
 * Entries are keyed per (poll, occurrence, chat): a poll going to several
 * groups tracks each independently, so a retry re-sends only what failed.
 */
class History {
    constructor({ mongoose, legacyFile = null } = {}) {
        this.mongoose = mongoose;
        this.legacyFile = legacyFile ? path.resolve(legacyFile) : null;
        this.lastByPoll = new Map();
    }

    get collection() {
        return this.mongoose.connection.db.collection(COLLECTION);
    }

    async init() {
        await this.collection.createIndex({ key: 1 });
        await this.collection.createIndex({ pollId: 1, sentAt: -1 });
        await this.collection.createIndex({ sentAt: -1 });

        await this.importLegacyFile();
        await this.primeCache();
    }

    /** One-time move of an existing data/history.json into Mongo. */
    async importLegacyFile() {
        if (!this.legacyFile || !fs.existsSync(this.legacyFile)) return;
        if ((await this.collection.countDocuments()) > 0) return;

        let entries;
        try {
            entries = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8'));
        } catch (err) {
            console.warn(`Could not read ${this.legacyFile}: ${err.message}`);
            return;
        }
        if (!Array.isArray(entries) || !entries.length) return;

        await this.collection.insertMany(entries);
        retireFile(this.legacyFile);
        console.log(`Imported ${entries.length} history entries into MongoDB.`);
    }

    /** Cache the latest entry per poll for the synchronous summary path. */
    async primeCache() {
        const latest = await this.collection
            .find({}, { sort: { sentAt: -1 }, limit: 500 })
            .toArray();

        this.lastByPoll.clear();
        for (const entry of latest) {
            if (!this.lastByPoll.has(entry.pollId)) this.lastByPoll.set(entry.pollId, entry);
        }
    }

    static key(pollId, occurrence, chat = null) {
        const base = `${pollId}@${new Date(occurrence).toISOString()}`;
        return chat ? `${base}#${chat}` : base;
    }

    /**
     * Match on the per-chat key, falling back to the pre-multi-chat key shape
     * so entries written by older versions still count.
     */
    query(pollId, occurrence, chat) {
        const key = History.key(pollId, occurrence, chat);
        if (!chat) return { key };
        return { $or: [{ key }, { key: History.key(pollId, occurrence), chat }] };
    }

    /** Has this occurrence already been sent successfully to this chat? */
    async wasSent(pollId, occurrence, chat = null) {
        const found = await this.collection.findOne(
            { ...this.query(pollId, occurrence, chat), status: 'sent' },
            { projection: { _id: 1 } }
        );
        return Boolean(found);
    }

    /** Any record at all for this occurrence and chat, whatever the outcome. */
    async has(pollId, occurrence, chat = null) {
        const found = await this.collection.findOne(
            this.query(pollId, occurrence, chat),
            { projection: { _id: 1 } }
        );
        return Boolean(found);
    }

    async record(entry) {
        const doc = {
            key: History.key(entry.pollId, entry.occurrence, entry.chat || null),
            pollId: entry.pollId,
            occurrence: new Date(entry.occurrence).toISOString(),
            sentAt: new Date(entry.sentAt || Date.now()).toISOString(),
            status: entry.status,
            chat: entry.chat || null,
            resolvedChat: entry.resolvedChat || null,
            messageId: entry.messageId || null,
            error: entry.error || null,
            lateBy: entry.lateBy || null
        };

        // Cache first so the UI reflects the outcome even if the write is slow.
        this.lastByPoll.set(doc.pollId, doc);

        try {
            await this.collection.insertOne({ ...doc });
        } catch (err) {
            console.error(`Could not write history entry for "${doc.pollId}": ${err.message}`);
        }

        return doc;
    }

    /** Synchronous - backed by the cache primed at startup. */
    lastFor(pollId) {
        return this.lastByPoll.get(pollId) || null;
    }

    /**
     * One page of history, newest first, plus the total so the caller can work
     * out how many pages there are.
     */
    async page({ limit = 10, offset = 0 } = {}) {
        const size = Math.min(Math.max(Number(limit) || 10, 1), 100);
        const skip = Math.max(Number(offset) || 0, 0);

        const [entries, total] = await Promise.all([
            this.collection
                .find({}, { sort: { sentAt: -1 }, skip, limit: size, projection: { _id: 0 } })
                .toArray(),
            this.collection.countDocuments()
        ]);

        return { entries, total, limit: size, offset: skip };
    }

    async recent(limit = 20) {
        const { entries } = await this.page({ limit });
        return entries;
    }
}

/** Keep the imported file around, but clearly inert. */
function retireFile(file) {
    try {
        fs.renameSync(file, `${file}.imported`);
    } catch (err) {
        console.warn(`Imported ${file} but could not rename it: ${err.message}`);
    }
}

module.exports = { History, retireFile };
