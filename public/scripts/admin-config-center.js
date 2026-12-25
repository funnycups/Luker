// Visual server config center controller delegated by AdminPages.
import { t } from './i18n.js';
import { ic, esc } from './luker-window.js';
import {
    evaluateConfigSafety,
    extractImportWhitelistHost,
    fromModeState,
    getConfigFields,
    getConfigSections,
    parseBatchListInput,
    resolveHiddenAncestor,
    searchConfigFields,
    toModeState,
} from './admin-config-metadata.js';
import {
    requestSaveRuntimeConfig,
    requestSaveStructuredConfig,
} from './user.js';
import { setRequestCompressionConfig } from './request-compression.js';

const CONFIG_VIEWS = new Set(['adminConfig', 'adminConfigSection', 'adminConfigRaw']);
const ADDRESS_OR_AUTH_RE = /^(port|listen|listenAddress\..+|protocol\..+|enableUserAccounts|basicAuthMode)$/;
const STRICT_INT_RE = /^-?\d+$/;
const COMPRESSION_BYTE_UNIT_MULTIPLIERS = Object.freeze({
    b: 1,
    kb: 1024,
    mb: 1024 ** 2,
    gb: 1024 ** 3,
    tb: 1024 ** 4,
    pb: 1024 ** 5,
});

function parseCompressionByteSize(rawValue, fallbackBytes) {
    if (typeof rawValue === 'number') {
        return Number.isFinite(rawValue) && rawValue >= 0 ? Math.floor(rawValue) : fallbackBytes;
    }
    const trimmed = String(rawValue ?? '').trim();
    const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|pb)?$/i.exec(trimmed);
    if (!match) {
        return fallbackBytes;
    }
    const amount = Number(match[1]);
    const unit = (match[2] || 'b').toLowerCase();
    const parsed = Math.floor(amount * COMPRESSION_BYTE_UNIT_MULTIPLIERS[unit]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackBytes;
}

function syncRequestCompressionConfigFromState(state) {
    const source = state?.effectiveValues ?? state?.values;
    if (!source || typeof source !== 'object') {
        return;
    }
    const timeoutRaw = Number(source['performance.requestCompression.timeout']);
    setRequestCompressionConfig({
        enabled: Boolean(source['performance.requestCompression.enabled']),
        minPayloadSize: parseCompressionByteSize(source['performance.requestCompression.minPayloadSize'], 262144),
        maxPayloadSize: parseCompressionByteSize(source['performance.requestCompression.maxPayloadSize'], 8388608),
        timeout: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 4000,
    });
}

function cloneValue(value) {
    if (Array.isArray(value)) return [...value];
    if (value && typeof value === 'object') return { ...value };
    return value;
}

function valuesEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (!valuesEqual(a[i], b[i])) return false;
        }
        return true;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') {
        const keysA = Object.keys(a);
        const keysB = Object.keys(b);
        if (keysA.length !== keysB.length) return false;
        for (const key of keysA) {
            if (!Object.prototype.hasOwnProperty.call(b, key) || !valuesEqual(a[key], b[key])) return false;
        }
        return true;
    }
    return false;
}

function formatConfigValue(value) {
    if (Array.isArray(value)) return value.length ? value.join(', ') : t`(empty)`;
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (value === '') return t`(empty)`;
    if (value === null || value === undefined) return '-';
    return String(value);
}

function formatDurationHint(seconds) {
    if (!Number.isSafeInteger(seconds) || seconds <= 0) return '';
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    const parts = [];
    if (hours > 0) parts.push(`${hours} h`);
    if (mins > 0) parts.push(`${mins} min`);
    if (secs > 0 && hours === 0) parts.push(`${secs} s`);
    return parts.join(' ');
}

function readDiskValue(field, diskValues) {
    const raw = diskValues?.[field.key];
    return cloneValue(raw === undefined ? field.defaultValue : raw);
}

function parseStrictInteger(field, rawText) {
    const trimmed = String(rawText ?? '').trim();
    if (!STRICT_INT_RE.test(trimmed)) {
        return { ok: false, error: t`Enter a valid integer.` };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
        return { ok: false, error: t`Enter a valid integer.` };
    }
    if (field.min !== undefined && parsed < field.min) {
        return { ok: false, error: t`Value must be at least ${field.min}.` };
    }
    if (field.max !== undefined && parsed > field.max) {
        return { ok: false, error: t`Value must be at most ${field.max}.` };
    }
    return { ok: true, value: parsed };
}

/**
 * Formats the post-save Toast message from restart and override key buckets.
 * @param {{ appliedKeys?: string[], restartKeys?: string[], overriddenKeys?: string[] }} result
 * @returns {string}
 */
export function buildConfigSaveToast(result) {
    const appliedKeys = Array.isArray(result?.appliedKeys) ? result.appliedKeys : [];
    const restartKeys = Array.isArray(result?.restartKeys) ? result.restartKeys : [];
    const overriddenKeys = Array.isArray(result?.overriddenKeys) ? result.overriddenKeys : [];
    const restartSet = new Set(restartKeys);
    const overriddenSet = new Set(overriddenKeys);
    const hasUnoverriddenLive = appliedKeys.some(key => !restartSet.has(key) && !overriddenSet.has(key));

    if (restartKeys.length > 0) {
        const parts = [t`Settings saved. Restart Luker to apply changes.`];
        if (restartKeys.some(key => ADDRESS_OR_AUTH_RE.test(key))) {
            parts.push(t`You may need to use the new address or sign in again after restarting.`);
        }
        if (overriddenKeys.length > 0) {
            parts.push(t`Some saved settings remain overridden by environment variables or launch arguments.`);
        }
        return parts.join(' ');
    }

    if (overriddenKeys.length > 0 && !hasUnoverriddenLive) {
        return t`Saved to config.yaml, but currently overridden by environment variables or launch arguments. Remove the override for it to take effect.`;
    }

    if (overriddenKeys.length > 0) {
        return t`Settings saved and applied immediately. Some saved settings remain overridden by environment variables or launch arguments.`;
    }

    return t`Settings saved and applied immediately.`;
}

/**
 * Controller for the visual server config center views (`adminConfig`, `adminConfigSection`, `adminConfigRaw`).
 */
export class AdminConfigCenter {
    /**
     * @param {any} admin Parent AdminPages instance
     */
    constructor(admin) {
        this.admin = admin;
        this.pendingBannerOpen = false;
    }

    get w() {
        return this.admin.w;
    }

    get top() {
        return this.admin.top;
    }

    owns(view) {
        return CONFIG_VIEWS.has(view);
    }

