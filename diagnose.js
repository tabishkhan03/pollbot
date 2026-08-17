// Diagnostic runner: shows WHY the client never reaches "ready".
// Run: node diagnose.js
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const lockPath = path.join(__dirname, 'sessions', 'session', 'SingletonLock');
if (fs.existsSync(lockPath)) { try { fs.unlinkSync(lockPath); } catch (e) { } }

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: './sessions' }),
    puppeteer: {
        headless: false,               // watch what WhatsApp Web actually shows
        handleSIGINT: false,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    }
});

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

client.on('qr', (qr) => { log('QR received'); qrcode.generate(qr, { small: true }); });
client.on('loading_screen', (p, m) => log('LOADING_SCREEN', p, m));
client.on('change_state', (s) => log('CHANGE_STATE', s));
client.on('auth_failure', (m) => log('AUTH_FAILURE', m));
client.on('disconnected', (r) => log('DISCONNECTED', r));
client.on('ready', () => log('READY <-- this is what is missing'));

client.on('authenticated', async () => {
    log('AUTHENTICATED');

    // Surface anything the page throws (exposeFunction errors surface here)
    try {
        client.pupPage.on('pageerror', (e) => log('PAGE ERROR:', e.message));
        client.pupPage.on('error', (e) => log('PAGE CRASH:', e.message));
        client.pupPage.on('console', (m) => {
            if (m.type() === 'error' || m.type() === 'warning') log(`PAGE ${m.type()}:`, m.text().slice(0, 300));
        });
    } catch (e) { log('could not attach page listeners:', e.message); }

    // Poll for the injection that must succeed before "ready" fires
    const timer = setInterval(async () => {
        try {
            const s = await client.pupPage.evaluate(() => ({
                version: window.Debug && window.Debug.VERSION,
                authStore: typeof window.AuthStore,
                store: typeof window.Store,
                wwebjs: typeof window.WWebJS,
                appState: window.AuthStore && window.AuthStore.AppState && window.AuthStore.AppState.state,
                hasSynced: window.AuthStore && window.AuthStore.AppState && window.AuthStore.AppState.hasSynced
            }));
            log('page state:', JSON.stringify(s));
            if (s.store === 'object' && s.wwebjs === 'object') {
                log('Store + WWebJS are injected — ready should follow.');
            }
        } catch (e) {
            log('evaluate failed:', e.message);
        }
    }, 5000);

    setTimeout(() => { clearInterval(timer); log('--- diagnostic window over, leaving browser open ---'); }, 120000);
});

process.on('unhandledRejection', (r) => log('UNHANDLED REJECTION:', r && (r.stack || r)));
process.on('uncaughtException', (e) => log('UNCAUGHT EXCEPTION:', e.stack || e));

log('initializing...');
client.initialize().catch((e) => log('initialize() REJECTED:', e && (e.stack || e)));
