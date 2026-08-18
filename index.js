'use strict';

// Load .env before anything reads process.env. Real hosts set these in their
// own dashboard; .env is for local runs and is never committed.
require('dotenv').config();

const path = require('path');

const { loadConfig, isFatal } = require('./lib/config');
const { History } = require('./lib/history');
const { PollStore } = require('./lib/pollStore');
const { WhatsAppBot } = require('./lib/whatsapp');
const { Scheduler, chatsOf } = require('./lib/scheduler');
const { acquireLock } = require('./lib/lock');
const { Notifier } = require('./lib/notifier');
const { connect, disconnect } = require('./lib/db');
const { createServer } = require('./lib/server');

const startedAt = Date.now();

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(`--${name}`);
const flagValue = (name) => {
    const inline = args.find((a) => a.startsWith(`--${name}=`));
    if (inline) return inline.split('=').slice(1).join('=');
    const index = args.indexOf(`--${name}`);
    return index !== -1 ? args[index + 1] : undefined;
};

const MODE = {
    check: hasFlag('check'),
    list: hasFlag('list'),
    now: hasFlag('now'),
    dryRun: hasFlag('dry-run'),
    help: hasFlag('help') || hasFlag('h')
};

if (MODE.help) {
    printUsage();
    process.exit(0);
}

// ---------------------------------------------------------------- config

const { config, errors } = loadConfig();
errors.forEach((e) => (isFatal(e) ? console.error('ERROR: ' + e) : console.warn(e)));

if (!config || errors.some(isFatal)) {
    console.error('\nFix the environment variables and try again. See .env.example.');
    process.exit(1);
}

// Polls, history and the WhatsApp session all live in MongoDB. Nothing
// persistent is written to disk, so an ephemeral host survives a restart.
const history = new History({ legacyFile: config.legacyHistoryFile });
const pollStore = new PollStore({
    defaultTimezone: config.timezone,
    legacyFile: config.legacyPollsFile
});

const notifier = new Notifier(config.alerts);
const bot = new WhatsAppBot({ sessionPath: config.sessionPath });
const scheduler = new Scheduler({ bot, config, history, pollStore, notifier });

// Any edit from the UI re-registers the cron tasks immediately.
pollStore.onChange(() => scheduler.reload());

/** Open the shared connection and prepare both stores. */
async function initStores() {
    const mongoose = await connect(config.mongoUri);
    history.mongoose = mongoose;
    pollStore.mongoose = mongoose;
    bot.mongoose = mongoose;
    await history.init();
    await pollStore.init();
}

// ---------------------------------------------------------------- shutdown

let shuttingDown = false;
let server = null;
let releaseLock = null;

async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n--- SHUTTING DOWN ---');

    scheduler.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    await bot.stop();
    await disconnect();
    if (releaseLock) releaseLock();

    process.exit(exitCode);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// A rejection is usually recoverable - log it and keep the scheduler running.
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason && (reason.stack || reason));
});

// An uncaught exception is NOT recoverable and must never be swallowed. A
// half-dead process keeps its old polls in memory and goes on firing them
// alongside any replacement you start - which means duplicate polls sent to
// chats you already edited away from.
process.on('uncaughtException', (err) => {
    console.error('\nFATAL - uncaught exception, shutting down:');
    console.error(err && (err.stack || err));
    shutdown(1);
});

// ---------------------------------------------------------------- modes

main().catch(async (err) => {
    console.error('\nFATAL:', err && (err.stack || err));
    await shutdown(1);
});

