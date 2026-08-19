'use strict';

/**
 * DIAGNOSTIC build of the standalone WhatsApp test.
 *
 * Isolated from production: its own LocalAuth dataPath (./sessions-test), no
 * MongoDB, no RemoteAuth. Running it cannot disturb the live bot.
 *
 *   node test-whatsapp.js
 *
 * whatsapp-web.js 1.34.7 inject() blocks at src/Client.js:146:
 *
 *   const needAuthentication = await this.pupPage.evaluate(async () => {
 *       let state = window.require('WAWebSocketModel').Socket.state;
 *       if (state === 'OPENING' || 'UNLAUNCHED' || 'PAIRING') {
 *           await new Promise(r => Socket.on('change:state', ...));   // <- forever
 *       }
 *   });
 *
 * That page-side promise is AWAITING, not spinning, so the renderer stays free.
 * We therefore poll the same page from a second evaluate and watch the exact
 * values inject() is blocked on.
 */
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const CHROME_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/google-chrome';
const PROBE_EVERY_MS = 5000;
const GIVE_UP_AFTER_MS = Number(process.env.DIAG_TIMEOUT_MS) || 300000;

const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + 's';
const log = (...a) => console.log('[' + el() + ']', ...a);

const seen = [];
const mark = (name, extra) => {
    seen.push({ at: el(), name });
    log('EVENT  ' + name + (extra ? '  ' + extra : ''));
};

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: './sessions-test' }),
    puppeteer: {
        executablePath: CHROME_PATH,
        handleSIGINT: false,
        protocolTimeout: Number(process.env.PUPPETEER_PROTOCOL_TIMEOUT) || 300000,
        args: [
            '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas', '--no-first-run', '--disable-gpu-sandbox',
            '--disable-software-rasterizer', '--disable-gpu', '--disable-extensions',
            '--disable-background-networking', '--disable-sync', '--mute-audio',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding'
        ]
    }
});

log('Chrome:', CHROME_PATH);
log('whatsapp-web.js:', require('whatsapp-web.js/package.json').version);

client.on('qr', (qr) => {
    mark('qr', '(scan it, or the socket stays UNPAIRED forever)');
    qrcode.generate(qr, { small: true });
});
client.on('loading_screen', (p, m) => mark('loading_screen', p + '% ' + (m || '')));
client.on('authenticated', () => mark('authenticated'));
client.on('auth_failure', (m) => mark('auth_failure', m));
client.on('change_state', (s) => mark('change_state', s));
client.on('disconnected', (r) => mark('disconnected', r));
client.on('ready', () => {
    mark('ready');
    log('*** READY - whatsapp-web.js 1.34.7 IS compatible with this WhatsApp Web build. ***');
    finish(0);
});

/**
 * Everything inject() depends on, read from the page while inject() is blocked.
 * Each field is guarded separately so one missing module cannot blank the rest.
 */
async function probe(page) {
    return page.evaluate(() => {
        const out = {};
        const attempt = (key, fn) => {
            try { out[key] = fn(); } catch (e) { out[key] = 'ERR: ' + e.message; }
        };

        attempt('waVersion', () => (window.Debug && window.Debug.VERSION) || null);
        attempt('hasRequire', () => typeof window.require);
        attempt('socketState', () => window.require('WAWebSocketModel').Socket.state);
        attempt('authStore', () => (window.AuthStore ? 'present' : 'absent'));
        attempt('appState', () => window.AuthStore && window.AuthStore.AppState &&
            window.AuthStore.AppState.state);
        attempt('hasSynced', () => window.AuthStore && window.AuthStore.AppState &&
            window.AuthStore.AppState.hasSynced);
        attempt('store', () => typeof window.Store);
        attempt('wwebjs', () => typeof window.WWebJS);
        attempt('title', () => document.title);
        // A canvas still on screen usually means an unscanned QR.
        attempt('canvasCount', () => document.querySelectorAll('canvas').length);
        attempt('bodyHint', () => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 90));
        return out;
    });
}

