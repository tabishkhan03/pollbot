'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Refuse to run two instances against the same session and history.
 *
 * Two processes sharing one WhatsApp session send every poll twice, fight over
 * the same browser profile, and clobber each other's history writes - and a
 * process left alive by a swallowed crash keeps firing with whatever poll data
 * it had in memory, ignoring later edits.
 */
function acquireLock(lockFile) {
    const file = path.resolve(lockFile);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const holder = readLock(file);
    if (holder && holder.pid !== process.pid && isRunning(holder.pid)) {
        return { ok: false, pid: holder.pid, startedAt: holder.startedAt };
    }

    if (holder) {
        console.log(`Removing stale lock from process ${holder.pid} (no longer running).`);
    }

    fs.writeFileSync(file, JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString()
    }, null, 2));

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        try {
            const current = readLock(file);
            // Only remove our own lock, never one a replacement already took.
            if (current && current.pid === process.pid) fs.unlinkSync(file);
        } catch (err) {
            /* nothing useful to do while shutting down */
        }
    };

    return { ok: true, release };
}

function readLock(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const pid = Number(data.pid);
        return Number.isInteger(pid) ? { pid, startedAt: data.startedAt } : null;
    } catch (err) {
        return null;
    }
}

/** Signal 0 tests for existence without touching the process. */
function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // EPERM means it exists but belongs to another user.
        return err.code === 'EPERM';
    }
}

module.exports = { acquireLock, isRunning };
