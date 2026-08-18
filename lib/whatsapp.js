'use strict';

const fs = require('fs');
const path = require('path');
const { Client, LocalAuth, RemoteAuth, Poll } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const READY_TIMEOUT_MS = 180000;
const SEND_TIMEOUT_MS = 60000;
const ACK_TIMEOUT_MS = 30000;

/**
 * Long-lived wrapper around whatsapp-web.js.
 *
 * Owns the browser session for the entire life of the process so scheduled
 * sends do not pay the ~40s login cost each time.
 */
class WhatsAppBot {
    constructor({ sessionPath = './sessions' } = {}) {
        this.sessionPath = sessionPath;
        this.client = null;
        this.ready = false;
        this.lastError = null;
        this.lastQrAt = null;
        this.connectedAt = null;
        this.state = 'stopped';
        this.authMode = 'local';
        this.lastSessionBackupAt = null;
        this.mongoose = null;
        // Held so the frontend can render the QR code; cleared once linked.
        this.lastQr = null;
        this.starting = null;
    }

    // Puppeteer leaves this behind after an unclean exit and then refuses to start.
    cleanLock() {
        const lockPath = path.join(this.sessionPath, 'session', 'SingletonLock');
        if (!fs.existsSync(lockPath)) return;
        try {
            fs.unlinkSync(lockPath);
            console.log('Removed stale browser lock file.');
        } catch (err) {
            console.warn('Found a lock file but could not remove it. It may be in use.');
        }
    }

    /**
     * LocalAuth when the session can live on disk, RemoteAuth when it cannot.
     *
     * Set MONGODB_URI and the session is zipped and mirrored into MongoDB, which
     * is what makes an ephemeral host survivable: without it the session
     * directory is wiped on every restart and the bot asks for a fresh QR scan.
     * Unset, everything stays local - so local runs need no database.
     */
    async createAuthStrategy() {
        // The connection is opened once at startup and injected, since polls
        // and history share it.
        if (!this.mongoose) {
            this.authMode = 'local';
            return new LocalAuth({ dataPath: this.sessionPath });
        }

        const mongoose = this.mongoose;
        const { MongoSessionStore } = require('./mongoStore');

        this.authMode = 'remote';
        console.log('Using RemoteAuth - session mirrored to MongoDB.');

        // Minimum accepted by RemoteAuth is 60000ms. Backing up zips the whole
        // session directory, so do not set this aggressively low.
        const backupSyncIntervalMs = Math.max(
            60000,
            Number(process.env.SESSION_BACKUP_INTERVAL_MS) || 300000
        );

        return new RemoteAuth({
            // Our own store: RemoteAuth writes the archive into dataPath, and
            // the store has to look for it there.
            store: new MongoSessionStore({
                mongoose,
                dataPath: this.sessionPath,
                onSaved: () => {
                    this.lastSessionBackupAt = new Date().toISOString();
                    console.log('Session backed up to MongoDB.');
                }
            }),
            clientId: process.env.WA_CLIENT_ID || 'poll-bot',
            dataPath: this.sessionPath,
            backupSyncIntervalMs
        });
    }

    build(authStrategy) {
        const puppeteer = {
            handleSIGINT: false,
            // Puppeteer defaults protocolTimeout to 180s. On a memory-constrained
            // box a renderer under swap pressure can take longer to answer even a
            // trivial Runtime.evaluate, and the rejection surfaces as an unhandled
            // ProtocolError rather than a clean failure. Give it more room; the
            // real cure is free memory, not a bigger number.
            protocolTimeout: Number(process.env.PUPPETEER_PROTOCOL_TIMEOUT) || 300000,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--disable-gpu-sandbox',
                '--disable-software-rasterizer',
                // Headless on a server: no GPU, no extensions, no phone-home.
                '--disable-gpu',
                '--disable-extensions',
                '--disable-background-networking',
                '--disable-sync',
                '--mute-audio',
                // With no visible window Chromium treats the tab as backgrounded
                // and throttles its timers. whatsapp-web.js polls page-side while
                // injecting, so a throttled renderer looks exactly like a hang.
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding'
            ]
        };

        // Hosts that ship their own Chromium (Render + a Docker image, for example)
        // expose it here instead of relying on the bundled download.
        if (process.env.PUPPETEER_EXECUTABLE_PATH) {
            puppeteer.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
        }

