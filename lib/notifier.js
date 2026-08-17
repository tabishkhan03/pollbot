'use strict';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

const escapeHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * Emails an alert when a poll exhausts its retries.
 *
 * Uses the Resend HTTP API directly rather than the SDK - it is one POST, and
 * a failure notifier that needs its own dependency tree is a liability.
 *
 * Alerts are throttled per (poll, chat): a poll on a one-minute schedule with a
 * broken target would otherwise send an email every minute.
 */
class Notifier {
    constructor({ apiKey, from, to, dashboardUrl, throttleMinutes = 15 } = {}) {
        this.apiKey = apiKey || null;
        this.from = from || 'Poll Bot <onboarding@resend.dev>';
        this.to = String(to || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        this.dashboardUrl = dashboardUrl || null;
        this.throttleMs = Math.max(0, Number(throttleMinutes) || 0) * 60000;
        this.lastSentAt = new Map();
        this.lastError = null;
        this.lastAlertAt = null;
    }

    get enabled() {
        return Boolean(this.apiKey && this.to.length);
    }

    status() {
        return {
            enabled: this.enabled,
            to: this.to,
            from: this.from,
            throttleMinutes: this.throttleMs / 60000,
            lastAlertAt: this.lastAlertAt,
            lastError: this.lastError
        };
    }

    /** True if enough time has passed since the last alert for this target. */
    shouldSend(pollId, chat) {
        if (!this.throttleMs) return true;
        const key = `${pollId}#${chat}`;
        const last = this.lastSentAt.get(key) || 0;
        return Date.now() - last >= this.throttleMs;
    }

    markSent(pollId, chats) {
        const now = Date.now();
        chats.forEach((chat) => this.lastSentAt.set(`${pollId}#${chat}`, now));
    }

    /**
     * @param {object} poll        the poll definition
     * @param {Date}   occurrence  the scheduled slot this attempt belonged to
     * @param {Array}  failures    [{ chat, error }]
     */
    async notifyFailures({ poll, occurrence, failures, attempts }) {
        if (!this.enabled) return { skipped: 'disabled' };
        if (!failures || !failures.length) return { skipped: 'nothing-to-report' };

        const fresh = failures.filter((f) => this.shouldSend(poll.id, f.chat));
        if (!fresh.length) return { skipped: 'throttled' };

        const subject = `[Poll Bot] "${poll.id}" failed to send to ` +
            `${fresh.length} chat${fresh.length === 1 ? '' : 's'}`;

        try {
            await this.send({ subject, html: this.failureHtml({ poll, occurrence, failures: fresh, attempts }) });
            this.markSent(poll.id, fresh.map((f) => f.chat));
            this.lastAlertAt = new Date().toISOString();
            this.lastError = null;
            console.log(`Failure alert emailed to ${this.to.join(', ')}`);
            return { sent: true, count: fresh.length };
        } catch (err) {
            this.lastError = err.message;
            console.error('Could not send failure alert:', err.message);
            return { error: err.message };
        }
    }

    async sendTest() {
        if (!this.enabled) throw new Error('Email alerts are not configured (RESEND_API_KEY and ALERT_EMAIL_TO).');
        await this.send({
            subject: '[Poll Bot] Test alert',
            html: `${this.styles()}
                <div class="wrap">
                  <h2>Test alert</h2>
                  <p>Email alerts are configured correctly. Real alerts are sent when a
                     poll exhausts its retries.</p>
                  ${this.dashboardLink()}
                </div>`
        });
        this.lastAlertAt = new Date().toISOString();
        return { sent: true, to: this.to };
    }

    async send({ subject, html }) {
        const res = await fetch(RESEND_ENDPOINT, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ from: this.from, to: this.to, subject, html })
        });

        if (!res.ok) {
            const body = await res.text().catch(() => '');
            let detail = body;
            try {
                const parsed = JSON.parse(body);
                detail = parsed.message || parsed.error || body;
            } catch (err) {
                /* keep the raw body */
            }
            throw new Error(`Resend returned ${res.status}: ${detail}`.trim());
        }

        return res.json().catch(() => ({}));
    }

    styles() {
        return `<style>
            .wrap{font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#14171a;max-width:640px}
            h2{font-size:18px;margin:0 0 12px}
            table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14px}
            th,td{text-align:left;padding:7px 9px;border:1px solid #e2e5ea;vertical-align:top}
            th{background:#f6f7f9;width:150px;font-weight:600}
            .err{color:#c0392b}
            .btn{display:inline-block;padding:10px 18px;background:#128c7e;color:#fff;
                 text-decoration:none;border-radius:7px;font-weight:600;margin-top:8px}
            .muted{color:#667085;font-size:13px}
        </style>`;
    }

    dashboardLink() {
        if (!this.dashboardUrl) {
            return '<p class="muted">Open your dashboard and use <b>Send now</b> to retry. ' +
                'Set PUBLIC_URL to get a direct link here.</p>';
        }
        return `<a class="btn" href="${escapeHtml(this.dashboardUrl)}">Open dashboard to resend</a>
                <p class="muted">Find the poll and press <b>Send now</b>.</p>`;
    }

    failureHtml({ poll, occurrence, failures, attempts }) {
        const rows = failures.map((f) => `
            <tr>
              <td>${escapeHtml(f.chat)}</td>
              <td class="err">${escapeHtml(f.error)}</td>
            </tr>`).join('');

        return `${this.styles()}
        <div class="wrap">
          <h2>Poll failed to send</h2>
          <p><b>"${escapeHtml(poll.question)}"</b> could not be delivered to
             ${failures.length} chat${failures.length === 1 ? '' : 's'} after
             ${attempts} attempt${attempts === 1 ? '' : 's'}.</p>

          <table>
            <tr><th>Poll id</th><td>${escapeHtml(poll.id)}</td></tr>
            <tr><th>Question</th><td>${escapeHtml(poll.question)}</td></tr>
            <tr><th>Options</th><td>${escapeHtml((poll.options || []).join(' | '))}</td></tr>
            <tr><th>Schedule</th><td>${escapeHtml(poll.schedule)} (${escapeHtml(poll.timezone || '')})</td></tr>
            <tr><th>Scheduled slot</th><td>${escapeHtml(new Date(occurrence).toISOString())}</td></tr>
            <tr><th>Failed at</th><td>${escapeHtml(new Date().toISOString())}</td></tr>
          </table>

          <h2>Failures</h2>
          <table>
            <tr><th>Chat</th><th>Error</th></tr>
            ${rows}
          </table>

          ${this.dashboardLink()}
          <p class="muted">Further alerts for these chats are suppressed for
             ${this.throttleMs / 60000} minutes.</p>
        </div>`;
    }
}

module.exports = { Notifier };
