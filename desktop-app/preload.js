// The bridge the renderer uses to hand a downloaded update to the OS. The
// main process owns the network and the filesystem, so the renderer only
// names the asset to fetch and listens for progress; no Node API crosses the
// context boundary.
//
// Preload scripts run as sandboxed CommonJS regardless of the package's
// `"type": "module"`, so this file uses `require`, not ESM imports.
const { contextBridge, ipcRenderer, webFrame } = require('electron');

if (process.isMainFrame) {
    let progressCallback = null;
    let moveProgressCallback = null;

    ipcRenderer.on('luker:update-progress', (_event, progress) => {
        if (typeof progressCallback === 'function') {
            progressCallback(progress);
        }
    });

    ipcRenderer.on('luker:data-move-progress', (_event, progress) => {
        if (typeof moveProgressCallback === 'function') {
            moveProgressCallback(progress);
        }
    });

    contextBridge.exposeInMainWorld('LukerDesktop', {
        platform: process.platform,
        arch: process.arch,
        installFlavour: ipcRenderer.sendSync('luker:install-flavour'),
        getDataDirectory: () => ipcRenderer.invoke('luker:get-data-directory'),
        chooseDataDirectory: () => ipcRenderer.invoke('luker:choose-data-directory'),
        getStartupFailure: () => ipcRenderer.invoke('luker:get-startup-failure'),
        retryStartup: (options) => ipcRenderer.invoke('luker:retry-startup', options),
        openStartupDataDirectory: () => ipcRenderer.invoke('luker:open-startup-data-directory'),
        getNativeHealthSnapshot: () => ipcRenderer.invoke('luker:get-native-health-snapshot'),
        consumePendingRendererExit: () => ipcRenderer.invoke('luker:consume-pending-renderer-exit'),
        installUpdateFromUrl: (url, name) => ipcRenderer.invoke('luker:install-update', { url, name }),
        setOpenExternalLinksInBrowser: (enabled) => ipcRenderer.invoke('luker:external-link-policy', Boolean(enabled)),
        onUpdateProgress: (callback) => {
            progressCallback = callback;
        },
        onDataMoveProgress: (callback) => {
            moveProgressCallback = callback;
        },
        onNativeHealth: (callback) => {
            if (typeof callback !== 'function') {
                throw new TypeError('onNativeHealth callback must be a function');
            }
            const listener = (_event, detail) => {
                callback(detail);
            };
            ipcRenderer.on('luker:native-health', listener);
            let unsubscribed = false;
            return () => {
                if (unsubscribed) {
                    return;
                }
                unsubscribed = true;
                ipcRenderer.removeListener('luker:native-health', listener);
            };
        },
    });
}

// Electron does not implement `window.prompt()` natively: the top-level frame
// throws `Error: prompt() is not supported.` and subframes (`srcdoc`, `blob:`,
// `about:blank`) return `null` without showing a dialog. Expose a synchronous
// IPC bridge in every frame and install a spec-compatible `window.prompt`
// implementation across the frame and any unnavigated same-origin child realms.
contextBridge.exposeInMainWorld('__lukerDesktopPrompt', (message, defaultValue) => {
    return ipcRenderer.sendSync('luker:js-prompt', { message, defaultValue });
});

