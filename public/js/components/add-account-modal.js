/**
 * Add Account Modal Component (aligned with codex2api AntigravityOAuthModal)
 * Registers itself to window.Components for Alpine.js to consume
 */
window.Components = window.Components || {};

const OAUTH_POLL_INTERVAL_MS = 1200;

window.Components.addAccountModal = () => ({
    // reauthEmail is a login_hint for the FIX flow (pre-selects the account in Google's consent screen)
    reauthEmail: '',
    session: null,       // { session_id, auth_url, redirect_uri, expires_at }
    status: null,        // { session_id, status, email, warning, error, expires_at }
    callbackUrl: '',
    modalStatus: 'idle', // idle | starting | waiting | processing | completed | failed | cancelled
    starting: false,
    completing: false,
    cancelling: false,
    copied: false,

    pollTimer: null,
    pollInFlight: false,
    pollGeneration: 0,

    destroy() {
        this.stopPolling();
    },

    get terminal() {
        return this.modalStatus === 'completed' || this.modalStatus === 'failed' || this.modalStatus === 'cancelled';
    },
    get failed() {
        return this.modalStatus === 'failed' || this.modalStatus === 'cancelled';
    },
    get step() {
        if (!this.session) return 1;
        return this.modalStatus === 'completed' ? 3 : 2;
    },
    get oauthSteps() {
        const store = Alpine.store('global');
        return [store.t('oauthStepAccount'), store.t('oauthStepAuthorize'), store.t('oauthStepDone')];
    },

    stepState(number) {
        if (number < this.step || (number === 3 && this.step === 3)) return 'done';
        return number === this.step ? 'current' : 'pending';
    },

    statusTone() {
        if (this.failed) return 'border-danger-line bg-danger-soft';
        if (this.modalStatus === 'completed') return 'border-ok-line bg-ok-soft';
        return 'border-brand-line bg-brand-soft';
    },

    statusTitle() {
        const keys = {
            starting: 'oauthStarting', waiting: 'oauthWaiting', processing: 'oauthProcessing',
            completed: 'oauthCompleted', cancelled: 'oauthCancelled', failed: 'oauthFailed'
        };
        return Alpine.store('global').t(keys[this.modalStatus] || 'oauthWaiting');
    },

    statusDescription() {
        const store = Alpine.store('global');
        if (this.modalStatus === 'completed') {
            return this.status?.email
                ? store.t('oauthSuccessWithEmail', { email: Redact.email(this.status.email) })
                : store.t('accountAddedSuccess');
        }
        return store.t('oauthStep2Description');
    },

    /** Open the modal; reauthEmail pre-selects the Google account (FIX flow). */
    open(reauthEmail = '') {
        this.reauthEmail = reauthEmail || '';
        this.resetState();
        document.getElementById('add_account_modal').showModal();
    },

    resetState() {
        this.stopPolling();
        this.session = null;
        this.status = null;
        this.callbackUrl = '';
        this.modalStatus = 'idle';
        this.starting = false;
        this.completing = false;
        this.cancelling = false;
        this.copied = false;
    },

    resetSession() {
        const email = this.reauthEmail;
        this.resetState();
        this.reauthEmail = email;
    },

    stopPolling() {
        this.pollGeneration++;
        this.pollInFlight = false;
        if (this.pollTimer !== null) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }
    },

    schedulePoll(delay = OAUTH_POLL_INTERVAL_MS) {
        const generation = this.pollGeneration;
        this.pollTimer = setTimeout(() => {
            this.pollTimer = null;
            if (generation === this.pollGeneration) this.pollStatus();
        }, delay);
    },

    async pollStatus() {
        if (!this.session || this.pollInFlight) return;
        const generation = this.pollGeneration;
        this.pollInFlight = true;
        try {
            const { response } = await window.utils.request(
                `/api/auth/oauth/status?session_id=${encodeURIComponent(this.session.session_id)}`
            );
            const data = await response.json();
            // A response from a superseded session (retry / close) must not update this one.
            if (generation !== this.pollGeneration) return;
            if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
            this.status = data;
            if (data.status === 'completed') {
                this.modalStatus = 'completed';
                Alpine.store('global').showToast(this.statusDescription(), data.warning ? 'warning' : 'success');
                Alpine.store('data').fetchData();
                return;
            }
            if (data.status === 'failed' || data.status === 'cancelled') {
                this.modalStatus = data.status;
                return;
            }
            this.modalStatus = data.status === 'processing' ? 'processing' : 'waiting';
            this.schedulePoll();
        } catch (e) {
            if (generation !== this.pollGeneration) return;
            this.modalStatus = 'failed';
            this.status = { ...(this.status || {}), status: 'failed', error: e.message };
            Alpine.store('global').showToast(e.message, 'error');
        } finally {
            this.pollInFlight = false;
        }
    },

    async start() {
        // Open synchronously inside the click handler so the browser does not classify the
        // later OAuth navigation (after the API round trip) as a blocked popup.
        const popup = window.open('about:blank', '_blank');
        const store = Alpine.store('global');
        this.starting = true;
        this.stopPolling();
        this.status = null;
        this.callbackUrl = '';
        this.modalStatus = 'starting';
        try {
            const { response } = await window.utils.request('/api/auth/oauth/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: this.reauthEmail || undefined })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
            this.session = data;
            this.status = { session_id: data.session_id, status: 'waiting', expires_at: data.expires_at };
            this.modalStatus = 'waiting';
            if (popup) {
                try {
                    popup.opener = null;
                    popup.location.href = data.auth_url;
                } catch {
                    store.showToast(store.t('oauthPopupBlocked'), 'warning');
                }
            } else {
                store.showToast(store.t('oauthPopupBlocked'), 'warning');
            }
            this.schedulePoll(700);
        } catch (e) {
            try { popup?.close(); } catch { /* the user may have closed it already */ }
            this.modalStatus = 'failed';
            this.status = { status: 'failed', error: e.message };
            store.showToast(store.t('failedToStartOAuth') + ': ' + e.message, 'error');
        } finally {
            this.starting = false;
        }
    },

    async complete() {
        if (!this.session || !this.callbackUrl.trim()) return;
        const store = Alpine.store('global');
        this.completing = true;
        this.modalStatus = 'processing';
        if (this.status) this.status.error = '';
        try {
            const { response } = await window.utils.request('/api/auth/oauth/complete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ session_id: this.session.session_id, callback_url: this.callbackUrl.trim() })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
            this.callbackUrl = '';
            this.stopPolling();
            this.schedulePoll(250);
        } catch (e) {
            // Validation failures (a pasted URL with the wrong state) leave the server session in
            // `waiting`. Keep that state visible so the user can correct the URL or cancel cleanly.
            this.modalStatus = 'waiting';
            if (this.status) this.status.error = e.message;
            store.showToast(e.message, 'error');
            this.stopPolling();
            this.schedulePoll(500);
        } finally {
            this.completing = false;
        }
    },

    async cancel() {
        const store = Alpine.store('global');
        const sessionId = this.session?.session_id;
        this.stopPolling();
        if (!sessionId) {
            document.getElementById('add_account_modal').close();
            return;
        }
        this.cancelling = true;
        try {
            const { response } = await window.utils.request(`/api/auth/oauth/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
            if (!response.ok && response.status !== 410) throw new Error(`HTTP ${response.status}`);
            if (this.modalStatus !== 'completed') store.showToast(store.t('oauthCancelled'), 'info');
        } catch (e) {
            store.showToast(e.message, 'error');
        } finally {
            this.cancelling = false;
            this.resetState();
            this.reauthEmail = '';
            document.getElementById('add_account_modal').close();
        }
    },

    /** ESC / backdrop: release the loopback listener of a session that is still running. */
    onDialogClose() {
        if (this.session && !this.terminal) {
            window.utils.request(`/api/auth/oauth/${encodeURIComponent(this.session.session_id)}`, { method: 'DELETE' });
        }
        this.stopPolling();
        this.resetState();
        this.reauthEmail = '';
    },

    async copyAuthUrl() {
        if (!this.session?.auth_url) return;
        const store = Alpine.store('global');
        try {
            await navigator.clipboard.writeText(this.session.auth_url);
            this.copied = true;
            setTimeout(() => { this.copied = false; }, 1500);
        } catch {
            store.showToast(store.t('copyFailed'), 'error');
        }
    }
});
