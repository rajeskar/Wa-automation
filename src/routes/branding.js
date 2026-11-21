const express = require('express');
const router = express.Router();
const { getSystemSettings } = require('../services/database');
const { getCurrentLogoFileInfo } = require('../services/branding-storage');
const { asyncHandler } = require('../utils/errors');

/**
 * GET /api/branding
 * Public endpoint to fetch active app title & logo configuration.
 * Cached for 60 seconds with stale-while-revalidate for instantaneous loads.
 */
router.get('/', asyncHandler(async (req, res) => {
    const settings = await getSystemSettings();
    const logoInfo = getCurrentLogoFileInfo();

    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=30');
    res.json({
        success: true,
        data: {
            app_title: settings.app_title || 'WA Automation',
            logo_url: logoInfo ? settings.logo_url : '',
            has_custom_logo: Boolean(logoInfo && settings.logo_url)
        }
    });
}));

/**
 * GET /api/branding/logo
 * Public endpoint to stream the custom branding logo.
 * Supports conditional GET (304 Not Modified) with ETag / Last-Modified.
 */
router.get('/logo', (req, res) => {
    const info = getCurrentLogoFileInfo();
    if (!info) {
        return res.status(404).json({ success: false, error: 'Custom logo not configured.' });
    }

    const etag = `"${info.size}-${info.mtime.getTime()}"`;
    if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
    }

    res.setHeader('Content-Type', info.mime);
    res.setHeader('Content-Length', info.size);
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', info.mtime.toUTCString());
    res.setHeader('Cache-Control', 'public, max-age=86400, must-revalidate');

    res.sendFile(info.absPath);
});

module.exports = router;
