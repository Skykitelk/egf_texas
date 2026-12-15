/**
 * Runtime UI：Update Now 模态 + initBundles 预装进度
 *
 * 所有玩家可见的文案（含按钮）都从这里取，默认英文。
 * 想改成别的语言或措辞：在扩展目录放一份 ui-text.json（键名见 DEFAULT_TEXT），
 * 构建时会被内联成 window.WebBundleZipper.uiText，运行时覆盖默认值。
 * 也可以在任何脚本之前自己赋值 window.WebBundleZipper.uiText = {...}。
 */
(function (global) {
    const DEFAULT_TEXT = {
        updateAvailable: 'A new version is available. Please update to continue.',
        updateNowButton: 'Update now',
        updateOfflineHint: 'Connection looks lost. Tap the button below to retry.',
        updating: 'Updating...',
        updateFailed: 'Update failed. Please try again.',
        updateFailedWithReason: 'Update failed: {reason}',
        retryButton: 'Retry',
        reloadButton: 'Reload',
        loadingResources: 'Loading resources...',
        loadingBundle: 'Loading {bundle} ({index}/{total})',
        startupFailed: 'Startup failed',
        startupFailedWithReason: 'Startup failed: {reason}',
        initInstallFailed: 'Failed to load startup resources',
        initFailDetail: '{bundle} {version} · {reason}',
        failReasonHttp: 'download failed, HTTP {status}',
        failReasonTimeout: 'download timed out',
        failReasonNetwork: 'network unavailable',
        failReasonStorage: 'not enough device storage',
        failReasonUnzip: 'unpacking failed',
        failReasonCrc: 'checksum mismatch, file corrupted',
        failReasonMissing: 'bundle not in release manifest',
        failReasonIncomplete: 'download incomplete, files missing',
        failReasonUnknown: 'error: {reason}',
        startupTimeout: 'Startup is taking too long. Please reload to retry.',
        slowNetwork: 'Slow network, still installing...',
        engineLoadFailed: 'Failed to load the game engine. Please check your network and refresh.',
        storageUnavailable: 'Storage is unavailable, cannot install resources.',
        cacheUnavailable: 'Cache is unavailable on this device; resources will be downloaded again.',
        releaseNotReady: 'A new version is rolling out. Please refresh in a moment.',
        updateFallback: 'Update is temporarily unavailable. Continuing with the current version.',
    };

    const TEXT = (function () {
        const base = {};
        for (const key in DEFAULT_TEXT) {
            if (Object.prototype.hasOwnProperty.call(DEFAULT_TEXT, key)) {
                base[key] = DEFAULT_TEXT[key];
            }
        }
        let custom = null;
        try {
            custom = (global.WebBundleZipper && global.WebBundleZipper.uiText) || null;
        } catch (_) {}
        if (custom && typeof custom === 'object') {
            for (const key in custom) {
                if (Object.prototype.hasOwnProperty.call(custom, key) && typeof custom[key] === 'string' && custom[key]) {
                    base[key] = custom[key];
                }
            }
        }
        return base;
    })();

    /** 取文案：t('loadingBundle', {bundle:'main', index:1, total:3}) */
    function t(key, vars) {
        let out = TEXT[key];
        if (typeof out !== 'string' || !out) {
            out = DEFAULT_TEXT[key] || key;
        }
        if (vars) {
            for (const name in vars) {
                if (Object.prototype.hasOwnProperty.call(vars, name)) {
                    out = out.split('{' + name + '}').join(String(vars[name]));
                }
            }
        }
        return out;
    }

    /**
     * 运行时替换文案（也可以在脚本加载前直接给 WebBundleZipper.uiText 赋值）。
     * 已经渲染出来的静态文案（按钮、空闲状态的提示行）会顺手刷新；
     * 正在显示的动态文案（进度、错误原因）不动，避免把用户正在看的内容改掉。
     */
    function setText(overrides) {
        if (!overrides || typeof overrides !== 'object') {
            return TEXT;
        }
        const before = {};
        for (const key in TEXT) {
            if (Object.prototype.hasOwnProperty.call(TEXT, key)) {
                before[key] = TEXT[key];
            }
        }
        let changed = false;
        for (const key in overrides) {
            if (Object.prototype.hasOwnProperty.call(overrides, key) && typeof overrides[key] === 'string' && overrides[key]) {
                if (TEXT[key] !== overrides[key]) {
                    changed = true;
                }
                TEXT[key] = overrides[key];
            }
        }
        if (changed) {
            refreshRenderedText(before);
        }
        return TEXT;
    }

    /** 把"还没被动态内容占用"的静态文案换成新值 */
    function refreshRenderedText(before) {
        try {
            const doc = global.document;
            if (!doc) {
                return;
            }
            const nowBtn = doc.getElementById('bz-update-now');
            if (nowBtn) {
                nowBtn.textContent = t('updateNowButton');
            }
            const initRetry = doc.getElementById('bz-init-retry');
            if (initRetry) {
                initRetry.textContent = t('reloadButton');
            }
            const updateRetry = doc.getElementById('bz-update-retry');
            if (updateRetry) {
                updateRetry.textContent = t('retryButton');
            }
            const modalMsg = doc.querySelector('#' + MODAL_ID + ' .bz-modal-message');
            if (modalMsg && modalMsg.textContent === before.updateAvailable) {
                modalMsg.textContent = t('updateAvailable');
            }
            const initStatus = doc.querySelector('#' + INIT_LOADING_ID + ' .bz-init-status');
            if (initStatus && initStatus.textContent === before.loadingResources) {
                initStatus.textContent = t('loadingResources');
            }
            const updateStatus = doc.querySelector('#' + OVERLAY_ID + ' .bz-update-status');
            if (updateStatus && updateStatus.textContent === before.updating) {
                updateStatus.textContent = t('updating');
            }
        } catch (_) {}
    }

    const MODAL_ID = 'bz-runtime-update-modal';
    const OVERLAY_ID = 'bz-runtime-update-overlay';
    const INIT_LOADING_ID = 'bz-init-bundles-loading';

    function ensureOverlayDom() {
        if (global.document.getElementById(OVERLAY_ID)) {
            ensureRetryButton();
            return;
        }
        const overlay = global.document.createElement('div');
        overlay.id = OVERLAY_ID;
        overlay.className = 'bz-hidden';
        overlay.innerHTML =
            '<div class="bz-spinner" aria-label="Updating"></div>' +
            '<p class="bz-update-status"></p>' +
            '<div class="bz-update-progress"><span style="width:0%"></span></div>' +
            '<button type="button" id="bz-update-retry" class="bz-hidden"></button>';
        global.document.body.appendChild(overlay);
        const st = overlay.querySelector('.bz-update-status');
        if (st) {
            st.textContent = t('updating');
        }
        const rb = overlay.querySelector('#bz-update-retry');
        if (rb) {
            rb.textContent = t('retryButton');
        }
    }

    function ensureDom() {
        if (!global.document.getElementById(MODAL_ID)) {
            const wrap = global.document.createElement('div');
            wrap.innerHTML =
                '<div id="' +
                MODAL_ID +
                '" class="bz-hidden" role="dialog" aria-modal="true">' +
                '<div class="bz-modal-panel">' +
                '<p class="bz-modal-message"></p>' +
                '<div class="bz-modal-actions">' +
                '<button type="button" id="bz-update-now"></button>' +
                '</div></div></div>';
            while (wrap.firstChild) {
                global.document.body.appendChild(wrap.firstChild);
            }
        }
        const msg = global.document.querySelector('#' + MODAL_ID + ' .bz-modal-message');
        if (msg) {
            msg.textContent = t('updateAvailable');
        }
        const nowBtnEl = global.document.getElementById('bz-update-now');
        if (nowBtnEl) {
            nowBtnEl.textContent = t('updateNowButton');
        }
        ensureOverlayDom();
        ensureInitLoadingDom();
    }

    function ensureInitLoadingDom() {
        if (global.document.getElementById(INIT_LOADING_ID)) {
            return;
        }
        const el = global.document.createElement('div');
        el.id = INIT_LOADING_ID;
        el.className = 'bz-hidden';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.innerHTML =
            '<div class="bz-spinner" aria-hidden="true"></div>' +
            '<p class="bz-init-status"></p>' +
            '<div class="bz-init-progress"><span style="width:0%"></span></div>' +
            '<p class="bz-init-detail"></p>' +
            '<button type="button" id="bz-init-retry" class="bz-hidden"></button>';
        global.document.body.appendChild(el);
        const st = el.querySelector('.bz-init-status');
        if (st) {
            st.textContent = t('loadingResources');
        }
        const rb = el.querySelector('#bz-init-retry');
        if (rb) {
            rb.textContent = t('reloadButton');
        }
    }

    function ensureRetryButton() {
        const overlay = getOverlay();
        if (!overlay || global.document.getElementById('bz-update-retry')) {
            return;
        }
        const retryBtn = global.document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.id = 'bz-update-retry';
        retryBtn.className = 'bz-hidden';
        retryBtn.textContent = t('retryButton');
        overlay.appendChild(retryBtn);
    }

    function getModal() {
        return global.document.getElementById(MODAL_ID);
    }

    function getOverlay() {
        return global.document.getElementById(OVERLAY_ID);
    }

    function getInitLoading() {
        ensureInitLoadingDom();
        return global.document.getElementById(INIT_LOADING_ID);
    }

    function showRuntimeUpdateModal() {
        try {
            ensureDom();
        } catch (_) {
            // 连 DOM 都建不出来（body 还没就绪、被别的脚本锁死）时：
            // 既不能放行更新，也不能把异常抛给启动流程 —— 那会直接变成启动失败页。
            return Promise.resolve(false);
        }
        return new Promise(function (resolve) {
            const modal = getModal();
            const nowBtn = global.document.getElementById('bz-update-now');
            if (!modal || !nowBtn) {
                // 弹框建不出来时必须回 false：调用方据此放弃这次更新。
                // 原实现 resolve() 无参，调用方 await 完直接开始下载，
                // 等于「更新要花流量，必须由用户确认」这条约束在 UI 异常时完全失效。
                resolve(false);
                return;
            }
            let noticeTimer = null;

            function cleanup() {
                if (noticeTimer) {
                    clearTimeout(noticeTimer);
                    noticeTimer = null;
                }
                modal.classList.add('bz-hidden');
                nowBtn.removeEventListener('click', onAgree);
            }

            function onAgree() {
                cleanup();
                resolve(true);
            }

            // OK-only; no cancel / later
            nowBtn.addEventListener('click', onAgree);
            modal.classList.remove('bz-hidden');

            // 兜底提示：用户长时间不点、或者 WebView 把点击吞了，
            // 界面会一直停在"有新版本"上，看起来像死机。
            // 60 秒后只改文案、不自动继续 —— 更新要花流量，必须由用户确认。
            noticeTimer = setTimeout(function () {
                noticeTimer = null;
                try {
                    const msg = modal.querySelector('.bz-modal-message');
                    if (msg) {
                        msg.textContent = t('updateOfflineHint');
                    }
                } catch (_) {}
            }, 60000);
        });
    }

    function resetRuntimeUpdateOverlay() {
        ensureDom();
        const overlay = getOverlay();
        if (!overlay) {
            return;
        }
        overlay.classList.remove('bz-update-failed');
        const spinner = overlay.querySelector('.bz-spinner');
        const progress = overlay.querySelector('.bz-update-progress');
        const retryBtn = global.document.getElementById('bz-update-retry');
        if (spinner) {
            spinner.classList.remove('bz-hidden');
        }
        if (progress) {
            progress.classList.remove('bz-hidden');
        }
        if (retryBtn) {
            retryBtn.classList.add('bz-hidden');
        }
        setRuntimeUpdateProgress(0);
        setRuntimeUpdateStatus(t('updating'));
    }

    function showRuntimeUpdateOverlay() {
        ensureDom();
        const overlay = getOverlay();
        if (overlay) {
            overlay.classList.remove('bz-hidden');
            resetRuntimeUpdateOverlay();
        }
    }

    function hideRuntimeUpdateOverlay() {
        const overlay = getOverlay();
        if (overlay) {
            overlay.classList.add('bz-hidden');
        }
    }

    function setRuntimeUpdateProgress(percent) {
        const overlay = getOverlay();
        if (!overlay) {
            return;
        }
        const bar = overlay.querySelector('.bz-update-progress span');
        if (bar) {
            const value = Math.max(0, Math.min(100, percent));
            bar.style.width = value.toFixed(1) + '%';
        }
    }

    function setRuntimeUpdateStatus(text) {
        const overlay = getOverlay();
        if (!overlay) {
            return;
        }
        const status = overlay.querySelector('.bz-update-status');
        if (status) {
            status.textContent = text || t('updating');
        }
    }

    function showRuntimeUpdateError(message) {
        ensureDom();
        return new Promise(function (resolve, reject) {
            const overlay = getOverlay();
            const retryBtn = global.document.getElementById('bz-update-retry');
            if (!overlay || !retryBtn) {
                reject(new Error('update retry UI unavailable'));
                return;
            }

            overlay.classList.add('bz-update-failed');
            const spinner = overlay.querySelector('.bz-spinner');
            const progress = overlay.querySelector('.bz-update-progress');
            if (spinner) {
                spinner.classList.add('bz-hidden');
            }
            if (progress) {
                progress.classList.add('bz-hidden');
            }
            setRuntimeUpdateStatus(message || t('updateFailed'));
            retryBtn.classList.remove('bz-hidden');

            function onRetry() {
                retryBtn.removeEventListener('click', onRetry);
                resolve();
            }

            retryBtn.addEventListener('click', onRetry);
        });
    }

    function showInitBundlesLoading() {
        ensureDom();
        const el = getInitLoading();
        if (el) {
            el.classList.remove('bz-hidden');
            el.classList.remove('bz-init-failed');
            const spinner = el.querySelector('.bz-spinner');
            if (spinner) {
                spinner.classList.remove('bz-hidden');
            }
            const progress = el.querySelector('.bz-init-progress');
            if (progress) {
                progress.classList.remove('bz-hidden');
            }
            const retry = el.querySelector('#bz-init-retry');
            if (retry) {
                retry.classList.add('bz-hidden');
            }
            setInitBundlesProgress(0, t('loadingResources'), '');
        }
    }

    /**
     * 启动失败：把遮罩切成"失败态"——保留文案、藏起进度条、给一个能点的按钮。
     *
     * 之前失败只写了 progress(0, msg)，没有按钮；而 90 秒兜底又把整块遮罩藏掉，
     * 实测会得到纯黑屏（用户不知道发生了什么，只能自己猜着刷新）。
     */
    function setInitBundlesFailed(message, detail) {
        ensureDom();
        const el = getInitLoading();
        if (!el) {
            return;
        }
        el.classList.remove('bz-hidden');
        el.classList.add('bz-init-failed');
        const spinner = el.querySelector('.bz-spinner');
        if (spinner) {
            spinner.classList.add('bz-hidden');
        }
        const progress = el.querySelector('.bz-init-progress');
        if (progress) {
            progress.classList.add('bz-hidden');
        }
        setInitBundlesProgress(0, String(message || t('startupFailed')), String(detail || ''));
        const retry = el.querySelector('#bz-init-retry');
        if (retry) {
            retry.classList.remove('bz-hidden');
            if (!retry.__bzBound) {
                retry.__bzBound = true;
                retry.addEventListener('click', function () {
                    try {
                        global.location.reload();
                    } catch (_) {}
                });
            }
        }
    }

    function hideInitBundlesLoading() {
        const el = global.document.getElementById(INIT_LOADING_ID);
        if (el) {
            el.classList.add('bz-hidden');
        }
    }

    function setInitBundlesProgress(percent, statusText, detailText) {
        const el = getInitLoading();
        if (!el) {
            return;
        }
        const value = Math.max(0, Math.min(100, Number(percent) || 0));
        const bar = el.querySelector('.bz-init-progress span');
        if (bar) {
            bar.style.width = value.toFixed(1) + '%';
        }
        const status = el.querySelector('.bz-init-status');
        if (status && statusText != null) {
            status.textContent = statusText;
        }
        const detail = el.querySelector('.bz-init-detail');
        if (detail && detailText != null) {
            detail.textContent = detailText;
        }
    }

    function api() {
        if (!global.WebBundleZipper) {
            global.WebBundleZipper = {};
        }
        return global.WebBundleZipper;
    }

    /**
     * 非阻塞提示：用于「不该打断启动」的通知
     * （例如玩法包有更新、或新版本资源还在生效中，稍后刷新即可）。
     */
    function showUpdateToast(message, durationMs) {
        try {
            const doc = global.document;
            if (!doc || !doc.body) {
                return;
            }
            const id = 'bz-update-toast';
            let el = doc.getElementById(id);
            if (!el) {
                el = doc.createElement('div');
                el.id = id;
                el.style.cssText =
                    'position:fixed;left:50%;bottom:28px;transform:translate(-50%,8px);' +
                    'max-width:80vw;padding:10px 16px;border-radius:10px;' +
                    'background:rgba(20,20,24,.86);color:#fff;font-size:13px;line-height:1.5;' +
                    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
                    'z-index:2147483000;pointer-events:none;opacity:0;' +
                    'transition:opacity .2s ease,transform .2s ease;text-align:center;';
                doc.body.appendChild(el);
            }
            el.textContent = String(message || '');
            // 触发一次 reflow，保证 transition 生效
            void el.offsetHeight;
            el.style.opacity = '1';
            el.style.transform = 'translate(-50%,0)';
            clearTimeout(el.__bzToastTimer);
            el.__bzToastTimer = setTimeout(function () {
                el.style.opacity = '0';
                el.style.transform = 'translate(-50%,8px)';
            }, Math.max(1200, Number(durationMs) || 4200));
        } catch (_) {}
    }

    function closeInitBundlesLoading() {
        hideInitBundlesLoading();
    }

    const root = api();
    root.UI = {
        t: t,
        text: TEXT,
        setText: setText,
        ensureDom: ensureDom,
        showRuntimeUpdateModal: showRuntimeUpdateModal,
        showRuntimeUpdateOverlay: showRuntimeUpdateOverlay,
        hideRuntimeUpdateOverlay: hideRuntimeUpdateOverlay,
        resetRuntimeUpdateOverlay: resetRuntimeUpdateOverlay,
        setRuntimeUpdateProgress: setRuntimeUpdateProgress,
        setRuntimeUpdateStatus: setRuntimeUpdateStatus,
        showRuntimeUpdateError: showRuntimeUpdateError,
        showInitBundlesLoading: showInitBundlesLoading,
        hideInitBundlesLoading: hideInitBundlesLoading,
        setInitBundlesProgress: setInitBundlesProgress,
        setInitBundlesFailed: setInitBundlesFailed,
        showUpdateToast: showUpdateToast,
        closeInitBundlesLoading: closeInitBundlesLoading,
    };
    root.closeInitBundlesLoading = closeInitBundlesLoading;
    root.setInitBundlesFailed = setInitBundlesFailed;
})(typeof window !== 'undefined' ? window : self);