    pendingRestartList() {
        const list = this.admin.res.structuredConfig?.data?.pendingRestart;
        return Array.isArray(list) ? list : [];
    }

    pendingRestartCount() {
        return this.pendingRestartList().length;
    }

    getSectionMeta(sectionId) {
        return getConfigSections().find(s => s.id === sectionId) || null;
    }

    getSectionFields(sectionId) {
        return getConfigFields().filter(f => f.section === sectionId);
    }

    getFieldMeta(fieldKey) {
        return getConfigFields().find(f => f.key === fieldKey) || null;
    }

    // ---------- page hooks ----------

    title() {
        switch (this.top.view) {
            case 'adminConfig':
                return t`Config`;
            case 'adminConfigSection':
                return this.getSectionMeta(this.top.section)?.label || t`Config`;
            case 'adminConfigRaw':
                return t`Raw YAML (config.yaml)`;
        }
        return '';
    }

    help() {
        switch (this.top.view) {
            case 'adminConfig':
                return [
                    t`Choose a category or search to adjust common config.yaml settings.`,
                    t`Settings marked as requiring restart take effect after restarting Luker.`,
                    t`Use Raw YAML to edit advanced or unmanaged settings directly.`,
                ];
            case 'adminConfigSection':
                return [
                    t`Forms always edit the values stored in config.yaml on disk. Environment or launch overrides are shown separately.`,
                    t`Only modified settings are submitted when saving.`,
                ];
            case 'adminConfigRaw':
                return [
                    t`Changes are validated as YAML before save. Some settings may require backend restart.`,
                ];
        }
        return [];
    }

    headExtra() {
        const loading = Boolean(this.admin.res.structuredConfig?.loading);
        switch (this.top.view) {
            case 'adminConfig':
                return `<button class="dw-ibtn" data-act="adm-cfg-refresh" title="${t`Refresh`}">${ic('sync', loading ? 'dw-spin' : '')}</button>`
                    + `<button class="dw-btn sm" data-act="adm-cfg-raw">${ic('edit')}${t`Raw YAML`}</button>`;
            case 'adminConfigSection':
                return `<button class="dw-ibtn" data-act="adm-cfg-refresh" title="${t`Refresh`}">${ic('sync', loading ? 'dw-spin' : '')}</button>`;
            case 'adminConfigRaw':
                return `<button class="dw-btn sm" data-act="adm-config-reload">${ic('sync')}${t`Reload`}</button>`;
        }
        return '';
    }

    render() {
        switch (this.top.view) {
            case 'adminConfig': return this.renderHub();
            case 'adminConfigSection': return this.renderSection();
            case 'adminConfigRaw': return this.renderRaw();
        }
        return '';
    }

    afterRender() {
        if (this.top.view === 'adminConfigRaw') {
            const configSlot = this.w.root.querySelector('[data-region="adm-config-editor"]');
            if (configSlot) {
                const tp = this.top;
                this.admin.mountCodeEditor(configSlot, 'config', {
                    value: String(tp.content ?? ''),
                    language: 'yaml',
                    tabSize: 2,
                    placeholder: t`config.yaml content`,
                    ariaLabel: t`Runtime Config (config.yaml)`,
                    onChange: (value) => {
                        tp.content = value;
                    },
                    onSave: () => {
                        void this.rawSave();
                    },
                });
            }
            return;
        }

        if (this.top.view === 'adminConfigSection') {
            const tp = this.top;
            const focusKey = tp.pendingFocusKey;
            if (focusKey && this.admin.res.structuredConfig?.data) {
                tp.pendingFocusKey = null;
                const target = this.w.root.querySelector(`[data-cfg-field="${cssEscapeAttr(focusKey)}"]`);
                if (target) {
                    target.classList.add('is-highlight');
                    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
                }
            }
        }
    }

    // ---------- state helpers ----------

    ensureSectionDraft(tp, state) {
        if (tp.draft) return;
        const fields = this.getSectionFields(tp.section);
        const draft = {};
        const modeStates = {};
        const lastCustomValues = {};
        for (const field of fields) {
            const val = readDiskValue(field, state.values);
            draft[field.key] = val;
            if (field.modeKey) {
                const modeState = toModeState(field.modeKey, Number(val));
                modeStates[field.key] = modeState;
                if (modeState.mode === 'custom' && modeState.value !== null) {
                    lastCustomValues[field.key] = modeState.value;
                } else if (field.defaultCustomValue !== undefined) {
                    lastCustomValues[field.key] = field.defaultCustomValue;
                }
            }
        }
        tp.draft = draft;
        tp.rawInputs = {};
        tp.fieldErrors = {};
        tp.listInputs = {};
        tp.listErrors = {};
        tp.modeStates = modeStates;
        tp.lastCustomValues = lastCustomValues;
        tp.error = null;
    }

    resetSectionDraft(tp, state) {
        delete tp.draft;
        delete tp.rawInputs;
        delete tp.fieldErrors;
        delete tp.listInputs;
        delete tp.listErrors;
        delete tp.modeStates;
        delete tp.lastCustomValues;
        tp.error = null;
        if (state) this.ensureSectionDraft(tp, state);
    }

    computeSectionChanges(tp = this.top) {
        const state = this.admin.res.structuredConfig?.data;
        if (!state || !tp?.draft || tp.view !== 'adminConfigSection') return {};
        const changes = {};
        for (const field of this.getSectionFields(tp.section)) {
            const diskVal = readDiskValue(field, state.values);
            const draftVal = tp.draft[field.key];
            if (!valuesEqual(draftVal, diskVal)) {
                changes[field.key] = cloneValue(draftVal);
            }
        }
        return changes;
    }

    hasInvalidRawEdits(tp = this.top) {
        const state = this.admin.res.structuredConfig?.data;
        if (!tp?.rawInputs || !state) return false;
        for (const [key, raw] of Object.entries(tp.rawInputs)) {
            const field = this.getFieldMeta(key);
            if (!field) continue;
            if (tp.draft && !field.visible(tp.draft)) continue;
            const diskText = String(readDiskValue(field, state.values));
            if (String(raw) !== diskText) return true;
        }
        return false;
    }

    hasVisibleFieldErrors(tp = this.top) {
        if (!tp?.draft || !tp?.fieldErrors || tp.view !== 'adminConfigSection') return false;
        return this.getSectionFields(tp.section).some(
            field => field.visible(tp.draft) && Boolean(tp.fieldErrors[field.key]),
        );
    }