function installMainWorldPrompt() {
    const invoke = window.__lukerDesktopPrompt;
    if (typeof invoke !== 'function') {
        return;
    }

    const patchedWindows = new WeakSet();
    const observedDocs = new WeakSet();
    const attachedLoadIframes = new WeakSet();

    function isModalAllowed(targetWin) {
        let current = targetWin;
        while (current) {
            let frameEl = null;
            try {
                frameEl = current.frameElement;
            } catch {
                break;
            }
            if (!frameEl) {
                break;
            }
            if (
                typeof frameEl.hasAttribute === 'function'
                && frameEl.hasAttribute('sandbox')
                && (!frameEl.sandbox || !frameEl.sandbox.contains('allow-modals'))
            ) {
                return false;
            }
            try {
                current = current.parent === current ? null : current.parent;
            } catch {
                break;
            }
        }
        return true;
    }

    function patchIframeElement(iframe, readRawWin) {
        if (!iframe) {
            return;
        }
        const childWin = readRawWin ? readRawWin(iframe) : iframe.contentWindow;
        if (childWin) {
            installOnWindow(childWin);
        }
        if (!attachedLoadIframes.has(iframe) && typeof iframe.addEventListener === 'function') {
            attachedLoadIframes.add(iframe);
            iframe.addEventListener('load', () => {
                const loadedWin = readRawWin ? readRawWin(iframe) : iframe.contentWindow;
                if (loadedWin) {
                    installOnWindow(loadedWin);
                }
            });
        }
    }

    function hookIframePrototype(targetWin) {
        const IframeCtor = targetWin.HTMLIFrameElement;
        const proto = IframeCtor && IframeCtor.prototype;
        if (!proto) {
            return;
        }
        const cwDesc = Object.getOwnPropertyDescriptor(proto, 'contentWindow');
        const cdDesc = Object.getOwnPropertyDescriptor(proto, 'contentDocument');
        const readRawWin = (el) => (cwDesc && typeof cwDesc.get === 'function' ? cwDesc.get.call(el) : el.contentWindow);
        if (cwDesc && typeof cwDesc.get === 'function' && cwDesc.configurable) {
            Object.defineProperty(proto, 'contentWindow', {
                configurable: true,
                enumerable: cwDesc.enumerable,
                get() {
                    const win = cwDesc.get.call(this);
                    if (win) {
                        installOnWindow(win);
                    }
                    return win;
                },
            });
        }
        if (cdDesc && typeof cdDesc.get === 'function' && cdDesc.configurable) {
            Object.defineProperty(proto, 'contentDocument', {
                configurable: true,
                enumerable: cdDesc.enumerable,
                get() {
                    const win = readRawWin(this);
                    if (win) {
                        installOnWindow(win);
                    }
                    return cdDesc.get.call(this);
                },
            });
        }
    }

    function observeDocument(targetWin) {
        let doc = null;
        try {
            doc = targetWin.document;
        } catch {
            return;
        }
        if (!doc || observedDocs.has(doc)) {
            return;
        }
        observedDocs.add(doc);

        const scan = (root) => {
            if (!root || typeof root.querySelectorAll !== 'function') {
                return;
            }
            const frames = root.querySelectorAll('iframe');
            for (let i = 0; i < frames.length; i += 1) {
                patchIframeElement(frames[i]);
            }
        };
        scan(doc);

        const Observer = targetWin.MutationObserver;
        if (typeof Observer === 'function') {
            const observer = new Observer((mutations) => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (!node || node.nodeType !== 1) {
                            continue;
                        }
                        if (node.tagName === 'IFRAME') {
                            patchIframeElement(node);
                        } else {
                            scan(node);
                        }
                    }
                }
            });
            observer.observe(doc, { childList: true, subtree: true });
        }
    }

    function installOnWindow(targetWin) {
        if (!targetWin) {
            return;
        }
        let alreadyPatched = false;
        try {
            alreadyPatched = patchedWindows.has(targetWin);
            void targetWin.document;
        } catch {
            return;
        }
        if (!alreadyPatched) {
            patchedWindows.add(targetWin);
            const promptFn = function prompt(message = '', defaultValue = '') {
                const normalizedMessage = `${message}`;
                const normalizedDefault = `${defaultValue}`;
                if (!isModalAllowed(targetWin)) {
                    return null;
                }
                return invoke(normalizedMessage, normalizedDefault);
            };
            Object.defineProperty(targetWin, 'prompt', {
                configurable: true,
                enumerable: true,
                writable: true,
                value: promptFn,
            });
            if (typeof targetWin.open === 'function') {
                const origOpen = targetWin.open;
                Object.defineProperty(targetWin, 'open', {
                    configurable: true,
                    enumerable: true,
                    writable: true,
                    value: function open(...args) {
                        const opened = origOpen.apply(this, args);
                        if (opened) {
                            installOnWindow(opened);
                        }
                        return opened;
                    },
                });
            }
            hookIframePrototype(targetWin);
        }
        observeDocument(targetWin);
    }

    installOnWindow(window);
}

void webFrame.executeJavaScript(`(${installMainWorldPrompt.toString()})();`);