let lastLine = '';
async function startProbing() {
    // pupPage is assigned partway through initialize().
    while (!client.pupPage && Date.now() - t0 < GIVE_UP_AFTER_MS) {
        await new Promise((r) => setTimeout(r, 500));
    }
    if (!client.pupPage) return log('pupPage never appeared - Chrome/page never came up.');

    log('page attached, probing every ' + PROBE_EVERY_MS / 1000 + 's');

    client.pupPage.on('pageerror', (e) => log('PAGE ERROR:', e.message));
    client.pupPage.on('error', (e) => log('PAGE CRASH:', e.message));
    client.pupPage.on('console', (m) => {
        if (m.type() === 'error') log('PAGE console.error:', m.text().slice(0, 200));
    });

    const timer = setInterval(async () => {
        try {
            const p = await probe(client.pupPage);
            const line = [
                'socket=' + p.socketState,
                'appState=' + p.appState,
                'hasSynced=' + p.hasSynced,
                'Store=' + p.store,
                'WWebJS=' + p.wwebjs
            ].join('  ');

            // Print the full picture only when something actually moved.
            if (line !== lastLine) {
                lastLine = line;
                log('PROBE  ' + line);
                log('       waVersion=' + p.waVersion + '  require=' + p.hasRequire +
                    '  AuthStore=' + p.authStore + '  canvases=' + p.canvasCount +
                    '  title=' + JSON.stringify(p.title));
                if (p.bodyHint) log('       screen: ' + JSON.stringify(p.bodyHint));
            } else {
                log('PROBE  (unchanged) ' + line);
            }
        } catch (e) {
            log('PROBE FAILED:', e.message,
                '<- renderer not answering; a resource problem, not compatibility');
        }
    }, PROBE_EVERY_MS);

    setTimeout(() => { clearInterval(timer); verdict(); finish(1); }, GIVE_UP_AFTER_MS);
}

function verdict() {
    console.log('\n================= DIAGNOSIS =================');
    console.log('Events seen, in order:');
    seen.forEach((s) => console.log('  ' + s.at + '  ' + s.name));

    const got = (n) => seen.some((s) => s.name === n);
    console.log('\nRead the LAST probe line above:');
    console.log('  socket=UNPAIRED / UNPAIRED_IDLE');
    console.log('      -> nobody scanned the QR. inject() is waiting for you, not broken.');
    console.log('  socket=OPENING / PAIRING and never changing');
    console.log('      -> QR was scanned but pairing never completed: network or');
    console.log('         WhatsApp-side, still NOT a library incompatibility.');
    console.log('  socket=CONNECTED but hasSynced stays false and authenticated never fires');
    console.log('      -> WhatsApp Web changed under whatsapp-web.js 1.34.7. A real');
    console.log('         incompatibility; quote the waVersion above when reporting it.');
    console.log('  require=undefined, or socketState=ERR: ...');
    console.log('      -> WhatsApp Web moved/renamed its internals: incompatibility.');
    console.log('  PROBE FAILED repeatedly');
    console.log('      -> renderer unresponsive: resource exhaustion, not compatibility.');
    if (!got('qr') && !got('authenticated')) {
        console.log('\nNOTE: neither qr nor authenticated fired - it never reached the');
        console.log('      authentication stage at all.');
    }
    console.log('============================================\n');
}

let finished = false;
async function finish(code) {
    if (finished) return;
    finished = true;
    try { await client.destroy(); } catch (e) { /* already gone */ }
    process.exit(code);
}

process.on('SIGINT', () => { verdict(); finish(0); });
process.on('unhandledRejection', (r) => log('UNHANDLED REJECTION:', r && (r.message || r)));

startProbing();
client.initialize().catch(async (err) => {
    log('INITIALIZE FAILED:', err && (err.stack || err));
    verdict();
    finish(1);
});