        return new Client({ authStrategy, puppeteer });
    }

    /** Resolves once the client is ready, rejects if it never gets there. */
    async start() {
        this.cleanLock();
        const authStrategy = await this.createAuthStrategy();
        this.client = this.build(authStrategy);
        this.state = 'starting';

        return new Promise((resolve, reject) => {
            // The timeout must not run while a QR code is on screen waiting for
            // a human to scan it, so the clock resets whenever we are unlinked.
            let idleMs = 0;
            const tick = 5000;
            const timer = setInterval(() => {
                if (this.ready) return;
                if (this.state === 'awaiting-qr') {
                    idleMs = 0;
                    return;
                }
                idleMs += tick;
                if (idleMs >= READY_TIMEOUT_MS) {
                    clearInterval(timer);
                    this.state = 'failed';
                    reject(new Error(
                        `WhatsApp client never became ready within ${READY_TIMEOUT_MS / 1000}s. ` +
                        'This usually means whatsapp-web.js could not inject into the current ' +
                        'WhatsApp Web build - try: npm i whatsapp-web.js@latest'
                    ));
                }
            }, tick);

            this.client.on('qr', (qr) => {
                this.lastQr = qr;
                this.lastQrAt = new Date().toISOString();
                this.state = 'awaiting-qr';
                console.log('--- SCAN THE QR CODE BELOW (or open the web UI) ---');
                qrcode.generate(qr, { small: true });
            });

            this.client.on('authenticated', () => {
                this.state = 'authenticated';
                console.log('--- AUTHENTICATED SUCCESSFULLY ---');
                console.log('Injecting WhatsApp Web internals, waiting for ready...');
            });

            this.client.on('loading_screen', (percent, message) => {
                console.log(`Loading: ${percent}% ${message || ''}`);
            });

            this.client.on('change_state', (state) => {
                console.log(`Connection state: ${state}`);
            });

            this.client.on('auth_failure', (msg) => {
                this.lastError = `auth_failure: ${msg}`;
                console.error('--- AUTHENTICATION FAILURE ---', msg);
            });

            this.client.on('disconnected', (reason) => {
                this.ready = false;
                this.state = 'disconnected';
                this.lastError = `disconnected: ${reason}`;
                console.error('--- DISCONNECTED ---', reason);
            });

            // RemoteAuth only: fires after each successful backup to MongoDB.
            this.client.on('remote_session_saved', () => {
                this.lastSessionBackupAt = new Date().toISOString();
                console.log('Session backed up to MongoDB.');
            });

            this.client.on('ready', () => {
                clearInterval(timer);
                this.ready = true;
                this.state = 'ready';
                this.lastQr = null;
                this.connectedAt = new Date().toISOString();
                console.log('--- WHATSAPP BOT IS READY ---');
                resolve();
            });

            this.client.initialize().catch((err) => {
                clearInterval(timer);
                this.state = 'failed';
                this.lastError = err.message;
                reject(err);
            });
        });
    }

    /**
     * Start, but never twice concurrently - the frontend can trigger this while
     * a boot-time start is still in flight.
     */
    startOnce() {
        if (this.ready) return Promise.resolve();
        if (!this.starting) {
            this.starting = this.start()
                .catch(async (err) => {
                    // A failed start still leaves a full Chromium process tree
                    // behind. Leaking one per attempt is what exhausts memory on
                    // a small box until Runtime.evaluate stops responding.
                    console.error('Start failed, tearing down the browser:', err.message);
                    await this.stop().catch(() => {});
                    throw err;
                })
                .finally(() => {
                    this.starting = null;
                });
        }
        return this.starting;
    }

    /** Tear down and come back up, producing a fresh QR if unlinked. */
    async restart() {
        await this.stop();
        return this.startOnce();
    }

    /**
     * Unlink this device from WhatsApp and come back up awaiting a new QR.
     * With RemoteAuth this also clears the stored session.
     */
    async logout() {
        if (this.client && this.ready) {
            try {
                await this.client.logout();
            } catch (err) {
                console.error('Logout failed, forcing teardown:', err.message);
            }
        }
        await this.stop();
        this.lastQr = null;
        this.connectedAt = null;
        return this.startOnce();
    }

    async stop() {
        this.ready = false;
        this.state = 'stopped';

        if (this.client) {
            try {
                await this.client.destroy();
            } catch (err) {
                console.error('Error while closing the browser:', err.message);
            }
        }

        // The Mongo connection is shared and closed by the process owner.
    }

    /**
     * Read group and channel names straight out of the in-page collections.
     *
     * We deliberately do NOT use client.getChats() / client.getChannels(): both
     * build a full model for every chat (including per-group metadata fetches)
     * and run them through Promise.all, so a single bad chat rejects the whole
     * call. Against current WhatsApp Web builds they both fail outright.
     * Reading the collections directly is cheap and cannot fail wholesale.
     */
    async scanTargets() {
        return this.client.pupPage.evaluate(() => {
            const col = window.require('WAWebCollections');
            const out = [];

            try {
                for (const chat of col.Chat.getModelsArray()) {
                    if (!chat.groupMetadata) continue;
                    out.push({
                        name: chat.formattedTitle || chat.name || '',
                        id: chat.id._serialized,
                        kind: 'group',
                        // announce = only admins may post
                        announceOnly: !!chat.groupMetadata.announce
                    });
                }
            } catch (err) {
                out.push({ scanError: 'groups: ' + err.message });
            }

            try {
                const newsletters = col.WAWebNewsletterCollection || col.NewsletterCollection;
                for (const channel of newsletters.getModelsArray()) {
                    const meta = channel.newsletterMetadata;
                    out.push({
                        name: channel.name || (meta && meta.name) || '',
                        id: channel.id._serialized,
                        kind: 'channel',
                        membershipType: meta && meta.membershipType
                    });
                }
            } catch (err) {
                out.push({ scanError: 'channels: ' + err.message });
            }

            return out;
        });
    }

    async listTargets() {
        const entries = await this.scanTargets();
        return entries.filter((e) => !e.scanError);
    }

    /**
     * Resolve a chat name to a concrete target.
     * Throws with an actionable message rather than returning null, so every
     * caller reports the same way.
     */
    async resolveTarget(chatName) {
        const entries = await this.scanTargets();
        entries.filter((e) => e.scanError).forEach((e) => console.warn('Warning:', e.scanError));

        const candidates = entries.filter((e) => !e.scanError);
        const { target, ambiguous } = matchTarget(candidates, chatName);

        if (ambiguous) {
            const list = ambiguous.map((e) => `${e.kind} "${e.name}" (${e.id})`).join(', ');
            throw new Error(`"${chatName}" matches ${ambiguous.length} chats, refusing to guess: ${list}`);
        }

        if (!target) {
            throw new Error(`Chat "${chatName}" was not found. Run "node index.js --list" to see every name.`);
        }

        if (target.kind === 'channel' && !['owner', 'admin'].includes(target.membershipType)) {
            throw new Error(
                `You are "${target.membershipType || 'not a member'}" of channel "${target.name}". ` +
                'Only the owner or an admin can post to it.'
            );
        }

        return target;
    }

    /**
     * Send one poll. Returns { chatName, kind, messageId, acked }.
     */
    async sendPoll({ chat, question, options, allowMultipleAnswers = false }) {
        if (!this.ready) throw new Error('WhatsApp client is not ready.');

        const target = await this.resolveTarget(chat);

        if (target.name !== chat) {
            console.log(`Note: matched "${target.name}" (config has "${chat}").`);
        }
        if (target.announceOnly) {
            console.warn(`Warning: group "${target.name}" is admin-only. The send fails unless you are an admin.`);
        }

        const poll = new Poll(question, options, { allowMultipleAnswers });

        // waitUntilMsgSent is essential: without it the library only awaits the
        // local add, then reads the message back out of the Msg collection
        // before it is populated and returns undefined.
        const message = await withTimeout(
            this.client.sendMessage(target.id, poll, { waitUntilMsgSent: true }),
            SEND_TIMEOUT_MS,
            'sendMessage'
        );

        if (!message || !message.id) {
            return { chatName: target.name, kind: target.kind, messageId: null, acked: false };
        }

        const acked = await this.waitForAck(message);

        return {
            chatName: target.name,
            kind: target.kind,
            messageId: message.id._serialized,
            acked
        };
    }

    /** Resolves true if the server acknowledged, false on timeout. Never throws. */
    waitForAck(message, timeout = ACK_TIMEOUT_MS) {
        const targetId = message && message.id && message.id._serialized;
        if (!targetId) return Promise.resolve(false);

        return new Promise((resolve) => {
            const finish = (result) => {
                clearTimeout(timeoutId);
                this.client.off('message_ack', listener);
                resolve(result);
            };

            const timeoutId = setTimeout(() => {
                console.warn('Warning: server acknowledgement timed out.');
                finish(false);
            }, timeout);

            const listener = (msg) => {
                if (msg && msg.id && msg.id._serialized === targetId && msg.ack > 0) {
                    finish(true);
                }
            };

            this.client.on('message_ack', listener);

            if (message.ack > 0) finish(true);
        });
    }

    status() {
        return {
            state: this.state,
            ready: this.ready,
            authMode: this.authMode,
            needsQr: !this.ready && Boolean(this.lastQr),
            connectedAt: this.connectedAt,
            lastQrAt: this.lastQrAt,
            lastSessionBackupAt: this.lastSessionBackupAt,
            lastError: this.lastError
        };
    }
}

// Normalize names so a curly apostrophe, trailing space or casing difference
// in a saved poll does not cause a false "not found".
const normalize = (name) => (name || '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

// Match by exact name first, then by normalized name. Refuses to guess when
// more than one chat matches, so a poll cannot land in the wrong place.
function matchTarget(entries, targetName) {
    const exact = entries.filter((e) => e.name === targetName);
    if (exact.length === 1) return { target: exact[0] };
    if (exact.length > 1) return { ambiguous: exact };

    const wanted = normalize(targetName);
    const fuzzy = entries.filter((e) => normalize(e.name) === wanted);
    if (fuzzy.length === 1) return { target: fuzzy[0] };
    if (fuzzy.length > 1) return { ambiguous: fuzzy };

    return {};
}

// Reject a promise that takes too long, so a stalled call cannot hang the run.
function withTimeout(promise, ms, label) {
    let timeoutId;
    const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

module.exports = { WhatsAppBot, normalize, matchTarget, withTimeout };
