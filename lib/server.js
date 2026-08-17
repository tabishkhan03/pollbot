'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const { handleApi, send } = require('./api');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json'
};

/**
 * Serves the admin UI and its API from the same process and port as the
 * scheduler, so there is one thing to run and one thing to deploy.
 *
 *   /            the web UI
 *   /api/*       JSON API (token-protected when ADMIN_TOKEN is set)
 *   /health      always 200 once listening - the keep-alive target, no auth
 *   /ready       503 until the WhatsApp client is usable
 */
function createServer(ctx) {
    return http.createServer(async (req, res) => {
        let parsed;
        try {
            parsed = new URL(req.url || '/', 'http://localhost');
        } catch (err) {
            send(res, 400, { error: 'Bad request URL' });
            return;
        }

        const pathname = parsed.pathname;
        const requestCtx = { ...ctx, pathname, query: parsed.searchParams };

        // --- unauthenticated liveness endpoints -------------------------
        if (pathname === '/health' || pathname === '/ready') {
            const snapshot = {
                status: ctx.bot.ready ? 'ok' : 'degraded',
                uptimeSeconds: Math.round((Date.now() - ctx.startedAt) / 1000),
                startedAt: new Date(ctx.startedAt).toISOString(),
                now: new Date().toISOString(),
                whatsapp: ctx.bot.status(),
                polls: ctx.scheduler.summary()
            };
            // /health must not fail while WhatsApp reconnects, or the
            // keep-alive ping starts reporting the service as down.
            send(res, pathname === '/ready' && !ctx.bot.ready ? 503 : 200, snapshot);
            return;
        }

        if (await handleApi(req, res, requestCtx)) return;

        if (req.method !== 'GET' && req.method !== 'HEAD') {
            send(res, 405, { error: 'Method not allowed' });
            return;
        }

        serveStatic(pathname, res);
    });
}

function serveStatic(pathname, res) {
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.join(PUBLIC_DIR, relative);

    // Refuse anything that escapes the public directory.
    if (!filePath.startsWith(PUBLIC_DIR)) {
        send(res, 403, { error: 'Forbidden' });
        return;
    }

    fs.readFile(filePath, (err, data) => {
        if (err) {
            if (relative !== 'index.html') {
                send(res, 404, { error: 'Not found' });
                return;
            }
            send(res, 500, {
                error: 'UI not found. Expected public/index.html next to lib/.'
            });
            return;
        }

        res.writeHead(200, {
            'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        });
        res.end(data);
    });
}

module.exports = { createServer };
