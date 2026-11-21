/**
 * public/js/branding.js — Universal White-Label & Dynamic Branding Script.
 *
 * Implements:
 *   - Instant zero-flicker rendering using localStorage cache.
 *   - Automatic replacement of document title, favicon, [data-brand-title], and [data-brand-logo].
 *   - Background non-blocking sync with /api/branding.
 *   - Real-time cross-tab updates via BroadcastChannel.
 */

(function () {
    const STORAGE_KEY = 'wa_branding_cache';
    const CHANNEL_NAME = 'wa_branding_sync';

    let bc = null;
    try {
        if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
            bc = new BroadcastChannel(CHANNEL_NAME);
            bc.onmessage = function (event) {
                if (event && event.data && event.data.type === 'BRANDING_UPDATED') {
                    applyBranding(event.data.data);
                }
            };
        }
    } catch (_) {}

    function getCachedBranding() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (_) {
            return null;
        }
    }

    function setCachedBranding(data) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        } catch (_) {}
    }

    function updateFavicon(logoUrl) {
        if (typeof document === 'undefined') return;
        let link = document.querySelector("link[rel*='icon']");
        if (logoUrl) {
            if (!link) {
                link = document.createElement('link');
                link.rel = 'shortcut icon';
                document.head.appendChild(link);
            }
            link.href = logoUrl;
        }
    }

    function applyBranding(branding) {
        if (!branding || !branding.app_title) return;

        const title = branding.app_title;
        const logoUrl = branding.has_custom_logo && branding.logo_url ? branding.logo_url : '';

        // 1. Update Document Title
        if (document.title) {
            if (document.title.includes('WA Automation')) {
                document.title = document.title.replace(/WA Automation/g, title);
            } else if (document.title.includes('WhatsApp Automation')) {
                document.title = document.title.replace(/WhatsApp Automation/g, title);
            }
        }

        // 2. Update Browser Tab Favicon
        if (logoUrl) {
            updateFavicon(logoUrl);
        }

        // 3. Update all data-brand-title elements & standard classes
        const titleSelectors = [
            '[data-brand-title]',
            '.logo-title',
            '.mobile-title'
        ];
        const titleElements = document.querySelectorAll(titleSelectors.join(','));
        titleElements.forEach(el => {
            el.textContent = title;
        });

        // 4. Update all data-brand-logo elements & brand marks
        const logoContainers = document.querySelectorAll('[data-brand-logo], .brand-mark, .logo-icon');
        logoContainers.forEach(container => {
            let img = container.querySelector('.brand-logo-img');
            const fallbackElements = container.querySelectorAll(':not(.brand-logo-img)');

            if (logoUrl) {
                if (!img) {
                    img = document.createElement('img');
                    img.className = 'brand-logo-img';
                    img.alt = title;
                    container.appendChild(img);
                }
                if (img.getAttribute('src') !== logoUrl) {
                    img.src = logoUrl;
                }
                img.style.display = 'block';
                fallbackElements.forEach(el => {
                    el.style.display = 'none';
                });
                container.classList.add('has-custom-logo');
            } else {
                if (img) img.style.display = 'none';
                fallbackElements.forEach(el => {
                    el.style.display = '';
                });
                container.classList.remove('has-custom-logo');
            }
        });
    }

    // Apply cached branding immediately (even before DOMContentLoaded if possible)
    const cached = getCachedBranding();
    if (cached) {
        if (document.body) {
            applyBranding(cached);
        } else {
            document.addEventListener('DOMContentLoaded', () => applyBranding(cached));
        }
    }

    // Always fetch latest branding in background
    async function syncBranding() {
        try {
            const res = await fetch('/api/branding', { credentials: 'same-origin' });
            if (!res.ok) return;
            const json = await res.json();
            if (json && json.success && json.data) {
                const latest = json.data;
                setCachedBranding(latest);
                applyBranding(latest);
            }
        } catch (_) {}
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            const currentCache = getCachedBranding();
            if (currentCache) applyBranding(currentCache);
            syncBranding();
        });
    } else {
        const currentCache = getCachedBranding();
        if (currentCache) applyBranding(currentCache);
        syncBranding();
    }

    // Re-verify after full window load to make sure late icon hydration doesn't override
    window.addEventListener('load', () => {
        const currentCache = getCachedBranding();
        if (currentCache) applyBranding(currentCache);
    });

    // Expose utility for admin panel to broadcast updates instantly
    window.notifyBrandingUpdated = function (newBranding) {
        setCachedBranding(newBranding);
        applyBranding(newBranding);
        if (bc) {
            try {
                bc.postMessage({ type: 'BRANDING_UPDATED', data: newBranding });
            } catch (_) {}
        }
    };
})();
