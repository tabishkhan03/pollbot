'use strict';

const QRCode = require('qrcode');
const { CronExpressionParser } = require('cron-parser');

const MAX_BODY_BYTES = 256 * 1024;

/**
 * JSON API behind the web UI. Returns true when it handled the request.
 *
 * Everything under /api requires the admin token when one is configured;
 * /health deliberately does not, so a keep-alive ping needs no secret.
 */
async function handleApi(req, res, ctx) {
    const { pathname, query } = ctx;
    if (!pathname.startsWith('/api/')) return false;

    if (!isAuthorized(req, ctx.config)) {
        send(res, 401, { error: 'Unauthorized. Set the admin token in the UI.' });
        return true;
    }

    const { bot, scheduler, history, pollStore, config, notifier } = ctx;
    const method = req.method || 'GET';

    try {
        // ---------------------------------------------------------- status
        if (pathname === '/api/status' && method === 'GET') {
            send(res, 200, {
                status: bot.ready ? 'ok' : 'degraded',
                uptimeSeconds: Math.round((Date.now() - ctx.startedAt) / 1000),
                startedAt: new Date(ctx.startedAt).toISOString(),
                now: new Date().toISOString(),
                timezone: config.timezone,
                catchUp: config.catchUp,
                alerts: notifier ? notifier.status() : { enabled: false },
                whatsapp: bot.status(),
                polls: scheduler.summary()
            });
            return true;
        }

        if (pathname === '/api/alerts/test' && method === 'POST') {
            if (!notifier || !notifier.enabled) {
                send(res, 400, {
                    error: 'Email alerts are not configured. Set RESEND_API_KEY and ALERT_EMAIL_TO.'
                });
                return true;
            }
            try {
                const result = await notifier.sendTest();
                send(res, 200, result);
            } catch (err) {
                send(res, 502, { error: err.message });
            }
            return true;
        }

        // ------------------------------------------------------------- qr
        if (pathname === '/api/qr' && method === 'GET') {
            if (bot.ready) {
                send(res, 200, { needsQr: false, linked: true, state: bot.state });
                return true;
            }
            if (!bot.lastQr) {
                send(res, 200, { needsQr: false, linked: false, state: bot.state });
                return true;
            }
            const dataUrl = await QRCode.toDataURL(bot.lastQr, { margin: 1, width: 320 });
            send(res, 200, {
                needsQr: true,
                linked: false,
                state: bot.state,
                generatedAt: bot.lastQrAt,
                dataUrl
            });
            return true;
        }

        if (pathname === '/api/auth/restart' && method === 'POST') {
            // Do not await: reconnecting takes ~40s and the UI polls /api/status.
            bot.restart().catch((err) => console.error('Restart failed:', err.message));
            send(res, 202, { message: 'Restarting WhatsApp client.' });
            return true;
        }

        if (pathname === '/api/auth/logout' && method === 'POST') {
            bot.logout().catch((err) => console.error('Logout failed:', err.message));
            send(res, 202, { message: 'Logging out. A new QR code will appear shortly.' });
            return true;
        }

        // ---------------------------------------------------------- polls
        if (pathname === '/api/polls' && method === 'GET') {
            send(res, 200, { polls: scheduler.summary() });
            return true;
        }

        if (pathname === '/api/polls' && method === 'POST') {
            const body = await readJson(req);
            const { poll, errors } = await pollStore.create(body);
            if (errors) {
                send(res, 400, { errors });
                return true;
            }
            send(res, 201, { poll });
            return true;
        }

        const pollMatch = pathname.match(/^\/api\/polls\/([^/]+)$/);
        if (pollMatch) {
            const id = decodeURIComponent(pollMatch[1]);

            if (method === 'GET') {
                const poll = pollStore.get(id);
                if (!poll) {
                    send(res, 404, { error: `No poll with id "${id}".` });
                    return true;
                }
                send(res, 200, { poll });
                return true;
            }

            if (method === 'PUT' || method === 'PATCH') {
                const body = await readJson(req);
                const { poll, errors } = await pollStore.update(id, body);
                if (errors) {
                    send(res, 400, { errors });
                    return true;
                }
                send(res, 200, { poll });
                return true;
            }

            if (method === 'DELETE') {
                const { poll, errors } = await pollStore.remove(id);
                if (errors) {
                    send(res, 404, { errors });
                    return true;
                }
                send(res, 200, { poll });
                return true;
            }
        }

        // Manual send. Uses `now` as its own occurrence so it never collides
        // with a scheduled slot in the history.
        const sendMatch = pathname.match(/^\/api\/polls\/([^/]+)\/send$/);
        if (sendMatch && method === 'POST') {
            const id = decodeURIComponent(sendMatch[1]);
            const poll = pollStore.get(id);
            if (!poll) {
                send(res, 404, { error: `No poll with id "${id}".` });
                return true;
            }
            if (!bot.ready) {
                send(res, 503, { error: 'WhatsApp client is not ready.' });
                return true;
            }
            const result = await scheduler.fire(poll, new Date(), { late: false });
            // A partial success is still a 200 - the per-chat detail is in the
            // body. Only a total failure is an error.
            if (result && result.error && !result.sent) {
                send(res, 500, { error: result.error, result });
                return true;
            }
            send(res, 200, { result });
            return true;
        }

        // ---------------------------------------------------------- chats
        if (pathname === '/api/chats' && method === 'GET') {
            if (!bot.ready) {
                send(res, 503, { error: 'WhatsApp client is not ready.' });
                return true;
            }
            const targets = await bot.listTargets();
            send(res, 200, {
                chats: targets
                    .map((t) => ({
                        name: t.name,
                        id: t.id,
                        kind: t.kind,
                        // Only owners and admins can post to a channel.
                        postable: t.kind === 'channel'
                            ? ['owner', 'admin'].includes(t.membershipType)
                            : !t.announceOnly,
                        membershipType: t.membershipType || null
                    }))
                    .sort((a, b) => a.name.localeCompare(b.name))
            });
            return true;
        }

        // -------------------------------------------------------- history
        if (pathname === '/api/history' && method === 'GET') {
            const limit = Number(query.get('limit')) || 10;
            // Accept either an explicit offset or a 1-based page number.
            const page = Math.max(Number(query.get('page')) || 1, 1);
            const offset = query.has('offset')
                ? Number(query.get('offset')) || 0
                : (page - 1) * limit;

            const result = await history.page({ limit, offset });
            const current = Math.floor(result.offset / result.limit) + 1;
            const totalPages = Math.max(Math.ceil(result.total / result.limit), 1);

            send(res, 200, {
                items: result.entries,
                pagination: {
                    page: current,
                    limit: result.limit,
                    total: result.total,
                    totalPages,
                    hasNextPage: current < totalPages,
                    hasPreviousPage: current > 1
                },
                // Deprecated alias kept so any existing caller of the old shape
                // keeps working. The UI reads items/pagination.
                entries: result.entries
            });
            return true;
        }

        // ------------------------------------------------- cron preview
        if (pathname === '/api/cron/next' && method === 'GET') {
            const expr = query.get('expr');
            const tz = query.get('tz') || config.timezone;
            if (!expr) {
                send(res, 400, { error: 'expr is required' });
                return true;
            }
            try {
                const it = CronExpressionParser.parse(expr, { tz });
                const runs = [];
                for (let i = 0; i < 3; i += 1) runs.push(it.next().toISOString());
                send(res, 200, { valid: true, timezone: tz, runs });
            } catch (err) {
                send(res, 200, { valid: false, error: err.message });
            }
            return true;
        }

        send(res, 404, { error: 'Unknown endpoint', path: pathname });
        return true;
    } catch (err) {
        console.error('API error:', err && (err.stack || err));
        send(res, 500, { error: err.message || 'Internal error' });
        return true;
    }
}

function isAuthorized(req, config) {
    if (!config.adminToken) return true;
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-admin-token'];
    return token === config.adminToken;
}

function send(res, status, body) {
    const payload = JSON.stringify(body, null, 2);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
    });
    res.end(payload);
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (err) {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

module.exports = { handleApi, send };
