'use strict';

/**
 * Standalone WhatsApp connectivity test.
 *
 * Deliberately isolated from production: it uses its own LocalAuth dataPath
 * (./sessions-test) and never touches MongoDB or the RemoteAuth session, so
 * running it cannot disturb a live bot.
 *
 *   node test-whatsapp.js
 */
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const CHROME_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/google-chrome';

const client = new Client({
    // Separate session directory - never the production one.
    authStrategy: new LocalAuth({ dataPath: './sessions-test' }),
    puppeteer: {
        executablePath: CHROME_PATH,
        handleSIGINT: false,
        protocolTimeout: Number(process.env.PUPPETEER_PROTOCOL_TIMEOUT) || 300000,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--disable-gpu-sandbox',
            '--disable-software-rasterizer',
            '--disable-gpu',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-sync',
            '--mute-audio',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding'
        ]
    }
});

console.log('>>> Using Chrome at:', CHROME_PATH);

client.on('qr', (qr) => {
    console.log('>>> QR EVENT');
    qrcode.generate(qr, { small: true });
});

client.on('loading_screen', (percent, message) => {
    console.log(`>>> LOADING ${percent}% ${message || ''}`);
});

client.on('authenticated', () => console.log('>>> AUTHENTICATED'));
client.on('auth_failure', (msg) => console.error('>>> AUTH FAILURE', msg));
client.on('change_state', (state) => console.log('>>> STATE', state));
client.on('disconnected', (reason) => console.error('>>> DISCONNECTED', reason));

client.on('ready', async () => {
    console.log('>>> READY - Chrome and WhatsApp Web are both working.');
    await client.destroy();
    process.exit(0);
});

process.on('SIGINT', async () => {
    await client.destroy().catch(() => {});
    process.exit(0);
});

client.initialize().catch(async (err) => {
    console.error('>>> INITIALIZE FAILED:', err && (err.stack || err));
    await client.destroy().catch(() => {});
    process.exit(1);
});