    reconcileHiddenSectionFields(tp = this.top) {
        const state = this.admin.res.structuredConfig?.data;
        if (!tp?.draft || tp.view !== 'adminConfigSection') return;
        for (const field of this.getSectionFields(tp.section)) {
            if (field.visible(tp.draft)) continue;
            const hadFieldError = Boolean(tp.fieldErrors?.[field.key]);
            const hadRawInput = Boolean(tp.rawInputs && Object.prototype.hasOwnProperty.call(tp.rawInputs, field.key));
            if (tp.fieldErrors) delete tp.fieldErrors[field.key];
            if (tp.rawInputs) delete tp.rawInputs[field.key];
            if (tp.listErrors) delete tp.listErrors[field.key];
            if ((hadFieldError || hadRawInput) && state) {
                const diskVal = readDiskValue(field, state.values);
                tp.draft[field.key] = diskVal;
                if (field.modeKey && tp.modeStates) {
                    const modeState = toModeState(field.modeKey, Number(diskVal));
                    tp.modeStates[field.key] = modeState;
                    if (modeState.mode === 'custom' && modeState.value !== null && tp.lastCustomValues) {
                        tp.lastCustomValues[field.key] = modeState.value;
                    }
                }
            }
        }
    }

    mergedSafetyValues(tp = this.top) {
        const state = this.admin.res.structuredConfig?.data;
        return { ...(state?.values || {}), ...(tp?.draft || {}) };
    }

    evaluateSafety(tp = this.top) {
        const state = this.admin.res.structuredConfig?.data;
        return evaluateConfigSafety(this.mergedSafetyValues(tp), state?.safetyContext || {});
    }

    hasUnsavedChanges() {
        const tp = this.top;
        if (tp.view === 'adminConfigSection') {
            return Object.keys(this.computeSectionChanges(tp)).length > 0 || this.hasInvalidRawEdits(tp);
        }
        if (tp.view === 'adminConfigRaw') {
            const rec = this.admin.getCodeEditorRecord(tp, 'config');
            if (rec?.handle) tp.content = rec.handle.getValue();
            if (!this.admin.res.config?.data || tp.content === undefined) return false;
            return String(tp.content) !== String(this.admin.res.config.data.content || '');
        }
        return false;
    }

    async confirmLeaveIfDirty() {
        if (!this.hasUnsavedChanges()) return true;
        return Boolean(await this.w.confirm({
            title: t`Discard unsaved changes?`,
            text: t`Your edits have not been saved to config.yaml.`,
            ok: t`Discard`,
            danger: true,
        }));
    }

    // ---------- pending restart & override notes ----------

    renderPendingBanner(entries, { sectionLabelMap } = {}) {
        if (!entries.length) return '';
        const count = entries.length;
        const fieldMap = new Map(getConfigFields().map(f => [f.key, f]));
        const items = this.pendingBannerOpen ? entries.map(entry => {
            const field = fieldMap.get(entry.key);
            const label = field?.label || entry.key;
            const secLabel = sectionLabelMap?.get(field?.section) || '';
            const detail = entry.redacted
                ? t`Modified (restart required)`
                : `${formatConfigValue(entry.runningValue)} → ${formatConfigValue(entry.pendingValue)}`;
            return `<li class="dw-cfg-pending-item" data-pending-key="${esc(entry.key)}">
                <div class="dw-cfg-pending-item-main">
                    <b>${esc(label)}</b>
                    ${secLabel ? `<span class="dw-pilltag">${esc(secLabel)}</span>` : ''}
                    <code>${esc(entry.key)}</code>
                </div>
                <span class="dw-cfg-pending-item-diff">${esc(detail)}</span>
            </li>`;
        }).join('') : '';

        return `<div class="dw-cfg-pending-banner" data-role="cfg-pending-restart-banner">
            <button class="dw-cfg-pending-head" type="button" data-act="adm-cfg-pending-toggle" aria-expanded="${this.pendingBannerOpen}">
                ${ic('warn')}
                <span>${esc(count === 1 ? t`1 saved setting requires restarting Luker to take effect.` : t`${count} saved settings require restarting Luker to take effect.`)}</span>
                ${ic('chev', this.pendingBannerOpen ? 'dw-cfg-chev-open' : '')}
            </button>
            ${this.pendingBannerOpen ? `<div class="dw-cfg-pending-body">
                <ul class="dw-cfg-pending-list">${items}</ul>
                <p class="dw-cfg-pending-guide">${t`Desktop or mobile app: close and reopen the app. Docker or CLI: restart the server process.`}</p>
                <div class="dw-cfg-pending-actions" data-slot="cfg-restart-action"></div>
            </div>` : ''}
        </div>`;
    }

    renderOverrideNotes(field, state, { prefixLabel = false, isHiddenChild = false } = {}) {
        const parts = [];
        const envOv = state.envOverrides?.[field.key];
        const cliOv = state.cliOverrides?.[field.key];
        const pendingEntry = (state.pendingRestart || []).find(item => item.key === field.key);
        const prefix = prefixLabel ? `${field.label}: ` : '';

        if (envOv) {
            const msg = envOv.redacted
                ? t`Overridden by ${envOv.envKey} (value hidden)`
                : t`Overridden by ${envOv.envKey} (${formatConfigValue(envOv.value)})`;
            parts.push(`<div class="dw-adm-env" data-env-key="${esc(field.key)}">${ic('warn')}<span>${esc(prefix + msg)}</span></div>`);
        }
        if (cliOv) {
            const msg = cliOv.redacted
                ? t`Overridden by launch argument ${cliOv.flag} (value hidden)`
                : t`Overridden by launch argument ${cliOv.flag} (${formatConfigValue(cliOv.value)})`;
            parts.push(`<div class="dw-adm-env" data-cli-key="${esc(field.key)}">${ic('warn')}<span>${esc(prefix + msg)}</span></div>`);
        }
        if (pendingEntry) {
            const msg = pendingEntry.redacted
                ? t`Saved value pending restart.`
                : t`Running: ${formatConfigValue(pendingEntry.runningValue)} → After restart: ${formatConfigValue(pendingEntry.pendingValue)}`;
            parts.push(`<div class="dw-cfg-pending-note" data-pending-note="${esc(field.key)}">${ic('clock')}<span>${esc(prefix + msg)}</span></div>`);
        }
        if (!parts.length) return '';
        if (isHiddenChild) {
            return `<div class="dw-cfg-hidden-note" data-hidden-note-for="${esc(field.key)}">${parts.join('')}</div>`;
        }
        return parts.join('');
    }

    // ---------- hub view (adminConfig) ----------

