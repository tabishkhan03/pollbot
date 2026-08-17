'use strict';

const cron = require('node-cron');

const MAX_POLL_OPTIONS = 12;
const MIN_POLL_OPTIONS = 2;
const ID_PATTERN = /^[-_a-zA-Z0-9]+$/;

/**
 * Resolve the chat list for a poll.
 *
 * Accepts `chats: []` (canonical), a bare `chats: "name"`, or the legacy single
 * `chat: "name"` written before multi-chat support. Duplicates are dropped
 * case-insensitively - sending the same poll twice to one group is never wanted.
 *
 * There is no fallback to a default chat: an empty list stays empty so it fails
 * validation loudly, instead of quietly sending somewhere the user did not pick.
 */
function toChatList(poll) {
    let list = [];

    if (Array.isArray(poll.chats)) list = poll.chats;
    else if (typeof poll.chats === 'string') list = [poll.chats];
    else if (typeof poll.chat === 'string') list = [poll.chat];

    const seen = new Set();
    const out = [];
    for (const entry of list) {
        if (typeof entry !== 'string' || !entry.trim()) continue;
        const value = entry.trim();
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
    }

    return out;
}

/**
 * One definition of what a valid poll looks like, shared by config seeding and
 * the HTTP API, so the frontend cannot write something the scheduler chokes on.
 */
function validatePoll(poll, { existingIds = [] } = {}) {
    const errors = [];

    if (!poll || typeof poll !== 'object') {
        return ['Poll must be an object.'];
    }

    if (!poll.id || typeof poll.id !== 'string') {
        errors.push('An id is required.');
    } else if (!ID_PATTERN.test(poll.id)) {
        errors.push('Id may only contain letters, numbers, hyphens and underscores.');
    } else if (existingIds.includes(poll.id)) {
        errors.push(`Id "${poll.id}" is already used.`);
    }

    if (!poll.schedule || typeof poll.schedule !== 'string') {
        errors.push('A cron schedule is required, e.g. "45 12 * * 5".');
    } else if (!cron.validate(poll.schedule)) {
        errors.push(`"${poll.schedule}" is not a valid cron expression.`);
    }

    if (!toChatList(poll).length) {
        errors.push('Select at least one group or channel to send to.');
    }

    if (!poll.question || typeof poll.question !== 'string' || !poll.question.trim()) {
        errors.push('A question is required.');
    }

    const options = poll.options;
    if (!Array.isArray(options)) {
        errors.push('Options must be a list.');
    } else {
        const cleaned = options.filter((o) => typeof o === 'string' && o.trim());
        if (cleaned.length < MIN_POLL_OPTIONS) {
            errors.push(`At least ${MIN_POLL_OPTIONS} non-empty options are required.`);
        }
        if (cleaned.length > MAX_POLL_OPTIONS) {
            errors.push(`WhatsApp allows at most ${MAX_POLL_OPTIONS} options.`);
        }
        const seen = new Set();
        for (const option of cleaned) {
            const key = option.trim().toLowerCase();
            if (seen.has(key)) {
                errors.push(`Duplicate option "${option.trim()}".`);
                break;
            }
            seen.add(key);
        }
    }

    if (poll.timezone && !isValidTimezone(poll.timezone)) {
        errors.push(`"${poll.timezone}" is not a valid IANA timezone.`);
    }

    return errors;
}

/** Fill in defaults and trim, producing the shape the scheduler expects. */
function normalizePoll(poll, { defaultTimezone } = {}) {
    return {
        id: String(poll.id).trim(),
        enabled: poll.enabled !== false,
        schedule: String(poll.schedule).trim(),
        chats: toChatList(poll),
        question: String(poll.question).trim(),
        options: (Array.isArray(poll.options) ? poll.options : [])
            .filter((o) => typeof o === 'string' && o.trim())
            .map((o) => o.trim()),
        allowMultipleAnswers: poll.allowMultipleAnswers === true,
        timezone: poll.timezone || defaultTimezone
    };
}

function isValidTimezone(tz) {
    try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
    } catch (err) {
        return false;
    }
}

module.exports = {
    validatePoll,
    normalizePoll,
    toChatList,
    isValidTimezone,
    MAX_POLL_OPTIONS,
    MIN_POLL_OPTIONS
};
