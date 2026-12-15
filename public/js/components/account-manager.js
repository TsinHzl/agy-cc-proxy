/**
 * Account Manager Component
 * Registers itself to window.Components for Alpine.js to consume
 */
window.Components = window.Components || {};

window.Components.accountManager = () => ({
    searchQuery: '',
    deleteTarget: '',
    revokeTarget: '',
    refreshing: false,
    toggling: false,
    deleting: false,
    revoking: false,
    reloading: false,
    selectedAccountEmail: '',
    selectedAccountLimits: {},
    selectedAccountTier: 'free',
    selectedAccountStatus: 'ok',
    selectedAccountError: '',
    selectedAccountPriority: 50,
    selectedAccountQuotaGroups: [],
    activeQuotaTab: 'detailed',
    savingPriority: false,
    viewMode: localStorage.getItem('ag_accounts_view_mode') || 'grid',

    setViewMode(mode) {
        this.viewMode = mode;
        try {
            localStorage.setItem('ag_accounts_view_mode', mode);
        } catch (e) { /* ignore */ }
    },

    getQuotaBarStyle(percent) {
        const value = Number(percent);
        const width = Number.isFinite(value)
            ? Math.max(0, Math.min(100, value))
            : 0;
        const gradient = width > 60
            ? '--quota-safe-grad'
            : (width > 30
                ? '--quota-mod-grad'
                : (width > 15 ? '--quota-warn-grad' : '--quota-danger-grad'));

        return `width: ${width}%; background-image: var(${gradient})`;
    },

    // Health Inspector (Developer Mode)
    healthData: {},
    healthLoading: false,

    init() {
        if (Alpine.store('data').devMode && Alpine.store('settings').healthInspectorOpen) {
            this.fetchHealthData();
        }
    },

    get filteredAccounts() {
        const accounts = Alpine.store('data').accounts || [];
        if (!this.searchQuery || this.searchQuery.trim() === '') {
            return accounts;
        }

        const query = this.searchQuery.toLowerCase().trim();
        return accounts.filter(acc => {
            return acc.email.toLowerCase().includes(query) ||
                   (acc.projectId && acc.projectId.toLowerCase().includes(query)) ||
                   (acc.source && acc.source.toLowerCase().includes(query));
        });
    },

    formatEmail(email) {
        if (!email || email.length <= 40) return email;

        const [user, domain] = email.split('@');
        if (!domain) return email;

        // Preserve domain integrity, truncate username if needed
        if (user.length > 20) {
            return `${user.substring(0, 10)}...${user.slice(-5)}@${domain}`;
        }
        return email;
    },

    async refreshAccount(email) {
        return await window.ErrorHandler.withLoading(async () => {
            const store = Alpine.store('global');
            store.showToast(store.t('refreshingAccount', { email: Redact.email(email) }), 'info');

            const { response } = await window.utils.request(
                `/api/accounts/${encodeURIComponent(email)}/refresh`,
                { method: 'POST' }
            );

            const data = await response.json();
            if (data.status === 'ok') {
                store.showToast(store.t('refreshedAccount', { email: Redact.email(email) }), 'success');
                await Alpine.store('data').fetchData();
                return data;
            } else {
                throw new Error(data.error || store.t('refreshFailed'));
            }
        }, this, 'refreshing', { errorMessage: 'Failed to refresh account' });
    },

    async toggleAccount(email, enabled) {
        const store = Alpine.store('global');

        // Optimistic update: immediately update UI
        const dataStore = Alpine.store('data');
        const account = dataStore.accounts.find(a => a.email === email);
        if (account) {
            account.enabled = enabled;
        }

        try {
            const { response } = await window.utils.request(`/api/accounts/${encodeURIComponent(email)}/toggle`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled })
            });

            const data = await response.json();
            if (data.status === 'ok') {
                const status = enabled ? store.t('enabledStatus') : store.t('disabledStatus');
                store.showToast(store.t('accountToggled', { email: Redact.email(email), status }), 'success');
                // Refresh to confirm server state
                await dataStore.fetchData();
            } else {
                store.showToast(data.error || store.t('toggleFailed'), 'error');
                // Rollback optimistic update on error
                if (account) {
                    account.enabled = !enabled;
                }
                await dataStore.fetchData();
            }
        } catch (e) {
            store.showToast(store.t('toggleFailed') + ': ' + e.message, 'error');
            // Rollback optimistic update on error
            if (account) {
                account.enabled = !enabled;
            }
            await dataStore.fetchData();
        }
    },

    async fixAccount(email) {
        const store = Alpine.store('global');
        const dataStore = Alpine.store('data');
        // If the account has a verification URL (403 VALIDATION_REQUIRED), open it directly
        const account = (dataStore.accounts || []).find(a => a.email === email);
        if (account?.verifyUrl) {
            window.open(account.verifyUrl, '_blank');
            store.showToast(store.t('verifyThenRefresh') || 'After completing verification, click the ↻ Refresh button to re-enable this account', 'info', 10000);
            return;
        }
        // Otherwise fall back to OAuth re-auth
        store.showToast(store.t('reauthenticating', { email: Redact.email(email) }), 'info');
        // The OAuth modal carries the email as login_hint and reports the outcome by polling.
        Alpine.$data(document.getElementById('add_account_modal')).open(email);
    },

    confirmDeleteAccount(email) {
        this.deleteTarget = email;
        document.getElementById('delete_account_modal').showModal();
    },

    async executeDelete() {
        const email = this.deleteTarget;
        return await window.ErrorHandler.withLoading(async () => {
            const store = Alpine.store('global');

            const { response } = await window.utils.request(
                `/api/accounts/${encodeURIComponent(email)}`,
                { method: 'DELETE' }
            );

            const data = await response.json();
            if (data.status === 'ok') {
                store.showToast(store.t('deletedAccount', { email: Redact.email(email) }), 'success');
                Alpine.store('data').fetchData();
                document.getElementById('delete_account_modal').close();
                this.deleteTarget = '';
            } else {
                throw new Error(data.error || store.t('deleteFailed'));
            }
        }, this, 'deleting', { errorMessage: 'Failed to delete account' });
    },

    confirmRevokeAccount(email) {
        this.revokeTarget = email;
        document.getElementById('revoke_account_modal').showModal();
    },

    async executeRevoke() {
        const email = this.revokeTarget;
        return await window.ErrorHandler.withLoading(async () => {
            const store = Alpine.store('global');

            const { response } = await window.utils.request(
                `/api/accounts/${encodeURIComponent(email)}/revoke`,
                { method: 'POST' }
            );

            const data = await response.json();
            if (data.status === 'ok') {
                store.showToast(store.t('revokedAccount', { email: Redact.email(email) }), 'success');
                Alpine.store('data').fetchData();
                document.getElementById('revoke_account_modal').close();
                this.revokeTarget = '';
            } else {
                throw new Error(data.error || store.t('revokeFailed'));
            }
        }, this, 'revoking', { errorMessage: 'Failed to revoke account' });
    },

    async reloadAccounts() {
        return await window.ErrorHandler.withLoading(async () => {
            const store = Alpine.store('global');

            const { response } = await window.utils.request(
                '/api/accounts/reload',
                { method: 'POST' }
            );

            const data = await response.json();
            if (data.status === 'ok') {
                store.showToast(store.t('accountsReloaded'), 'success');
                Alpine.store('data').fetchData();
            } else {
                throw new Error(data.error || store.t('reloadFailed'));
            }
        }, this, 'reloading', { errorMessage: 'Failed to reload accounts' });
    },

    openQuotaModal(account) {
        this.selectedAccountEmail = account.email;
        this.selectedAccountTier = account.subscription?.tier || 'free';
        this.selectedAccountStatus = account.status || 'ok';
        this.selectedAccountError = account.error || account.invalidReason || '';
        this.selectedAccountPriority = account.priority ?? 50;
        this.selectedAccountQuotaGroups = this.resolveQuotaGroups(account);
        this.selectedAccountLimits = account.limits || {};
        this.activeQuotaTab = this.selectedAccountQuotaGroups.length > 0 ? 'detailed' : 'model';
        document.getElementById('quota_modal').showModal();
    },

    /**
     * Detailed quota groups as served by the backend (top-level, or nested
     * under quota); [] when the account has none.
     */
    resolveQuotaGroups(account) {
        if (Array.isArray(account?.quota_groups)) return account.quota_groups;
        return Array.isArray(account?.quota?.quota_groups) ? account.quota.quota_groups : [];
    },

    getDetailedQuotaGroups(quotaGroups = this.selectedAccountQuotaGroups) {
        const groups = Array.isArray(quotaGroups) ? quotaGroups : [];
        const sections = [
            { id: 'gemini', name: 'Gemini Models', shortName: 'Gemini', matches: name => name.includes('gemini') },
            {
                id: 'claude-gpt',
                name: 'Claude and GPT models',
                shortName: 'Claude & GPT',
                matches: name => name.includes('claude') || name.includes('gpt')
            }
        ];
        const windows = [
            { id: 'weekly', apiWindow: '7d', label: 'WEEKLY' },
            { id: 'five-hour', apiWindow: '5h', label: '5H' }
        ];

        return sections.map(section => {
            const group = groups.find(item =>
                section.matches(String(item?.display_name || '').toLowerCase()));
            const buckets = Array.isArray(group?.buckets) ? group.buckets : [];

            return {
                id: section.id,
                name: section.name,
                shortName: section.shortName,
                description: group?.description || '',
                buckets: windows.map(period => {
                    const bucket = buckets.find(item => {
                        const source = `${item?.window || ''} ${item?.bucket_id || item?.bucketId || ''}`.toLowerCase();
                        return period.id === 'weekly'
                            ? source.includes('weekly') || source.includes('7d')
                            : source.includes('5h') || source.includes('hour');
                    });
                    const fraction = bucket?.remaining_fraction;

                    return {
                        ...period,
                        percent: typeof fraction === 'number'
                            ? window.utils.roundQuotaPercent(Math.min(1, Math.max(0, fraction)) * 100)
                            : null,
                        resetTime: bucket?.reset_time || null
                    };
                })
            };
        });
    },

    async saveAccountPriority() {
        const store = Alpine.store('global');
        const email = this.selectedAccountEmail;
        const priority = Number(this.selectedAccountPriority);

        if (!Number.isInteger(priority) || priority < 1 || priority > 100) {
            store.showToast('Priority must be an integer between 1 and 100', 'error');
            return;
        }

        this.savingPriority = true;
        try {
            const { response } = await window.utils.request(
                `/api/accounts/${encodeURIComponent(email)}`,
                {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ priority })
                }
            );

            const data = await response.json();
            if (data.status === 'ok') {
                store.showToast('Account priority updated', 'success');
                this.selectedAccountPriority = priority;
                const dataStore = Alpine.store('data');
                dataStore.accounts = (dataStore.accounts || []).map(a =>
                    a.email === email ? { ...a, priority } : a
                );
            } else {
                throw new Error(data.error || 'Failed to update priority');
            }
        } catch (e) {
            store.showToast('Failed to save priority: ' + e.message, 'error');
        } finally {
            this.savingPriority = false;
        }
    },

    // Threshold settings
    thresholdDialog: {
        email: '',
        quotaThreshold: null,  // null means use global
        modelQuotaThresholds: {},
        saving: false,
        addingModel: false,
        newModelId: '',
        newModelThreshold: 10
    },

    openThresholdModal(account) {
        this.thresholdDialog = {
            email: account.email,
            // Convert from fraction (0-1) to percentage (0-99) for display
            quotaThreshold: account.quotaThreshold !== undefined ? Math.round(account.quotaThreshold * 100) : null,
            modelQuotaThresholds: Object.fromEntries(
                Object.entries(account.modelQuotaThresholds || {}).map(([k, v]) => [k, Math.round(v * 100)])
            ),
            saving: false,
            addingModel: false,
            newModelId: '',
            newModelThreshold: 10
        };
        document.getElementById('threshold_modal').showModal();
    },

    async saveAccountThreshold() {
        const store = Alpine.store('global');
        this.thresholdDialog.saving = true;

        try {
            // Convert percentage back to fraction
            const quotaThreshold = this.thresholdDialog.quotaThreshold !== null && this.thresholdDialog.quotaThreshold !== ''
                ? parseFloat(this.thresholdDialog.quotaThreshold) / 100
                : null;

            // Convert model thresholds from percentage to fraction
            const modelQuotaThresholds = {};
            for (const [modelId, pct] of Object.entries(this.thresholdDialog.modelQuotaThresholds)) {
                modelQuotaThresholds[modelId] = parseFloat(pct) / 100;
            }

            const { response } = await window.utils.request(
                `/api/accounts/${encodeURIComponent(this.thresholdDialog.email)}`,
                {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ quotaThreshold, modelQuotaThresholds })
                }
            );

            const data = await response.json();
            if (data.status === 'ok') {
                store.showToast('Settings saved', 'success');
                Alpine.store('data').fetchData();
                document.getElementById('threshold_modal').close();
            } else {
                throw new Error(data.error || 'Failed to save settings');
            }
        } catch (e) {
            store.showToast('Failed to save settings: ' + e.message, 'error');
        } finally {
            this.thresholdDialog.saving = false;
        }
    },

    clearAccountThreshold() {
        this.thresholdDialog.quotaThreshold = null;
    },

    // Per-model threshold methods
    addModelThreshold() {
        this.thresholdDialog.addingModel = true;
        this.thresholdDialog.newModelId = '';
        this.thresholdDialog.newModelThreshold = 10;
    },

    updateModelThreshold(modelId, value) {
        const numValue = parseInt(value);
        if (!isNaN(numValue) && numValue >= 0 && numValue <= 99) {
            this.thresholdDialog.modelQuotaThresholds[modelId] = numValue;
        }
    },

    removeModelThreshold(modelId) {
        delete this.thresholdDialog.modelQuotaThresholds[modelId];
    },

    confirmAddModelThreshold() {
        const modelId = this.thresholdDialog.newModelId;
        const threshold = parseInt(this.thresholdDialog.newModelThreshold) || 10;

        if (modelId && threshold >= 0 && threshold <= 99) {
            this.thresholdDialog.modelQuotaThresholds[modelId] = threshold;
            this.thresholdDialog.addingModel = false;
            this.thresholdDialog.newModelId = '';
            this.thresholdDialog.newModelThreshold = 10;
        }
    },

    getAvailableModelsForThreshold() {
        // Get models from data store, exclude already configured ones
        const allModels = Alpine.store('data').models || [];
        const configured = Object.keys(this.thresholdDialog.modelQuotaThresholds);
        return allModels.filter(m => !configured.includes(m));
    },

    getEffectiveThreshold(account) {
        // Return display string for effective threshold
        if (account.quotaThreshold !== undefined) {
            return Math.round(account.quotaThreshold * 100) + '%';
        }
        // If no per-account threshold, show global value
        const globalThreshold = Alpine.store('data').globalQuotaThreshold;
        if (globalThreshold > 0) {
            return Math.round(globalThreshold * 100) + '% (global)';
        }
        return 'Global';
    },

    /**
     * Get main model quota for display
     * Prioritizes flagship models (Opus > Sonnet > Flash)
     * @param {Object} account - Account object with limits
     * @returns {Object} { percent: number|null, model: string }
     */
    getMainModelQuota(account) {
        const limits = account.limits || {};
        
        const getQuotaVal = (id) => {
             const l = limits[id];
             if (!l) return -1;
             if (l.remainingFraction !== null) return l.remainingFraction;
             if (l.resetTime) return 0; // Rate limited
             return -1; // Unknown
        };

        const validIds = Object.keys(limits).filter(id => getQuotaVal(id) >= 0);
        
        if (validIds.length === 0) return { percent: null, model: '-' };

        const DEAD_THRESHOLD = 0.01;
        
        const MODEL_TIERS = [
            { pattern: /\bopus\b/, aliveScore: 100, deadScore: 60 },
            { pattern: /\bsonnet\b/, aliveScore: 90, deadScore: 55 },
            // Gemini 3 Pro / Ultra
            { pattern: /\bgemini-3\b/, extraCheck: (l) => /\bpro\b/.test(l) || /\bultra\b/.test(l), aliveScore: 80, deadScore: 50 },
            { pattern: /\bpro\b/, aliveScore: 75, deadScore: 45 },
            // Mid/Low Tier
            { pattern: /\bhaiku\b/, aliveScore: 30, deadScore: 15 },
            { pattern: /\bflash\b/, aliveScore: 20, deadScore: 10 }
        ];

        const getPriority = (id) => {
            const lower = id.toLowerCase();
            const val = getQuotaVal(id);
            const isAlive = val > DEAD_THRESHOLD;
            
            for (const tier of MODEL_TIERS) {
                if (tier.pattern.test(lower)) {
                    if (tier.extraCheck && !tier.extraCheck(lower)) continue;
                    return isAlive ? tier.aliveScore : tier.deadScore;
                }
            }
            
            return isAlive ? 5 : 0;
        };

        // Sort by priority desc
        validIds.sort((a, b) => getPriority(b) - getPriority(a));

        const bestModel = validIds[0];
        const val = getQuotaVal(bestModel);
        
        return {
            percent: window.utils.roundQuotaPercent(val * 100),
            model: bestModel
        };
    },

    /**
     * Get quota items for Card view: detailed quota groups (group × window,
     * same source as the modal's DETAILED QUOTA tab), one row per bucket.
     * Empty when the account has no detailed quota groups.
     * @param {Object} account
     * @returns {Array<Object>}
     */
    getCardQuotaModels(account) {
        const groups = this.resolveQuotaGroups(account);
        if (groups.length === 0) return [];

        // Family palette: Gemini blue / Claude & GPT (Opus) purple.
        const getFamilyColor = (isGemini, percent) => {
            if (percent === 0) {
                return {
                    trackClass: 'bg-surface-3 text-ink-3 border-hairline',
                    barClass: 'bg-transparent'
                };
            }
            return {
                trackClass: percent === 100
                    ? (isGemini
                        ? 'bg-blue-500/15 border-blue-500/30 text-blue-700 dark:text-blue-300'
                        : 'bg-purple-500/15 border-purple-500/30 text-purple-700 dark:text-purple-300')
                    : 'bg-surface-2 border-hairline text-ink',
                barClass: isGemini
                    ? 'bg-gradient-to-r from-blue-500 to-cyan-500'
                    : 'bg-gradient-to-r from-purple-500 to-indigo-600'
            };
        };

        return this.getDetailedQuotaGroups(groups).flatMap(group =>
            group.buckets.map(bucket => {
                let countdown = null;
                if (bucket.resetTime) {
                    try {
                        countdown = window.utils.formatTimeUntil(bucket.resetTime);
                    } catch (e) { /* ignore */ }
                }

                const effectivePercent = bucket.percent !== null ? bucket.percent : 100;
                return {
                    id: `${group.id}-${bucket.id}`,
                    name: `${group.shortName} · ${bucket.label}`,
                    percent: effectivePercent,
                    hasPercent: bucket.percent !== null,
                    resetTime: bucket.resetTime,
                    countdown,
                    colors: getFamilyColor(group.id === 'gemini', effectivePercent)
                };
            })
        );
    },

    /**
     * Fetch strategy health data for the inspector panel
     */
    async fetchHealthData() {
        this.healthLoading = true;
        try {
            const store = Alpine.store('global');
            const { response } = await window.utils.request(
                '/api/strategy/health',
                {}
            );

            const data = await response.json();
            if (data.status === 'ok') {
                this.healthData = data;
            } else {
                this.healthData = {};
                if (response.status === 403) {
                    store.showToast(data.error || 'Developer mode is not enabled', 'warning');
                }
            }
        } catch (e) {
            console.error('Failed to fetch health data:', e);
        } finally {
            this.healthLoading = false;
        }
    },

    /**
     * Export accounts as portable credential documents (aligned with codex2api)
     */
    async exportAccounts() {
        const store = Alpine.store('global');
        try {
            const { response } = await window.utils.request('/api/accounts/export', {});
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const data = await response.json();
            const documents = Array.isArray(data) ? data : [data];
            const single = documents.length === 1 ? documents[0] : null;
            const safeEmail = single ? String(single.email || '').replace(/[^A-Za-z0-9@._-]/g, '') : '';
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = safeEmail
                ? `antigravity-${safeEmail}.json`
                : `antigravity-accounts-${new Date().toISOString().split('T')[0]}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);

            store.showToast(store.t('exportSuccess', { count: documents.length }), 'success');
        } catch (e) {
            store.showToast(store.t('exportFailed') + ': ' + e.message, 'error');
        }
    },

    // Import modal (aligned with codex2api AntigravityImportModal)
    importMode: 'files',
    importFiles: [],
    importDragging: false,
    importTokenText: '',
    importing: false,
    importResult: null,

    get importTokens() {
        return this.importTokenText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    },
    get importPending() {
        return this.importMode === 'files' ? this.importFiles.length : this.importTokens.length;
    },
    get importTotalBytes() {
        return this.importFiles.reduce((sum, file) => sum + file.size, 0);
    },
    get importProblems() {
        return (this.importResult?.items || []).filter(item => !item.ok || !item.synced || item.warning || item.error);
    },

    openImport() {
        this.importMode = 'files';
        this.importFiles = [];
        this.importTokenText = '';
        this.importResult = null;
        this.importDragging = false;
        document.getElementById('import_account_modal').showModal();
    },

    closeImport() {
        if (this.importing) return;
        document.getElementById('import_account_modal').close();
    },

    async addImportFiles(list) {
        const store = Alpine.store('global');
        const picked = Array.from(list).filter(
            file => file.name.toLowerCase().endsWith('.json') || file.type === 'application/json'
        );
        if (picked.length === 0) {
            store.showToast(store.t('importFilesJsonOnly'), 'error');
            return;
        }
        try {
            // A same-named file replaces the earlier pick instead of stacking a duplicate.
            const byName = new Map(this.importFiles.map(file => [file.name, file]));
            for (const file of picked) {
                byName.set(file.name, { name: file.name, size: file.size, content: await file.text() });
            }
            this.importFiles = Array.from(byName.values());
            this.importResult = null;
        } catch (e) {
            store.showToast(e.message, 'error');
        }
    },

    dropImportFiles(event) {
        this.importDragging = false;
        if (event.dataTransfer.files?.length) this.addImportFiles(event.dataTransfer.files);
    },

    formatBytes(bytes) {
        if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
        if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${bytes} B`;
    },

    importItemLabel(item) {
        const source = `#${item.index}${item.sub_index > 1 ? `.${item.sub_index}` : ''}`;
        return item.email ? `${Redact.email(item.email)} (${source})` : source;
    },

    importSubmitLabel() {
        const store = Alpine.store('global');
        if (this.importing) return store.t('importing');
        return this.importMode === 'files'
            ? store.t('importFilesCount', { count: this.importFiles.length })
            : store.t('importTokensCount', { count: this.importTokens.length });
    },

    async submitImport() {
        if (this.importing || this.importPending === 0) return;
        const store = Alpine.store('global');
        this.importing = true;
        this.importResult = null;
        try {
            const body = this.importMode === 'files'
                ? { files: this.importFiles.map(file => file.content) }
                : { refresh_tokens: this.importTokens };
            const { response } = await window.utils.request('/api/accounts/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
            this.importResult = data;
            const needsReview = data.failed > 0 || data.degraded > 0;
            store.showToast(store.t(needsReview ? 'importReview' : 'importDone', data), needsReview ? 'warning' : 'success');
            if (!needsReview) document.getElementById('import_account_modal').close();
            await Alpine.store('data').fetchData();
        } catch (e) {
            store.showToast(store.t('importFailed') + ': ' + e.message, 'error');
        } finally {
            this.importing = false;
        }
    }
});
