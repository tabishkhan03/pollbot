const { Client, LocalAuth, Poll } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

// Check if config.js exists, otherwise show a helpful error
const configPath = path.join(__dirname, 'config.js');
if (!fs.existsSync(configPath)) {
    console.error('ERROR: config.js not found!');
    console.log('Please copy config.template.js to config.js and fill in your details:');
    console.log('cp config.template.js config.js');
    process.exit(1);
}

const config = require('./config');

// Clean up Puppeteer singleton lock before starting to prevent "browser already running" errors
const cleanLock = () => {
    const lockPath = path.join(__dirname, 'sessions', 'session', 'SingletonLock');
    if (fs.existsSync(lockPath)) {
        try {
            fs.unlinkSync(lockPath);
            console.log('Removed old browser lock file.');
        } catch (err) {
            console.error('Found a lock file, but could not remove it. It might be in use.');
        }
    }
};

cleanLock();

// Initialize WhatsApp client with local authentication persistence
const client = new Client({
    authStrategy: new LocalAuth({
        dataPath: './sessions'
    }),
    puppeteer: {
        handleSIGINT: false,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zebra-stripes',
            '--gpu-process-prelaunch',
            '--disable-gpu-sandbox',
            '--disable-software-rasterizer'
        ]
    }
});

client.on('qr', (qr) => {
    console.log('--- SCAN THE QR CODE BELOW WITH WHATSAPP ---');
    qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => {
    console.log('--- AUTHENTICATED SUCCESSFULLY ---');
});

client.on('ready', async () => {
    console.log('--- WHATSAPP BOT IS READY ---');

    if (process.argv.includes('--now')) {
        console.log('Running in "One-Shot" mode...');
        await sendPoll();
        await shutdown();
    } else {
        console.log('--- ACTION REQUIRED ---');
        console.log('To send the poll, please run with the --now flag:');
        console.log('node index.js --now');
        console.log('------------------------');
        await shutdown();
    }
});

client.on('auth_failure', (msg) => {
    console.error('--- AUTHENTICATION FAILURE ---', msg);
});

// Function to find the group and send the poll
async function sendPoll() {
    console.log(`Searching for chat: "${config.groupName}"...`);

    try {
        const chats = await client.getChats();
        const targetChat = chats.find(
            (chat) => (chat.isGroup || chat.isChannel) && chat.name === config.groupName
        );

        if (targetChat) {
            if (targetChat.isChannel && targetChat.isReadOnly) {
                console.error(`ERROR: Channel "${config.groupName}" is read-only for this account.`);
                return;
            }

            const pollMessage = new Poll(config.pollQuestion, config.pollOptions, {
                allowMultipleAnswers: config.allowMultipleAnswers
            });

            const message = await targetChat.sendMessage(pollMessage);
            const chatLabel = targetChat.isChannel ? 'channel' : 'group';
            console.log(`--- POLL SENT TO ${chatLabel.toUpperCase()} "${config.groupName}" ---`);
            console.log('Message ID:', message.id._serialized);

            // Wait for the message to be acknowledged by the server (ACK > 0)
            console.log('Waiting for server acknowledgement...');
            await waitForAck(message);

            console.log('--- POLL CONFIRMED BY SERVER ---');
            console.log(`- Final Ack Status: ${message.ack}`);
            console.log(`- Timestamp: ${new Date(message.timestamp * 1000).toLocaleString()}`);
        } else {
            console.error(`ERROR: Chat "${config.groupName}" was NOT found.`);
            console.error('Tip: Channels are not groups. Confirm the name matches exactly.');
        }
    } catch (error) {
        console.error('An error occurred during sendPoll:', error);
    }
}

// Helper to wait for message ACK (1 = Sent, 2 = Delivered)
async function waitForAck(message, timeout = 30000) {
    return new Promise((resolve) => {
        const timeoutId = setTimeout(() => {
            console.warn('Warning: Server acknowledgement timed out after 30s.');
            client.off('message_ack', listener);
            resolve();
        }, timeout);

        const listener = (msg) => {
            if (msg.id._serialized === message.id._serialized && msg.ack > 0) {
                console.log(`Server ACK received: ${msg.ack}`);
                clearTimeout(timeoutId);
                client.off('message_ack', listener);
                resolve();
            }
        };

        client.on('message_ack', listener);

        // Final fallback: if it's already acked, resolve immediately
        if (message.ack > 0) {
            clearTimeout(timeoutId);
            client.off('message_ack', listener);
            resolve();
        }
    });
}

// Graceful shutdown handler
const shutdown = async () => {
    console.log('\n--- SHUTTING DOWN ---');
    await client.destroy();
    process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Start the client
console.log('Initializing WhatsApp client...');
client.initialize();
