'use strict';

const { isValidTimezone, MAX_POLL_OPTIONS } = require('./pollSchema');

/**
 * Settings come from environment variables only.
 *
 * There is deliberately no config file: polls live in the poll store and are
 * edited from the web UI, and everything else here is a small, flat set of
 * knobs. There is also no "default chat" - a poll must name its own targets, so
 * an empty selection is a validation error rather than a silent substitution.
 */
const DEFAULTS = {
    timezone: 'Asia/Kolkata',
    // Only read once, to import into MongoDB and then retire.
    legacyHistoryFile: './data/history.json',
    legacyPollsFile: './data/polls.json',
    // Guards the local process, not data - stays a file on purpose.
    lockFile: './data/bot.lock',
    sessionPath: './sessions',
    catchUpEnabled: true,
    catchUpGraceHours: 12,
    retryAttempts: 2,
    retryDelayMinutes: 5,
    alertThrottleMinutes: 15,
    historyRetentionDays: 5,
    port: 3000,
    host: '0.0.0.0'
};

function bool(value, fallback) {
    if (value === undefined || value === '') return fallback;
    return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

function num(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function loadConfig() {
    const errors = [];

    const config = {
        // TIMEZONE is preferred; TZ is honoured because hosts commonly set it.
        timezone: process.env.TIMEZONE || process.env.TZ || DEFAULTS.timezone,
        mongoUri: process.env.MONGODB_URI || null,
        legacyHistoryFile: DEFAULTS.legacyHistoryFile,
        legacyPollsFile: DEFAULTS.legacyPollsFile,
        lockFile: process.env.LOCK_FILE || DEFAULTS.lockFile,
        // Send history older than this is deleted once a day, to keep the
        // MongoDB collection from growing without bound.
        historyRetentionDays: num(process.env.SEND_HISTORY_RETENTION_DAYS, DEFAULTS.historyRetentionDays),
        sessionPath: process.env.SESSION_PATH || DEFAULTS.sessionPath,
        catchUp: {
            enabled: bool(process.env.CATCHUP_ENABLED, DEFAULTS.catchUpEnabled),
            graceHours: num(process.env.CATCHUP_GRACE_HOURS, DEFAULTS.catchUpGraceHours)
        },
        retry: {
            attempts: num(process.env.RETRY_ATTEMPTS, DEFAULTS.retryAttempts),
            delayMinutes: num(process.env.RETRY_DELAY_MINUTES, DEFAULTS.retryDelayMinutes)
        },
        server: {
            enabled: bool(process.env.SERVER_ENABLED, true),
            port: num(process.env.PORT, DEFAULTS.port),
            // Behind nginx, set HOST=127.0.0.1 so the app cannot be reached
            // directly on its port even if a firewall rule lapses. Platforms
            // that route to a container need 0.0.0.0, which is the default.
            host: process.env.HOST || DEFAULTS.host
        },
        // Protects the admin UI and API. Unset means open - fine locally, not
        // fine on a public URL.
        adminToken: process.env.ADMIN_TOKEN || null,

        // Email alerts when a poll exhausts its retries (Resend).
        alerts: {
            apiKey: process.env.RESEND_API_KEY || null,
            from: process.env.ALERT_EMAIL_FROM || 'Poll Bot <onboarding@resend.dev>',
            to: process.env.ALERT_EMAIL_TO || '',
            throttleMinutes: num(process.env.ALERT_THROTTLE_MINUTES, DEFAULTS.alertThrottleMinutes),
            // Used to put a "resend" link in the alert email. Render injects
            // RENDER_EXTERNAL_URL automatically, so a deploy there needs no
            // manual round trip to discover its own address.
            dashboardUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || null
        }
    };

    if (!isValidTimezone(config.timezone)) {
        errors.push(
            `TIMEZONE "${config.timezone}" is not a valid IANA zone (e.g. "Asia/Kolkata").`
        );
    }

    if (config.catchUp.graceHours < 0) {
        errors.push('CATCHUP_GRACE_HOURS must be zero or greater.');
    }

    if (config.retry.attempts < 1) {
        errors.push('RETRY_ATTEMPTS must be at least 1.');
    }

    // Polls, history and the session all live in Mongo - there is no file
    // fallback, so this is required rather than optional.
    if (!config.mongoUri) {
        errors.push(
            'MONGODB_URI is required - polls, send history and the WhatsApp session ' +
            'are all stored in MongoDB. See .env.example.'
        );
    }

    // Half-configured alerting is worth flagging: it looks enabled but is not.
    const hasKey = Boolean(config.alerts.apiKey);
    const hasRecipient = Boolean(config.alerts.to.trim());
    if (hasKey !== hasRecipient) {
        errors.push(
            'WARN: email alerts need both RESEND_API_KEY and ALERT_EMAIL_TO - ' +
            `only ${hasKey ? 'RESEND_API_KEY' : 'ALERT_EMAIL_TO'} is set, so alerts are off.`
        );
    }

    return { config, errors };
}

// Warnings are prefixed WARN: and must not block startup.
const isFatal = (message) => !message.startsWith('WARN:');

module.exports = { loadConfig, isFatal, MAX_POLL_OPTIONS, DEFAULTS };