    renderHub() {
        const wait = this.admin.state('structuredConfig');
        if (wait) return wait;
        const state = this.admin.res.structuredConfig.data;
        const tp = this.top;
        tp.searchQuery ??= '';
        const query = String(tp.searchQuery);
        const hasQuery = Boolean(query.trim());
        const sections = getConfigSections();
        const sectionLabelMap = new Map(sections.map(s => [s.id, s.label]));
        const pending = this.pendingRestartList();
        const fieldSectionMap = new Map(getConfigFields().map(f => [f.key, f.section]));
        const pendingBySection = new Map();
        for (const entry of pending) {
            const secId = fieldSectionMap.get(entry.key);
            if (!secId) continue;
            pendingBySection.set(secId, (pendingBySection.get(secId) || 0) + 1);
        }

        const cardsHtml = sections.map(sec => {
            const count = pendingBySection.get(sec.id) || 0;
            return `<button class="dw-cfg-card" type="button" data-act="adm-cfg-section" data-section="${esc(sec.id)}">
                <div class="dw-cfg-card-top">
                    <span class="dw-card-icon">${ic(sec.icon)}</span>
                    ${count > 0 ? `<span class="dw-pilltag is-warn" data-role="cfg-section-pending">${esc(count)}</span>` : ''}
                </div>
                <b class="dw-cfg-card-title">${esc(sec.label)}</b>
                <span class="dw-cfg-card-desc">${esc(sec.description)}</span>
            </button>`;
        }).join('');

        return `
            ${this.renderPendingBanner(pending, { sectionLabelMap })}
            <div class="dw-cfg-search-bar">
                <input class="dw-inp" type="search" data-adm-input="cfg-search" value="${esc(query)}" placeholder="${t`Search settings or config.yaml keys...`}" autocomplete="off">
            </div>
            <div class="dw-cfg-search-list" data-region="adm-cfg-search-results"${hasQuery ? '' : ' hidden'}>${hasQuery ? this.renderSearchResults(query, state.values) : ''}</div>
            <div class="dw-cfg-hub-body" data-region="adm-cfg-hub-body"${hasQuery ? ' hidden' : ''}>
                <div class="dw-cfg-grid">${cardsHtml}</div>
                <section class="dw-sec">
                    <div class="dw-sec-title">${t`Dedicated pages`}</div>
                    <div class="dw-options">
                        ${this.admin.option('adminBackups', 'restore', t`Backup Settings`)}
                        ${this.admin.option('adminBackend', 'server', t`Storage Backend`, 'amber')}
                    </div>
                </section>
            </div>`;
    }

    renderSearchResults(query, diskValues) {
        const hits = searchConfigFields(query, diskValues || {});
        if (!hits.length) {
            return `<div class="dw-empty"><span class="dw-card-icon">${ic('help')}</span><b>${t`No matching settings`}</b></div>`;
        }
        return hits.map(hit => {
            const focusKey = hit.hiddenByKey || hit.key;
            const hiddenAttr = hit.hiddenByKey ? ` data-hidden-target="${esc(hit.key)}"` : '';
            const restartTag = hit.applyMode === 'restart'
                ? `<span class="dw-pilltag">${t`Restart required`}</span>`
                : '';
            const hiddenNote = hit.hiddenByKey
                ? `<span class="dw-cfg-search-hidden">${esc(t`Requires "${hit.hiddenByLabel}"`)}</span>`
                : '';
            return `<button class="dw-cfg-search-hit" type="button" data-act="adm-cfg-jump" data-section="${esc(hit.section)}" data-focus="${esc(focusKey)}"${hiddenAttr}>
                <div class="dw-cfg-search-hit-head">
                    <b>${esc(hit.label)}</b>
                    <span class="dw-pilltag">${esc(hit.sectionLabel)}</span>
                    ${restartTag}
                    ${hiddenNote}
                </div>
                <div class="dw-cfg-search-hit-desc">${esc(hit.description)}</div>
                <code class="dw-cfg-search-hit-key">${esc(hit.key)}</code>
            </button>`;
        }).join('');
    }

    // ---------- section view (adminConfigSection) ----------

    renderSection() {
        const wait = this.admin.state('structuredConfig');
        if (wait) return wait;
        const state = this.admin.res.structuredConfig.data;
        const tp = this.top;
        const section = this.getSectionMeta(tp.section);
        if (!section) {
            return `<div class="dw-empty"><span class="dw-card-icon">${ic('gear')}</span><b>${t`Unknown config section`}</b></div>`;
        }

        this.ensureSectionDraft(tp, state);
        const fields = this.getSectionFields(section.id);
        const sectionKeys = new Set(fields.map(f => f.key));
        const sectionPending = this.pendingRestartList().filter(entry => sectionKeys.has(entry.key));
        const safety = this.evaluateSafety(tp);

        const groupsHtml = section.groups.map(group => {
            const groupFields = fields.filter(f => f.group === group.id);
            if (!groupFields.length) return '';

            const visibleFields = [];
            const hiddenNotesByParent = new Map();
            const unattachedHiddenNotes = [];

            for (const field of groupFields) {
                if (field.visible(tp.draft)) {
                    visibleFields.push(field);
                } else {
                    const noteHtml = this.renderOverrideNotes(field, state, { prefixLabel: true, isHiddenChild: true });
                    if (!noteHtml) continue;
                    const parentKey = resolveHiddenAncestor(field.key, tp.draft);
                    if (parentKey && groupFields.some(f => f.key === parentKey && f.visible(tp.draft))) {
                        const list = hiddenNotesByParent.get(parentKey) || [];
                        list.push(noteHtml);
                        hiddenNotesByParent.set(parentKey, list);
                    } else {
                        unattachedHiddenNotes.push(noteHtml);
                    }
                }
            }

            const fieldsHtml = visibleFields.map(field => {
                const extraHidden = (hiddenNotesByParent.get(field.key) || []).join('');
                return this.renderField(field, state, tp, extraHidden);
            }).join('');

            return `<div class="dw-group">
                <div class="dw-sec-title">${esc(group.label)}</div>
                ${fieldsHtml}
                ${unattachedHiddenNotes.join('')}
            </div>`;
        }).join('');

        return `
            ${this.renderPendingBanner(sectionPending)}
            <div data-region="adm-cfg-safety">${this.renderSafetyBanner(safety)}</div>
            ${groupsHtml}
            ${this.w.errorLine()}
            <div class="dw-foot" data-region="adm-cfg-foot">${this.renderSectionFooter(tp, safety)}</div>`;
    }

    renderSafetyBanner(safety) {
        if (!safety?.messages?.length) return '';
        return safety.messages.map(msg => `<div class="dw-banner error" data-role="cfg-safety-banner">${ic('warn')}<span>${esc(msg)}</span></div>`).join('');
    }

