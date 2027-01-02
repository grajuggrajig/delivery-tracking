(() => {
    let IDLE_TIMEOUT_MS = 30 * 60 * 1000;          // ไม่มีการใช้งาน 30 นาที
    let IDLE_WARNING_MS = 60 * 1000;               // เตือนก่อนออกจากระบบ 60 วินาที
    const IDLE_CHECK_INTERVAL_MS = 1000;           // ตรวจสอบทุก 1 วินาที
    const IDLE_LAST_ACTIVE_KEY = 'app_idle_last_active_ts';
    const THROTTLE_MS = 1500;                      // ลดการเขียน localStorage ถี่เกินไป
    const NAV_GRACE_MS = 1500;                     // กัน modal เด้งแว็บตอนเปิดหน้าใหม่ / bfcache
    const FALLBACK_STYLE_ID = 'idle-logout-fallback-style';

    let idleCheckTimer = null;
    let idleActivityBound = false;
    let navLifecycleBound = false;
    let isAutoLoggingOut = false;
    let isIdleModalOpen = false;
    let isWatcherRunning = false;
    let isNavigatingAway = false;
    let pageReadyAtTs = 0;
    let lastWriteTs = 0;
    let authBound = false;
    let customLogoutHandler = null;
    let customNotifyHandler = null;

    function ensureIdleModalStyles() {
        if (document.getElementById(FALLBACK_STYLE_ID)) return;
        const target = document.head || document.documentElement;
        if (!target) return;

        const style = document.createElement('style');
        style.id = FALLBACK_STYLE_ID;
        style.textContent = `
            #idle-warning-modal {
                position: fixed;
                inset: 0;
                z-index: 2147483640;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 1rem;
                background-color: rgba(15, 23, 42, 0.65);
                backdrop-filter: blur(4px);
            }
            #idle-warning-modal.hidden {
                display: none !important;
            }
            @media print {
                #idle-warning-modal {
                    display: none !important;
                }
            }
        `.trim();
        target.appendChild(style);
    }

    function ensureIdleModalExists() {
        ensureIdleModalStyles();
        if (!document.body || document.getElementById('idle-warning-modal')) return;

        const wrapper = document.createElement('div');
        wrapper.innerHTML = `
            <div id="idle-warning-modal" class="hidden fixed inset-0 z-[80] bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-4" style="display: none;">
                <div class="bg-white/95 backdrop-blur-xl rounded-3xl shadow-2xl border border-white max-w-sm w-full p-6 text-center">
                    <div class="w-14 h-14 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto mb-3 border border-amber-200">
                        <i class="fa-solid fa-hourglass-half text-2xl animate-pulse"></i>
                    </div>
                    <h3 class="text-base sm:text-lg font-bold text-slate-900 mb-1">เซสชันกำลังจะหมดอายุ</h3>
                    <p class="text-xs sm:text-sm text-slate-500 mb-4">
                        ไม่พบการใช้งาน ระบบจะออกจากระบบอัตโนมัติใน
                    </p>

                    <div class="mb-5 py-3 px-4 rounded-2xl bg-amber-50/90 border border-amber-200/80">
                        <span id="idle-countdown-seconds" class="text-3xl font-extrabold text-amber-700 tabular-nums">60</span>
                        <span class="text-xs font-semibold text-amber-800 ml-1.5">วินาที</span>
                    </div>

                    <div class="flex items-center justify-center gap-2.5">
                        <button type="button" data-idle-logout-now
                            class="flex-1 px-4 py-2.5 text-xs sm:text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-2xl transition-colors cursor-pointer">
                            ออกจากระบบเลย
                        </button>
                        <button type="button" data-idle-stay
                            class="flex-1 px-4 py-2.5 text-xs sm:text-sm font-semibold text-white bg-teal-600 hover:bg-teal-700 rounded-2xl transition-colors shadow-sm cursor-pointer">
                            อยู่ต่อ
                        </button>
                    </div>
                </div>
            </div>
        `.trim();

        const modalEl = wrapper.firstElementChild;
        document.body.appendChild(modalEl);

        modalEl.querySelector('[data-idle-logout-now]')?.addEventListener('click', performIdleLogout);
        modalEl.querySelector('[data-idle-stay]')?.addEventListener('click', stayLoggedInFromIdleModal);
    }

    function wireExistingModalButtons() {
        const modal = document.getElementById('idle-warning-modal');
        if (!modal || modal.dataset.idleWired === '1') return;

        modal.querySelector('[onclick*="performIdleLogout"]')?.addEventListener('click', (e) => {
            e.preventDefault();
            performIdleLogout();
        });
        modal.querySelector('[onclick*="stayLoggedInFromIdleModal"]')?.addEventListener('click', (e) => {
            e.preventDefault();
            stayLoggedInFromIdleModal();
        });
        modal.dataset.idleWired = '1';
    }

    function hasAuthenticatedSession() {
        if (window.firebase?.auth) {
            try {
                if (firebase.auth().currentUser) return true;
            } catch (_) {}
        }
        return Boolean(window.currentUser);
    }

    function notify(message, type = 'info') {
        if (typeof customNotifyHandler === 'function') {
            customNotifyHandler(message, type);
            return;
        }
        if (typeof window.showToast === 'function') {
            window.showToast(message, type);
        }
    }

    function writeLastActive(ts) {
        lastWriteTs = ts;
        try {
            localStorage.setItem(IDLE_LAST_ACTIVE_KEY, String(ts));
        } catch (_) {}
    }

    function recordUserActivity(force = false) {
        if (!isWatcherRunning || isNavigatingAway || !hasAuthenticatedSession() || isAutoLoggingOut) return;

        const now = Date.now();

        if (isIdleModalOpen) {
            hideIdleWarningModal();
            writeLastActive(now);
            return;
        }

        if (!force && now - lastWriteTs < THROTTLE_MS) return;
        writeLastActive(now);
    }

    function getLastActivityTs() {
        try {
            const raw = localStorage.getItem(IDLE_LAST_ACTIVE_KEY);
            const parsed = Number(raw);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        } catch (_) {
            return null;
        }
    }

    function showIdleWarningModal(remainingSec) {
        if (isNavigatingAway || document.hidden || !hasAuthenticatedSession() || isAutoLoggingOut) return;
        if (Date.now() - pageReadyAtTs < NAV_GRACE_MS) return;

        ensureIdleModalExists();
        wireExistingModalButtons();
        const modal = document.getElementById('idle-warning-modal');
        const counterEl = document.getElementById('idle-countdown-seconds');
        if (counterEl) {
            counterEl.textContent = String(Math.max(0, Math.ceil(remainingSec)));
        }
        if (modal) {
            modal.classList.remove('hidden');
            modal.style.display = 'flex';
        }
        isIdleModalOpen = true;
    }

    function hideIdleWarningModal() {
        const modal = document.getElementById('idle-warning-modal');
        if (modal) {
            modal.classList.add('hidden');
            modal.style.display = 'none';
        }
        isIdleModalOpen = false;
    }

    function stayLoggedInFromIdleModal() {
        hideIdleWarningModal();
        writeLastActive(Date.now());
        notify('ต่อเวลาใช้งานเรียบร้อยแล้ว', 'success');
    }

    async function defaultLogout() {
        try {
            if (typeof window.detachListeners === 'function') {
                window.detachListeners();
            }
            if (window.firebase?.auth && firebase.auth().currentUser) {
                await firebase.auth().signOut();
            }
        } catch (err) {
            console.error('Idle logout error:', err);
        } finally {
            window.location.replace('login.html');
        }
    }

    async function performIdleLogout() {
        if (isAutoLoggingOut || isNavigatingAway) return;
        isAutoLoggingOut = true;
        hideIdleWarningModal();
        stopIdleLogoutWatcher();

        try {
            localStorage.removeItem(IDLE_LAST_ACTIVE_KEY);
        } catch (_) {}

        notify('ครบกำหนดเวลา ระบบกำลังออกจากระบบอัตโนมัติ...', 'error');
        await new Promise((resolve) => setTimeout(resolve, 400));

        if (typeof customLogoutHandler === 'function') {
            await customLogoutHandler();
        } else if (typeof window.handleLogout === 'function') {
            await window.handleLogout();
        } else {
            await defaultLogout();
        }
    }

    function checkIdleTimeout() {
        if (!isWatcherRunning || isNavigatingAway || document.hidden || !hasAuthenticatedSession() || isAutoLoggingOut) return;
        if (Date.now() - pageReadyAtTs < NAV_GRACE_MS) return;

        const lastActiveTs = getLastActivityTs() ?? Date.now();
        const elapsed = Date.now() - lastActiveTs;
        const remainingMs = IDLE_TIMEOUT_MS - elapsed;

        if (remainingMs <= 0) {
            performIdleLogout();
            return;
        }

        if (remainingMs <= IDLE_WARNING_MS) {
            showIdleWarningModal(remainingMs / 1000);
        } else if (isIdleModalOpen) {
            hideIdleWarningModal();
        }
    }

    function bindNavigationLifecycleOnce() {
        if (navLifecycleBound) return;

        const markLeaving = () => {
            isNavigatingAway = true;
            stopIdleLogoutWatcher();
        };

        window.addEventListener('pagehide', markLeaving);
        window.addEventListener('beforeunload', markLeaving);

        document.addEventListener('click', (e) => {
            const link = e.target?.closest?.('a[href]');
            if (!link) return;
            const href = (link.getAttribute('href') || '').trim();
            if (!href || href.startsWith('#') || href.toLowerCase().startsWith('javascript:')) return;
            if (link.target === '_blank') return;
            markLeaving();
        }, { capture: true });

        window.addEventListener('pageshow', () => {
            isNavigatingAway = false;
            pageReadyAtTs = Date.now();
            hideIdleWarningModal();
            if (hasAuthenticatedSession() && !isAutoLoggingOut) {
                startIdleLogoutWatcher();
            }
        });

        navLifecycleBound = true;
    }

    function bindActivityListenersOnce() {
        if (idleActivityBound) return;
        const events = ['mousedown', 'pointerdown', 'click', 'keydown', 'input', 'scroll', 'wheel', 'touchstart', 'touchmove'];
        events.forEach((evt) => {
            window.addEventListener(evt, () => recordUserActivity(false), { passive: true });
        });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                hideIdleWarningModal();
            } else if (!isNavigatingAway) {
                pageReadyAtTs = Date.now();
                checkIdleTimeout();
            }
        });

        window.addEventListener('storage', (e) => {
            if (e.key !== IDLE_LAST_ACTIVE_KEY || isNavigatingAway || !hasAuthenticatedSession() || isAutoLoggingOut) return;
            if (!e.newValue) {
                performIdleLogout();
            } else {
                checkIdleTimeout();
            }
        });

        idleActivityBound = true;
    }

    function startIdleLogoutWatcher() {
        bindNavigationLifecycleOnce();
        if (isNavigatingAway || isAutoLoggingOut) return;

        ensureIdleModalExists();
        wireExistingModalButtons();
        hideIdleWarningModal();

        const now = Date.now();
        if (!pageReadyAtTs) pageReadyAtTs = now;

        const existingTs = getLastActivityTs();
        const staleThresholdMs = Math.max(0, IDLE_TIMEOUT_MS - IDLE_WARNING_MS);
        if (!existingTs || existingTs > now + 5000 || (now - existingTs >= staleThresholdMs)) {
            writeLastActive(now);
        }

        bindActivityListenersOnce();

        if (isWatcherRunning && idleCheckTimer) return;

        isWatcherRunning = true;
        if (idleCheckTimer) clearInterval(idleCheckTimer);
        idleCheckTimer = setInterval(checkIdleTimeout, IDLE_CHECK_INTERVAL_MS);
        setTimeout(checkIdleTimeout, NAV_GRACE_MS);
    }

    function stopIdleLogoutWatcher() {
        isWatcherRunning = false;
        hideIdleWarningModal();
        if (idleCheckTimer) {
            clearInterval(idleCheckTimer);
            idleCheckTimer = null;
        }
    }

    function bindFirebaseAuthAutoWatch() {
        if (authBound || !window.firebase?.auth) return;
        try {
            firebase.auth().onAuthStateChanged((user) => {
                if (user && !isNavigatingAway) {
                    startIdleLogoutWatcher();
                } else {
                    stopIdleLogoutWatcher();
                }
            });
            authBound = true;
        } catch (_) {}
    }

    window.IdleLogout = {
        configure(options = {}) {
            if (typeof options.onLogout === 'function') customLogoutHandler = options.onLogout;
            if (typeof options.onNotify === 'function') customNotifyHandler = options.onNotify;

            const timeoutMinutes = Number(options.timeoutMinutes);
            if (Number.isFinite(timeoutMinutes) && timeoutMinutes > 0) {
                IDLE_TIMEOUT_MS = timeoutMinutes * 60 * 1000;
            }
            const warningSeconds = Number(options.warningSeconds);
            if (Number.isFinite(warningSeconds) && warningSeconds >= 0) {
                IDLE_WARNING_MS = warningSeconds * 1000;
            }
        },
        start: startIdleLogoutWatcher,
        stop: stopIdleLogoutWatcher,
        recordActivity: () => recordUserActivity(true),
        check: checkIdleTimeout
    };

    window.startIdleLogoutWatcher = startIdleLogoutWatcher;
    window.stopIdleLogoutWatcher = stopIdleLogoutWatcher;
    window.stayLoggedInFromIdleModal = stayLoggedInFromIdleModal;
    window.performIdleLogout = performIdleLogout;

    document.addEventListener('DOMContentLoaded', () => {
        isNavigatingAway = false;
        pageReadyAtTs = Date.now();
        ensureIdleModalExists();
        wireExistingModalButtons();
        bindNavigationLifecycleOnce();
        bindFirebaseAuthAutoWatch();
        if (hasAuthenticatedSession()) {
            startIdleLogoutWatcher();
        }
    });
})();
