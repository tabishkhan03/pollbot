'use strict';

const cron = require('node-cron');
const { CronExpressionParser } = require('cron-parser');

/**
 * Registers one cron task per poll and records every fire in the history.
 *
 * Every send is tied to the scheduled *occurrence* it belongs to, not just the
 * wall clock, so a restart can tell the difference between "this poll is due"
 * and "this poll already went out for that slot".
 */
class Scheduler {
    constructor({ bot, config, history, pollStore = null, notifier = null }) {
        this.bot = bot;
        this.config = config;
        this.history = history;
        this.notifier = notifier;
        // When a store is supplied the poll set is live and can be reloaded;
        // otherwise fall back to a static list on the config.
        this.pollStore = pollStore;
        this.tasks = [];
        // Serialize sends: two polls sharing a minute must not drive the same
        // puppeteer page concurrently.
        this.queue = Promise.resolve();
    }

    get polls() {
        return this.pollStore ? this.pollStore.all() : this.config.polls || [];
    }

    get enabledPolls() {
        return this.polls.filter((p) => p.enabled);
    }

    /** Most recent scheduled occurrence at or before `from`. */
    previousOccurrence(poll, from = new Date()) {
        const it = CronExpressionParser.parse(poll.schedule, {
            tz: poll.timezone || this.config.timezone,
            // Nudge forward so an occurrence landing exactly now counts as past.
            currentDate: new Date(from.getTime() + 1000)
        });
        return it.prev().toDate();
    }

    /** Next scheduled occurrence strictly after `from`. */
    nextOccurrence(poll, from = new Date()) {
        const it = CronExpressionParser.parse(poll.schedule, {
            tz: poll.timezone || this.config.timezone,
            currentDate: from
        });
        return it.next().toDate();
    }

    /**
     * Daily send-history retention sweep, registered on the same node-cron
     * instance as the polls so there is only ever one scheduler in the process.
     * Runs at 03:30 in the configured timezone - away from typical poll slots.
     */
    registerCleanupTask() {
        const task = cron.schedule(
            '30 3 * * *',
            () => {
                // Queued behind sends so a large delete cannot overlap a poll.
                this.queue = this.queue
                    .then(() => this.history.cleanupOlderThan(this.config.historyRetentionDays))
                    .catch((err) => console.error('Send history cleanup failed:', err.message));
            },
            { timezone: this.config.timezone }
        );
        this.tasks.push(task);
    }

    registerTasks() {
        for (const poll of this.enabledPolls) {
            const task = cron.schedule(
                poll.schedule,
                () => {
                    // Re-read the poll: it may have been edited since registration.
                    const current = this.pollStore ? this.pollStore.get(poll.id) : poll;
                    if (!current || !current.enabled) return;
                    const occurrence = this.previousOccurrence(current);
                    this.enqueue(current, occurrence, { late: false });
                },
                { timezone: poll.timezone || this.config.timezone }
            );
            this.tasks.push(task);
        }
    }

    /**
     * Register the cron tasks. Catch-up is separate because it sends, and
     * sending is only meaningful once the WhatsApp client is ready.
     */
    async start({ catchUp = true } = {}) {
        this.registerCleanupTask();
        console.log(`Send history retention: ${this.config.historyRetentionDays} days (sweep daily 03:30 ${this.config.timezone}).`);

        if (!this.enabledPolls.length) {
            console.warn('No enabled polls to schedule.');
        } else {
            this.registerTasks();
            console.log(`\nScheduler started - ${this.enabledPolls.length} poll(s) registered:`);
            this.describe().forEach((line) => console.log('  ' + line));
        }

        if (catchUp) await this.runCatchUp();
    }

    /** Call once the client is ready. No-op when catch-up is disabled. */
    async runCatchUp() {
        if (!this.config.catchUp.enabled) return;
        await this.enqueueCatchUp();
    }