    renderSectionFooter(tp, safety = this.evaluateSafety(tp)) {
        const dirtyCount = Object.keys(this.computeSectionChanges(tp)).length;
        const hasErrors = this.hasVisibleFieldErrors(tp);
        const hasListErrors = Object.keys(tp.listErrors || {}).length > 0;
        const hasSafetyErrors = Boolean(safety?.codes?.length);
        const canReset = dirtyCount > 0 || this.hasInvalidRawEdits(tp) || hasErrors || hasListErrors;
        const canSave = !tp.busy && dirtyCount > 0 && !hasErrors && !hasSafetyErrors;
        const statusText = hasSafetyErrors
            ? t`Resolve safety warnings before saving.`
            : hasErrors
                ? t`Fix invalid fields before saving.`
                : dirtyCount > 0
                    ? (dirtyCount === 1 ? t`1 unsaved change` : t`${dirtyCount} unsaved changes`)
                    : t`No unsaved changes`;

        return `<span class="dw-cfg-foot-meta" data-role="cfg-dirty-meta">${esc(statusText)}</span>
            <span class="dw-sp"></span>
            <button class="dw-btn big" type="button" data-act="adm-cfg-reset" ${canReset && !tp.busy ? '' : 'disabled'}>${t`Reset changes`}</button>
            <button class="dw-btn primary big${tp.busy ? ' busy' : ''}" type="button" data-act="adm-cfg-save" ${canSave ? '' : 'disabled'}>${this.w.busyIcon('check')}${t`Save`}</button>`;
    }

    renderField(field, state, tp, extraHiddenNotes = '') {
        const value = tp.draft[field.key];
        const error = tp.fieldErrors?.[field.key] || tp.listErrors?.[field.key] || '';
        const restartBadge = field.applyMode === 'restart'
            ? `<span class="dw-pilltag">${t`Restart required`}</span>`
            : '';
        const warningHtml = field.warning
            ? `<div class="dw-cfg-warning">${ic('warn')}<span>${esc(field.warning)}</span></div>`
            : '';
        const guideHtml = this.renderHiddenTargetGuide(field, tp);
        const highlightCls = tp.focusKey === field.key ? ' is-highlight' : '';
        const controlHtml = this.renderControl(field, value, tp);
        const hintHtml = this.renderFieldHint(field, tp);

        return `<div class="dw-cfg-field${highlightCls}" data-cfg-field="${esc(field.key)}">
            <div class="dw-cfg-field-head">
                <label class="dw-cfg-label">${esc(field.label)}</label>
                ${restartBadge}
            </div>
            <div class="dw-cfg-control">${controlHtml}</div>
            <p class="dw-cfg-desc">${esc(field.description)}</p>
            <div class="dw-cfg-hint" data-cfg-hint="${esc(field.key)}"${hintHtml ? '' : ' hidden'}>${esc(hintHtml)}</div>
            ${warningHtml}
            ${guideHtml}
            ${this.renderOverrideNotes(field, state)}
            <div class="dw-cfg-inline-err" data-cfg-error="${esc(field.key)}"${error ? '' : ' hidden'}>${esc(error)}</div>
            ${extraHiddenNotes}
        </div>`;
    }

    renderHiddenTargetGuide(field, tp) {
        if (!tp.hiddenTargetKey || tp.focusKey !== field.key) return '';
        const target = this.getFieldMeta(tp.hiddenTargetKey);
        if (!target || target.visible(tp.draft)) return '';
        const msg = field.control === 'toggle'
            ? t`Enable this setting to configure "${target.label}".`
            : t`Adjust this setting to configure "${target.label}".`;
        return `<div class="dw-banner" data-role="cfg-hidden-guide">${ic('help')}<span>${esc(msg)}</span></div>`;
    }

    renderFieldHint(field, tp) {
        if (field.key !== 'sessionTimeout') return '';
        if (tp.fieldErrors?.[field.key] || tp.rawInputs?.[field.key] !== undefined) return '';
        const modeState = tp.modeStates?.[field.key];
        if (modeState?.mode !== 'custom') return '';
        const val = tp.draft[field.key];
        const formatted = formatDurationHint(val);
        return formatted ? t`Approximately ${formatted}` : '';
    }