async function main() {
    // --check needs no WhatsApp session, but it does read polls from Mongo.
    if (MODE.check) {
        await initStores();
        console.log(`Timezone: ${config.timezone}`);
        console.log(`Storage:  MongoDB (polls + history + session)`);
        console.log(`Catch-up: ${config.catchUp.enabled ? `on (${config.catchUp.graceHours}h grace)` : 'off'}`);
        console.log(`Admin UI: ${config.adminToken ? 'token protected' : 'OPEN (no ADMIN_TOKEN set)'}`);
        console.log(`Alerts:   ${notifier.enabled
            ? `on -> ${notifier.to.join(', ')} (throttle ${config.alerts.throttleMinutes}m)`
            : 'off (set RESEND_API_KEY and ALERT_EMAIL_TO)'}`);
        console.log(`\n${pollStore.all().length} poll(s) configured:`);
        pollStore.all().forEach((p) => {
            console.log(`  ${p.id}  ->  ${p.chats.join(', ') || '(no chats)'}`);
        });
        scheduler.describe().forEach((line) => console.log('  ' + line));
        console.log('\nConfiguration is valid.');
        await disconnect();
        process.exit(0);
    }

    // Every remaining mode opens the WhatsApp session, so only one may run.
    const lock = acquireLock(config.lockFile);
    if (!lock.ok) {
        console.error(`\nERROR: another instance is already running (pid ${lock.pid}, started ${lock.startedAt}).`);
        console.error('Two instances share one WhatsApp session and would send every poll twice.');
        console.error(`Stop that process first, or delete ${path.resolve(config.lockFile)} if you are sure it is gone.`);
        process.exit(1);
    }
    releaseLock = lock.release;

    // Mongo holds the polls, the history and the session, so it has to be up
    // before the WhatsApp client is started.
    await initStores();

    if (MODE.list) {
        await bot.start();
        const targets = await bot.listTargets();
        const channels = targets.filter((t) => t.kind === 'channel');
        const groups = targets.filter((t) => t.kind === 'group');

        console.log(`\nCHANNELS (${channels.length}):`);
        channels.forEach((c) => console.log(`  "${c.name}"  [${c.membershipType || 'unknown'}]  ${c.id}`));
        console.log(`\nGROUPS (${groups.length}):`);
        groups.forEach((g) => console.log(`  "${g.name}"${g.announceOnly ? '  [admins only]' : ''}  ${g.id}`));
        console.log('\nCopy a name exactly as shown into a poll\'s "chat".');

        await shutdown(0);
        return;
    }

    if (MODE.now || MODE.dryRun) {
        const poll = selectPoll();
        await bot.start();

        if (MODE.dryRun) {
            console.log(`\n--- DRY RUN: nothing sent ---`);
            console.log(`Poll:     ${poll.id}`);
            console.log(`Question: ${poll.question}`);
            console.log(`Options:  ${poll.options.join(', ')}`);
            console.log('Targets:');
            for (const chat of chatsOf(poll)) {
                try {
                    const target = await bot.resolveTarget(chat);
                    console.log(`  OK    ${target.kind} "${target.name}" (${target.id})`);
                } catch (err) {
                    console.log(`  FAIL  "${chat}" - ${err.message}`);
                }
            }
            await shutdown(0);
            return;
        }

        // A manual --now is its own occurrence, so it never collides with a
        // scheduled slot in the history.
        await scheduler.fire(poll, new Date(), { late: false });
        await shutdown(0);
        return;
    }

    await runScheduler();
}

/** Resolve which poll a one-shot run should use. */
function selectPoll() {
    const polls = pollStore.all();
    const requested = flagValue('poll');

    if (requested) {
        const match = pollStore.get(requested);
        if (!match) {
            console.error(`ERROR: no poll with id "${requested}".`);
            console.error('Available: ' + polls.map((p) => p.id).join(', '));
            process.exit(1);
        }
        return match;
    }

    const enabled = pollStore.enabled();
    if (enabled.length === 1) return enabled[0];

    console.error('ERROR: more than one poll is configured - pick one with --poll=<id>.');
    console.error('Available: ' + polls.map((p) => p.id).join(', '));
    process.exit(1);
}

/** Long-running mode: web UI + API + WhatsApp session + cron tasks. */
async function runScheduler() {
    // Bind the port FIRST. A hosting platform waits for a listening port to
    // consider the deploy live, and the WhatsApp login below takes ~40s. It
    // also means the UI is reachable in time to show the QR code.
    if (config.server.enabled) {
        server = createServer({ bot, scheduler, history, pollStore, config, notifier, startedAt });
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(config.server.port, config.server.host, resolve);
        });
        console.log(`Web UI:  http://${config.server.host}:${config.server.port}`);
        console.log(`Health:  http://localhost:${config.server.port}/health`);
        if (!config.adminToken) {
            console.warn('WARNING: ADMIN_TOKEN is not set - the UI and API are unauthenticated.');
        }
    }

    // Register cron tasks now so the UI can show real next-run times, but hold
    // catch-up until the client is ready - otherwise every missed poll would be
    // recorded as failed the moment we boot.
    await scheduler.start({ catchUp: false });

    try {
        await bot.startOnce();
    } catch (err) {
        console.error('\nERROR: WhatsApp client failed to start:', err.message);

        // A ProtocolError on a trivial evaluate means the renderer stopped
        // answering, which on a small box is almost always memory pressure -
        // usually orphaned Chromium trees from earlier failed attempts.
        if (/ProtocolError|Runtime\.evaluate|protocolTimeout/i.test(err.message || '')) {
            console.error('Chromium stopped responding to the devtools protocol.');
            console.error('Check for leftover browsers:  pgrep -c chrome');
            console.error('And free memory:              free -m');
        }

        console.error('The web UI stays up - open it and use Reconnect.');
        return;
    }

    await scheduler.runCatchUp();
    console.log('\nRunning. Press Ctrl+C to stop.');
}

function printUsage() {
    console.log(`
WhatsApp Poll Bot

  node index.js                  Start the web UI + scheduler (default; use this to deploy)
  node index.js --check          Validate config and print next run times (no WhatsApp login)
  node index.js --list           List every group and channel with its exact name
  node index.js --now --poll=ID  Send one poll immediately
  node index.js --dry-run --poll=ID
                                 Resolve the target and print what would be sent
  node index.js --help           This message

  --poll=ID may be omitted when exactly one poll is enabled.

  Polls are created and edited in the web UI and stored in data/polls.json.
  Everything else is configured with environment variables - see .env.example.
`);
}
