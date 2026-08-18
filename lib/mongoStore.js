'use strict';

const fs = require('fs');
const path = require('path');

/**
 * GridFS-backed session store for RemoteAuth.
 *
 * Written here rather than using `wwebjs-mongo`, which resolves the session
 * archive relative to the process working directory:
 *
 *     fs.createReadStream(`${options.session}.zip`)
 *
 * RemoteAuth actually writes it to `path.join(dataPath, `${session}.zip`)`, so
 * every backup failed with ENOENT on `<cwd>/RemoteAuth-<clientId>.zip`. This
 * store knows the real dataPath and resolves against it.
 */
class MongoSessionStore {
    constructor({ mongoose, dataPath, onSaved = null }) {
        if (!mongoose) throw new Error('MongoSessionStore requires a mongoose instance.');
        this.mongoose = mongoose;
        this.dataPath = path.resolve(dataPath || './sessions');
        // RemoteAuth only emits remote_session_saved for the FIRST upload, never
        // for the periodic ones, so health output would claim backups had never
        // happened. Report from the store instead, where every write is visible.
        this.onSaved = onSaved;
    }

    bucketFor(session) {
        return new this.mongoose.mongo.GridFSBucket(this.mongoose.connection.db, {
            bucketName: `whatsapp-${session}`
        });
    }

    filename(session) {
        return `${session}.zip`;
    }

    archivePath(session) {
        return path.join(this.dataPath, this.filename(session));
    }

    async sessionExists({ session }) {
        const files = this.mongoose.connection.db.collection(`whatsapp-${session}.files`);
        return (await files.countDocuments()) > 0;
    }

    async save({ session }) {
        const source = this.archivePath(session);

        if (!fs.existsSync(source)) {
            // A missed backup is not worth taking the process down for - it is
            // retried on the next interval.
            console.error(`Session backup skipped: no archive at ${source}`);
            return;
        }

        const bucket = this.bucketFor(session);

        await new Promise((resolve, reject) => {
            const read = fs.createReadStream(source);
            const upload = bucket.openUploadStream(this.filename(session));
            read.once('error', reject);
            upload.once('error', reject);
            upload.once('finish', resolve);
            read.pipe(upload);
        });

        await this.pruneOldRevisions(bucket, session);
        if (this.onSaved) {
            try { this.onSaved(); } catch (err) { /* reporting must never break a backup */ }
        }
    }

    async extract({ session, path: destination }) {
        fs.mkdirSync(path.dirname(path.resolve(destination)), { recursive: true });
        const bucket = this.bucketFor(session);

        await new Promise((resolve, reject) => {
            // Default revision is the most recent upload.
            const download = bucket.openDownloadStreamByName(this.filename(session));
            const write = fs.createWriteStream(destination);
            download.once('error', reject);
            write.once('error', reject);
            write.once('finish', resolve);
            download.pipe(write);
        });
    }

    async delete({ session }) {
        const bucket = this.bucketFor(session);
        const docs = await bucket.find({ filename: this.filename(session) }).toArray();
        for (const doc of docs) {
            try {
                await bucket.delete(doc._id);
            } catch (err) {
                console.error(`Could not delete old session chunk: ${err.message}`);
            }
        }
    }

    /** GridFS keeps every upload as a new revision; retain only the newest. */
    async pruneOldRevisions(bucket, session) {
        const docs = await bucket.find({ filename: this.filename(session) }).toArray();
        if (docs.length <= 1) return;

        docs.sort((a, b) => new Date(a.uploadDate) - new Date(b.uploadDate));
        for (const doc of docs.slice(0, -1)) {
            try {
                await bucket.delete(doc._id);
            } catch (err) {
                console.error(`Could not prune old session revision: ${err.message}`);
            }
        }
    }
}

module.exports = { MongoSessionStore };