    /**
     * Re-register cron tasks after the poll set changes. Deliberately does NOT
     * run catch-up: editing a poll should never retroactively fire it.
     */
    reload() {
        this.stop();
        this.registerCleanupTask();
        this.registerTasks();
        console.log(`Scheduler reloaded - ${this.enabledPolls.length} poll(s) active.`);
    }

    stop() {
        this.tasks.forEach((task) => {
            try {
                task.stop();
            } catch (err) {
                /* task already stopped */
            }
        });
        this.tasks = [];
    }

    /**
     * On startup, fire anything that came due while the process was down -
     * but only inside the grace window, and only once per occurrence.
     */
    async enqueueCatchUp() {
        const now = new Date();
        const graceMs = this.config.catchUp.graceHours * 3600 * 1000;

        for (const poll of this.enabledPolls) {
            let occurrence;
            try {
                occurrence = this.previousOccurrence(poll, now);
            } catch (err) {
                console.error(`Cannot compute schedule for "${poll.id}": ${err.message}`);
                continue;
            }

            // Only chats with no record yet are still pending for this slot.
            const pending = [];
            for (const chat of chatsOf(poll)) {
                if (!(await this.history.has(poll.id, occurrence, chat))) pending.push(chat);
            }
            if (!pending.length) continue;

            const lateByMs = now - occurrence;
            if (lateByMs > graceMs) {
                console.log(
                    `Missed "${poll.id}" (due ${occurrence.toISOString()}, ` +
                    `${formatDuration(lateByMs)} ago) - outside the ${this.config.catchUp.graceHours}h grace window, skipping.`
                );
                for (const chat of pending) {
                    await this.history.record({
                        pollId: poll.id,
                        occurrence,
                        status: 'missed',
                        chat,
                        error: `outside ${this.config.catchUp.graceHours}h grace window`
                    });
                }
                continue;
            }

            console.log(
                `Catch-up: "${poll.id}" was due ${occurrence.toISOString()} ` +
                `(${formatDuration(lateByMs)} ago), sending now.`
            );
            this.enqueue(poll, occurrence, { late: true, lateByMs });
        }
    }

    enqueue(poll, occurrence, meta) {
        this.queue = this.queue.then(() => this.fire(poll, occurrence, meta)).catch((err) => {
            console.error(`Unexpected scheduler error for "${poll.id}":`, err.message);
        });
        return this.queue;
    }

    /**
     * Send one poll to every chat it targets.
     *
     * Each chat is independent: one group failing never blocks or re-sends the
     * others, because history is keyed per chat.
     */
    async fire(poll, occurrence, { late = false, lateByMs = 0 } = {}) {
        const chats = chatsOf(poll);

        if (!chats.length) {
            console.error(`Poll "${poll.id}" has no chats configured.`);
            return { error: 'no chats configured' };
        }

        const label = late ? `${poll.id} (late by ${formatDuration(lateByMs)})` : poll.id;
        const results = [];

        for (const chat of chats) {
            if (await this.history.wasSent(poll.id, occurrence, chat)) {
                console.log(`Skipping "${poll.id}" -> ${chat} - already sent for ${occurrence.toISOString()}.`);
                results.push({ chat, skipped: true });
                continue;
            }

            if (!this.bot.ready) {
                console.error(`Cannot send "${poll.id}" -> ${chat}: WhatsApp client is not ready.`);
                await this.history.record({
                    pollId: poll.id,
                    occurrence,
                    status: 'failed',
                    chat,
                    error: 'client not ready'
                });
                results.push({ chat, error: 'client not ready' });
                continue;
            }

            results.push(await this.sendToChat(poll, chat, occurrence, { late, lateByMs, label }));
        }

        const sent = results.filter((r) => r.sent).length;
        const failures = results.filter((r) => r.error);
        const failed = failures.length;

        if (chats.length > 1) {
            console.log(`"${poll.id}": ${sent} sent, ${failed} failed, ${results.length - sent - failed} skipped.`);
        }

        // Only alert once every retry for every chat has been exhausted, so a
        // transient blip that the retry recovers never reaches the inbox.
        if (failed && this.notifier) {
            this.notifier
                .notifyFailures({
                    poll,
                    occurrence,
                    failures: failures.map((f) => ({ chat: f.chat, error: f.error })),
                    attempts: Math.max(1, this.config.retry.attempts)
                })
                .catch((err) => console.error('Alert dispatch failed:', err.message));
        }

        return { results, sent, failed, error: sent === 0 && failed > 0 ? failures[0].error : null };
    }