    renderControl(field, value, tp) {
        const keyAttr = `data-cfg-key="${esc(field.key)}"`;
        switch (field.control) {
            case 'toggle': {
                const on = value === true;
                return `<button class="dw-toggle${on ? ' on' : ''}" type="button" data-act="adm-cfg-toggle" ${keyAttr} aria-pressed="${on}"><span class="dw-sw"></span>${on ? t`Enabled` : t`Disabled`}</button>`;
            }
            case 'tribool': {
                const strVal = value === true ? 'true' : value === false ? 'false' : 'auto';
                return `<select class="dw-inp" data-cfg-change="tribool" ${keyAttr}>${(field.options || []).map(opt => `<option value="${esc(opt.value)}"${String(opt.value) === strVal ? ' selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>`;
            }
            case 'select': {
                return `<select class="dw-inp" data-cfg-change="select" ${keyAttr}>${(field.options || []).map(opt => `<option value="${esc(opt.value)}"${String(opt.value) === String(value) ? ' selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>`;
            }
            case 'number': {
                const displayVal = tp.rawInputs?.[field.key] ?? String(value ?? '');
                const attrs = [
                    field.min !== undefined ? `min="${field.min}"` : '',
                    field.max !== undefined ? `max="${field.max}"` : '',
                    field.step !== undefined ? `step="${field.step}"` : '',
                ].filter(Boolean).join(' ');
                return `<span class="dw-num"><input class="dw-inp num" type="number" data-cfg-input="number" ${keyAttr} value="${esc(displayVal)}" ${attrs}>${field.unit ? `<span class="dw-unit">${esc(field.unit)}</span>` : ''}</span>`;
            }
            case 'text': {
                return `<input class="dw-inp" type="text" data-cfg-input="text" ${keyAttr} value="${esc(value ?? '')}" placeholder="${esc(field.placeholder || '')}" autocomplete="off" spellcheck="false">`;
            }
            case 'textarea': {
                return `<textarea class="dw-inp" rows="3" data-cfg-input="textarea" ${keyAttr} placeholder="${esc(field.placeholder || '')}" spellcheck="false">${esc(value ?? '')}</textarea>`;
            }
            case 'password': {
                const shown = this.w.shownPw.has(`cfg:${field.key}`);
                return `<span class="dw-pw"><input class="dw-inp" type="${shown ? 'text' : 'password'}" data-cfg-input="password" ${keyAttr} value="${esc(value ?? '')}" placeholder="${esc(field.placeholder || '')}" autocomplete="new-password"><button class="dw-eye" data-act="adm-cfg-pw-eye" ${keyAttr} type="button" title="${t`Show`}">${ic('eye')}</button></span>`;
            }
            case 'modeNumber': {
                const modeState = tp.modeStates?.[field.key] || toModeState(field.modeKey, Number(value));
                const displayVal = tp.rawInputs?.[field.key] ?? String(modeState.value ?? field.defaultCustomValue ?? '');
                return `<div class="dw-cfg-mode">
                    <select class="dw-inp" data-cfg-change="mode-select" ${keyAttr}>${(field.modes || []).map(opt => `<option value="${esc(opt.value)}"${opt.value === modeState.mode ? ' selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>
                    ${modeState.mode === 'custom' ? `<span class="dw-num"><input class="dw-inp num" type="number" data-cfg-input="mode-number" ${keyAttr} value="${esc(displayVal)}" ${field.min !== undefined ? `min="${field.min}"` : ''} ${field.max !== undefined ? `max="${field.max}"` : ''} step="${field.step ?? 1}">${field.unit ? `<span class="dw-unit">${esc(field.unit)}</span>` : ''}</span>` : ''}
                </div>`;
            }
            case 'modeToggleNumber': {
                const modeState = tp.modeStates?.[field.key] || toModeState(field.modeKey, Number(value));
                const enabled = modeState.mode === 'custom';
                const displayVal = tp.rawInputs?.[field.key] ?? String(modeState.value ?? field.defaultCustomValue ?? 0);
                return `<div class="dw-cfg-mode">
                    <button class="dw-toggle${enabled ? ' on' : ''}" type="button" data-act="adm-cfg-mode-toggle" ${keyAttr} aria-pressed="${enabled}"><span class="dw-sw"></span>${enabled ? t`Enabled` : t`Disabled`}</button>
                    ${enabled ? `<span class="dw-num"><input class="dw-inp num" type="number" data-cfg-input="mode-number" ${keyAttr} value="${esc(displayVal)}" ${field.min !== undefined ? `min="${field.min}"` : ''} ${field.max !== undefined ? `max="${field.max}"` : ''} step="${field.step ?? 1}"></span>` : ''}
                </div>`;
            }
            case 'hostList':
            case 'stringList':
            case 'hostPatternList':
            case 'ipPatternList': {
                const items = Array.isArray(value) ? value : [];
                const inputText = tp.listInputs?.[field.key] ?? '';
                const chipsHtml = items.length
                    ? items.map((item, idx) => `<span class="dw-chip on dw-cfg-chip"><span>${esc(item)}</span><button class="dw-cfg-chip-x" type="button" data-act="adm-cfg-list-remove" ${keyAttr} data-index="${idx}" title="${t`Remove`}" aria-label="${esc(t`Remove ${item}`)}">${ic('x')}</button></span>`).join('')
                    : `<span class="dw-note">${t`No entries`}</span>`;
                return `<div class="dw-cfg-chip-list" data-cfg-list="${esc(field.key)}">${chipsHtml}</div>
                    <div class="dw-cfg-chip-add">
                        <textarea class="dw-inp mono dw-cfg-chip-input" rows="1" data-cfg-input="list-add" ${keyAttr} placeholder="${esc(field.placeholder || '')}" autocomplete="off" spellcheck="false">${esc(inputText)}</textarea>
                        <button class="dw-btn sm" type="button" data-act="adm-cfg-list-add" ${keyAttr}>${ic('plus')}${t`Add`}</button>
                    </div>`;
            }
            default:
                return `<input class="dw-inp" type="text" data-cfg-input="text" ${keyAttr} value="${esc(value ?? '')}">`;
        }
    }

    refreshSectionDynamicChrome(changedKey = null) {
        const tp = this.top;
        if (tp.view !== 'adminConfigSection') return;
        const safety = this.evaluateSafety(tp);
        const safetyEl = this.w.root.querySelector('[data-region="adm-cfg-safety"]');
        if (safetyEl) safetyEl.innerHTML = this.renderSafetyBanner(safety);
        const footEl = this.w.root.querySelector('[data-region="adm-cfg-foot"]');
        if (footEl) footEl.innerHTML = this.renderSectionFooter(tp, safety);
        if (changedKey) {
            const errEl = this.w.root.querySelector(`[data-cfg-error="${cssEscapeAttr(changedKey)}"]`);
            const errMsg = tp.fieldErrors?.[changedKey] || tp.listErrors?.[changedKey] || '';
            if (errEl) {
                errEl.textContent = errMsg;
                errEl.hidden = !errMsg;
            }
            const field = this.getFieldMeta(changedKey);
            if (field) {
                const hintEl = this.w.root.querySelector(`[data-cfg-hint="${cssEscapeAttr(changedKey)}"]`);
                if (hintEl) {
                    const hintMsg = this.renderFieldHint(field, tp);
                    hintEl.textContent = hintMsg;
                    hintEl.hidden = !hintMsg;
                }
            }
        }
    }

    addListItems(key) {
        const tp = this.top;
        const field = this.getFieldMeta(key);
        if (!field) return;
        const raw = String(tp.listInputs?.[key] ?? '');
        const candidates = parseBatchListInput(raw);
        if (!candidates.length) {
            delete tp.listErrors[key];
            this.refreshSectionDynamicChrome(key);
            return;
        }

        const current = Array.isArray(tp.draft[key]) ? [...tp.draft[key]] : [];
        const seen = new Set(current);
        const invalidRaw = [];
        let firstError = '';

        for (const candidate of candidates) {
            if (field.allowUrlExtract) {
                const extracted = extractImportWhitelistHost(candidate);
                if (!extracted.ok) {
                    invalidRaw.push(candidate);
                    if (!firstError) firstError = extracted.error;
                    continue;
                }
                if (!seen.has(extracted.host)) {
                    seen.add(extracted.host);
                    current.push(extracted.host);
                }
            } else if (!seen.has(candidate)) {
                seen.add(candidate);
                current.push(candidate);
            }
        }

        tp.draft[key] = current;
        if (invalidRaw.length > 0) {
            tp.listInputs[key] = invalidRaw.length === candidates.length ? raw : invalidRaw.join('\n');
            tp.listErrors[key] = firstError;
        } else {
            tp.listInputs[key] = '';
            delete tp.listErrors[key];
            delete tp.fieldErrors[key];
        }

        this.w.rerender();
        const nextInput = this.w.root.querySelector(`[data-cfg-input="list-add"][data-cfg-key="${cssEscapeAttr(key)}"]`);
        nextInput?.focus();
    }

    async sectionSave() {
        const tp = this.top;
        if (tp.busy) return;
        const changes = this.computeSectionChanges(tp);
        if (!Object.keys(changes).length) return;
        if (this.hasVisibleFieldErrors(tp)) return;
        const safety = this.evaluateSafety(tp);
        if (safety.codes.length > 0) return;

        await this.w.runForm(async () => {
            try {
                const result = await requestSaveStructuredConfig(changes);
                if (result?.state) {
                    this.admin.res.structuredConfig = { data: result.state };
                    this.resetSectionDraft(tp, result.state);
                    if (Object.keys(changes).some(key => key.startsWith('performance.requestCompression.'))) {
                        syncRequestCompressionConfigFromState(result.state);
                    }
                }
                this.admin.stale('config', 'backups', 'plugins');
                this.w.toast(buildConfigSaveToast(result));
            } catch (err) {
                const fieldErrors = err?.data?.fieldErrors;
                if (fieldErrors && typeof fieldErrors === 'object') {
                    const visibleKeys = new Set(
                        this.getSectionFields(tp.section)
                            .filter(field => field.visible(tp.draft))
                            .map(field => field.key),
                    );
                    const nextFieldErrors = { ...(tp.fieldErrors || {}) };
                    const surfacedMessages = [];
                    for (const [key, message] of Object.entries(fieldErrors)) {
                        const text = String(message ?? '').trim();
                        if (!text) continue;
                        if (visibleKeys.has(key)) {
                            nextFieldErrors[key] = text;
                        } else {
                            surfacedMessages.push(text);
                        }
                    }
                    tp.fieldErrors = nextFieldErrors;
                    if (surfacedMessages.length > 0) {
                        const base = String(err?.message || '').trim();
                        const detail = surfacedMessages.join(' ');
                        throw new Error(base && !detail.includes(base) ? `${base}: ${detail}` : detail);
                    }
                }
                throw err;
            }
        });
    }

    // ---------- raw YAML view (adminConfigRaw) ----------

    renderRaw() {
        const wait = this.admin.state('config');
        if (wait) return wait;
        const tp = this.top;
        const c = this.admin.res.config.data;
        tp.content ??= String(c.content || '');
        return `
            <div class="dw-list"><div class="dw-setrow"><span>${t`Path`}</span><span class="dw-setrow-val mono">${esc(c.path || '-')}</span></div></div>
            <div class="dw-adm-code-host" data-region="adm-config-editor" data-adm-code="config"></div>
            ${this.w.errorLine()}
            ${this.w.foot(`<button class="dw-btn primary big${tp.busy ? ' busy' : ''}" data-act="adm-config-save">${this.w.busyIcon('check')}${t`Save`}</button>`)}`;
    }

    async reloadRawFromServer() {
        const tp = this.top;
        delete tp.content;
        tp.error = null;
        await this.admin.load('config');
        if (this.admin.res.config?.error || !this.admin.res.config?.data) return;
        const fresh = String(this.admin.res.config.data.content || '');
        tp.content = fresh;
        const reloadedRec = this.admin.getCodeEditorRecord(tp, 'config');
        if (reloadedRec) {
            await reloadedRec.ready;
            reloadedRec.handle?.setValue(fresh, { resetHistory: true });
        }
    }

    async rawReload() {
        const tp = this.top;
        const rec = this.admin.getCodeEditorRecord(tp, 'config');
        if (rec?.handle) tp.content = rec.handle.getValue();
        const dirty = this.admin.res.config?.data && tp.content !== undefined && tp.content !== String(this.admin.res.config.data.content || '');
        if (dirty && !await this.w.confirm({ title: t`Discard your changes?`, text: t`The editor is reloaded from config.yaml on the server.`, ok: t`Reload`, danger: true })) return;
        await this.reloadRawFromServer();
    }

    async rawSave() {
        const tp = this.top;
        const rec = this.admin.getCodeEditorRecord(tp, 'config');
        if (rec) {
            await rec.ready;
            if (rec.handle) tp.content = rec.handle.getValue();
        }
        await this.w.runForm(async () => {
            const result = await requestSaveRuntimeConfig(String(tp.content || ''));
            this.admin.res.config.data = { ...this.admin.res.config.data, content: tp.content };
            this.admin.stale('backups', 'structuredConfig', 'plugins');
            await Promise.all([
                this.admin.load('backups'),
                this.admin.load('structuredConfig'),
            ]);
            if (this.admin.res.structuredConfig?.data) {
                syncRequestCompressionConfigFromState(this.admin.res.structuredConfig.data);
            }
            this.w.toast(result?.restartRecommended ? t`Config file saved. Some settings may require a backend restart to fully apply.` : t`Config file saved.`);
        });
    }

    // ---------- refresh ----------

    async refreshFromServer() {
        const tp = this.top;
        if (tp.view === 'adminConfigSection') {
            if (!await this.confirmLeaveIfDirty()) return;
            delete tp.draft;
            delete tp.rawInputs;
            delete tp.fieldErrors;
            delete tp.listInputs;
            delete tp.listErrors;
            delete tp.modeStates;
            delete tp.lastCustomValues;
            tp.error = null;
        }
        await this.admin.load('structuredConfig');
    }

    // ---------- events ----------

    onInput(e) {
        const el = e.target;
        if (el.dataset?.admInput === 'cfg-search') {
            const query = el.value;
            this.top.searchQuery = query;
            const hasQuery = Boolean(query.trim());
            const resultsEl = this.w.root.querySelector('[data-region="adm-cfg-search-results"]');
            const hubBodyEl = this.w.root.querySelector('[data-region="adm-cfg-hub-body"]');
            if (resultsEl) {
                resultsEl.hidden = !hasQuery;
                resultsEl.innerHTML = hasQuery ? this.renderSearchResults(query, this.admin.res.structuredConfig?.data?.values || {}) : '';
            }
            if (hubBodyEl) hubBodyEl.hidden = hasQuery;
            return true;
        }

        const cfgInput = el.dataset?.cfgInput;
        const key = el.dataset?.cfgKey;
        if (!cfgInput || !key || !this.top.draft) return false;
        const tp = this.top;
        const field = this.getFieldMeta(key);
        if (!field) return false;

        if (cfgInput === 'text' || cfgInput === 'password' || cfgInput === 'textarea') {
            tp.draft[key] = el.value;
            delete tp.fieldErrors[key];
            this.refreshSectionDynamicChrome(key);
            return true;
        }

        if (cfgInput === 'number') {
            tp.rawInputs[key] = el.value;
            const parsed = parseStrictInteger(field, el.value);
            if (!parsed.ok) {
                tp.fieldErrors[key] = parsed.error;
            } else {
                tp.draft[key] = parsed.value;
                delete tp.fieldErrors[key];
                delete tp.rawInputs[key];
            }
            this.refreshSectionDynamicChrome(key);
            return true;
        }

        if (cfgInput === 'mode-number') {
            tp.rawInputs[key] = el.value;
            tp.modeStates[key] = { mode: 'custom', value: el.value };
            const parsed = parseStrictInteger(field, el.value);
            if (!parsed.ok) {
                tp.fieldErrors[key] = parsed.error;
            } else {
                tp.draft[key] = parsed.value;
                tp.lastCustomValues[key] = parsed.value;
                tp.modeStates[key] = { mode: 'custom', value: parsed.value };
                delete tp.fieldErrors[key];
                delete tp.rawInputs[key];
            }
            this.refreshSectionDynamicChrome(key);
            return true;
        }

        if (cfgInput === 'list-add') {
            tp.listInputs[key] = el.value;
            delete tp.listErrors[key];
            this.refreshSectionDynamicChrome(key);
            return true;
        }

        return false;
    }

    onChange(e) {
        const el = e.target;
        const kind = el.dataset?.cfgChange;
        const key = el.dataset?.cfgKey;
        if (!kind || !key || !this.top.draft) return false;
        const tp = this.top;
        const field = this.getFieldMeta(key);
        if (!field) return false;

        if (kind === 'tribool') {
            const raw = el.value;
            tp.draft[key] = raw === 'true' ? true : raw === 'false' ? false : 'auto';
            delete tp.fieldErrors[key];
            this.reconcileHiddenSectionFields(tp);
            this.w.rerender();
            return true;
        }

        if (kind === 'select') {
            if (field.valueType === 'number') {
                const parsed = parseStrictInteger(field, el.value);
                if (!parsed.ok) {
                    tp.fieldErrors[key] = parsed.error;
                    this.refreshSectionDynamicChrome(key);
                    return true;
                }
                tp.draft[key] = parsed.value;
            } else {
                tp.draft[key] = el.value;
            }
            delete tp.fieldErrors[key];
            this.reconcileHiddenSectionFields(tp);
            this.w.rerender();
            return true;
        }

        if (kind === 'mode-select') {
            const mode = el.value;
            const prevCustom = tp.lastCustomValues?.[key] ?? field.defaultCustomValue;
            const nextState = { mode, value: mode === 'custom' ? prevCustom : null };
            tp.modeStates[key] = nextState;
            tp.draft[key] = fromModeState(field.modeKey, nextState);
            delete tp.rawInputs[key];
            delete tp.fieldErrors[key];
            this.reconcileHiddenSectionFields(tp);
            this.w.rerender();
            return true;
        }

        return false;
    }

    onKeyDown(e) {
        const el = e.target;
        if (e.isComposing || e.keyCode === 229) return false;
        if (e.key === 'Enter' && !e.shiftKey && el?.dataset?.cfgInput === 'list-add' && el.dataset?.cfgKey) {
            e.preventDefault();
            this.addListItems(el.dataset.cfgKey);
            return true;
        }
        return false;
    }

    async onAction(act, el) {
        switch (act) {
            case 'adm-cfg-refresh':
                return this.refreshFromServer();
            case 'adm-cfg-raw':
                if (!await this.confirmLeaveIfDirty()) return;
                return this.w.push('adminConfigRaw');
            case 'adm-cfg-section':
                return this.w.push('adminConfigSection', { section: el.dataset.section });
            case 'adm-cfg-jump': {
                const focusKey = el.dataset.focus || null;
                const hiddenTargetKey = el.dataset.hiddenTarget || null;
                return this.w.push('adminConfigSection', {
                    section: el.dataset.section,
                    focusKey,
                    hiddenTargetKey,
                    pendingFocusKey: focusKey,
                });
            }
            case 'adm-cfg-pending-toggle':
                this.pendingBannerOpen = !this.pendingBannerOpen;
                return this.w.rerender();
            case 'adm-cfg-toggle': {
                const key = el.dataset.cfgKey;
                if (!key || !this.top.draft) return;
                this.top.draft[key] = !(this.top.draft[key] === true);
                delete this.top.fieldErrors[key];
                this.reconcileHiddenSectionFields(this.top);
                return this.w.rerender();
            }
            case 'adm-cfg-mode-toggle': {
                const key = el.dataset.cfgKey;
                const field = this.getFieldMeta(key);
                if (!field || !this.top.draft) return;
                const currentlyCustom = this.top.modeStates?.[key]?.mode === 'custom';
                const nextMode = currentlyCustom ? 'disabled' : 'custom';
                const nextCustomVal = this.top.lastCustomValues?.[key] ?? field.defaultCustomValue ?? 0;
                const nextState = { mode: nextMode, value: nextMode === 'custom' ? nextCustomVal : null };
                this.top.modeStates[key] = nextState;
                this.top.draft[key] = fromModeState(field.modeKey, nextState);
                delete this.top.rawInputs[key];
                delete this.top.fieldErrors[key];
                this.reconcileHiddenSectionFields(this.top);
                return this.w.rerender();
            }
            case 'adm-cfg-list-add':
                return this.addListItems(el.dataset.cfgKey);
            case 'adm-cfg-list-remove': {
                const key = el.dataset.cfgKey;
                const idx = Number(el.dataset.index);
                if (!key || !this.top.draft || !Array.isArray(this.top.draft[key])) return;
                if (!Number.isInteger(idx) || idx < 0 || idx >= this.top.draft[key].length) return;
                this.top.draft[key] = this.top.draft[key].filter((_, i) => i !== idx);
                delete this.top.fieldErrors[key];
                return this.w.rerender();
            }
            case 'adm-cfg-pw-eye': {
                const key = el.dataset.cfgKey;
                const input = el.previousElementSibling;
                if (!key || !input) return;
                const show = input.type === 'password';
                input.type = show ? 'text' : 'password';
                const pwKey = `cfg:${key}`;
                if (show) this.w.shownPw.add(pwKey);
                else this.w.shownPw.delete(pwKey);
                return;
            }
            case 'adm-cfg-reset': {
                const state = this.admin.res.structuredConfig?.data;
                if (state) this.resetSectionDraft(this.top, state);
                return this.w.rerender();
            }
            case 'adm-cfg-save':
                return this.sectionSave();
            case 'adm-config-reload':
                return this.rawReload();
            case 'adm-config-save':
                return this.rawSave();
        }
    }
}

function cssEscapeAttr(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