    async sendToChat(poll, chat, occurrence, { late, lateByMs, label }) {
        const attempts = Math.max(1, this.config.retry.attempts);

        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            try {
                console.log(`\n[${new Date().toISOString()}] Firing "${label}" -> ${chat}`);
                const result = await this.bot.sendPoll({
                    chat,
                    question: poll.question,
                    options: poll.options,
                    allowMultipleAnswers: poll.allowMultipleAnswers
                });

                console.log(
                    `--- POLL SENT TO ${result.kind.toUpperCase()} "${result.chatName}" ---` +
                    (result.acked ? ' (confirmed by server)' : ' (not yet confirmed)')
                );

                // Awaited: the dedupe guard reads this back, so it must be
                // durable before the next chat or the next tick is processed.
                await this.history.record({
                    pollId: poll.id,
                    occurrence,
                    status: 'sent',
                    // Record the chat as configured so the key stays stable even
                    // though the resolved name may differ (trailing spaces etc).
                    chat,
                    resolvedChat: result.chatName,
                    messageId: result.messageId,
                    lateBy: late ? formatDuration(lateByMs) : null
                });
                return { chat, sent: true, ...result };
            } catch (err) {
                const isLast = attempt === attempts;
                console.error(
                    `Send failed for "${poll.id}" -> ${chat} (attempt ${attempt}/${attempts}): ${err.message}`
                );

                if (isLast) {
                    await this.history.record({
                        pollId: poll.id,
                        occurrence,
                        status: 'failed',
                        chat,
                        error: err.message
                    });
                    return { chat, error: err.message };
                }

                await sleep(this.config.retry.delayMinutes * 60 * 1000);
            }
        }
    }

    /** Human-readable schedule summary, also used by --check. */
    describe() {
        return this.polls.map((poll) => {
            const flag = poll.enabled ? '' : '  [disabled]';
            let next = '-';
            try {
                next = this.nextOccurrence(poll).toLocaleString('en-GB', {
                    timeZone: poll.timezone || this.config.timezone
                });
            } catch (err) {
                next = `invalid schedule: ${err.message}`;
            }
            const last = this.history.lastFor(poll.id);
            const lastText = last ? `  last: ${last.status} ${last.sentAt}` : '';
            return `${poll.id.padEnd(18)} ${poll.schedule.padEnd(16)} next: ${next} (${poll.timezone || this.config.timezone})${lastText}${flag}`;
        });
    }

    /** Machine-readable form for /health and the frontend. */
    summary() {
        return this.polls.map((poll) => {
            let next = null;
            try {
                next = poll.enabled ? this.nextOccurrence(poll).toISOString() : null;
            } catch (err) {
                next = null;
            }
            const last = this.history.lastFor(poll.id);
            return {
                id: poll.id,
                enabled: poll.enabled,
                schedule: poll.schedule,
                timezone: poll.timezone || this.config.timezone,
                chats: chatsOf(poll),
                question: poll.question,
                options: poll.options,
                allowMultipleAnswers: poll.allowMultipleAnswers,
                nextRun: next,
                lastRun: last ? { status: last.status, at: last.sentAt, error: last.error } : null
            };
        });
    }
}

/** Canonical chat list, tolerating polls written before multi-chat support. */
function chatsOf(poll) {
    if (Array.isArray(poll.chats) && poll.chats.length) return poll.chats;
    return poll.chat ? [poll.chat] : [];
}

function formatDuration(ms) {
    const minutes = Math.round(ms / 60000);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { Scheduler, formatDuration, chatsOf };
