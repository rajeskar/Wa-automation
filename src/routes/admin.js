const express = require('express');
const router = express.Router();
const multer = require('multer');

const {
    listUsers, getUserById, updateUser, deleteUserCascade,
    getUserStats, getPlatformStats, countOrphanedRows,
    getSystemSettings, setSystemSetting
} = require('../services/database');
const { getStatus, destroyClientForUser } = require('../services/whatsapp-client');
const { revokeAllSessionsForUser } = require('../config/auth');
const { requireId, optionalString, clampInt, requireEnum, LIMITS } = require('../utils/validate');
const { asyncHandler } = require('../utils/errors');
const {
    saveBrandingLogo, removeBrandingLogo, getCurrentLogoFileInfo, MAX_BRANDING_SIZE_BYTES
} = require('../services/branding-storage');

const logoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BRANDING_SIZE_BYTES }
});

function handleLogoUpload(req, res, next) {
    logoUpload.single('logo')(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ success: false, error: 'Logo image exceeds maximum allowed limit of 2 MB.' });
            }
            return res.status(400).json({ success: false, error: err.message || 'Logo upload failed' });
        }
        next();
    });
}

function publicUser(u) {
    if (!u) return null;
    const { password_hash, ...rest } = u;
    return rest;
}

// ─── Platform-wide overview ───────────────────────────────────
router.get('/stats', asyncHandler(async (req, res) => {
    res.json({ success: true, data: await getPlatformStats() });
}));

// ─── List every account with usage + WhatsApp connection status ──
router.get('/users', asyncHandler(async (req, res) => {
    const rawUsers = await listUsers();
    const users = await Promise.all(rawUsers.map(async (u) => {
        const stats = await getUserStats(u.id);
        const wa = getStatus(u.id);
        return { ...publicUser(u), stats, whatsapp: wa };
    }));
    res.json({ success: true, data: users });
}));

// ─── Single account detail ────────────────────────────────────
router.get('/users/:id', asyncHandler(async (req, res) => {
    const id = requireId(req.params.id, 'user id');
    const user = await getUserById(id);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });
    const stats = await getUserStats(user.id);
    const wa = getStatus(user.id);
    res.json({ success: true, data: { ...publicUser(user), stats, whatsapp: wa } });
}));

// ─── Suspend / activate / change plan / set limits / change role ──
router.patch('/users/:id', asyncHandler(async (req, res) => {
    const id = requireId(req.params.id, 'user id');
    const target = await getUserById(id);
    if (!target) return res.status(404).json({ success: false, error: 'User not found' });

    if (id === req.user.id && (req.body?.status === 'suspended' || req.body?.status === 'rejected' || req.body?.status === 'pending' || req.body?.role === 'user')) {
        return res.status(400).json({ success: false, error: 'You cannot suspend, demote, or deactivate your own admin account.' });
    }

    // Explicit allow-list, one field at a time. Anything not named here —
    // email, password_hash, id, created_at — is not writable through this
    // route no matter what the request body contains.
    const fields = {};
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
    const { status, plan, message_limit, rule_limit, role, business_name, owner_name } = body;

    if (status !== undefined) fields.status = requireEnum(status, ['active', 'suspended', 'pending', 'rejected'], 'status');
    if (role !== undefined) fields.role = requireEnum(role, ['admin', 'user'], 'role');
    if (plan !== undefined) fields.plan = optionalString(plan, 'plan', 40);
    if (message_limit !== undefined) fields.message_limit = clampInt(message_limit, { min: 0, max: 100000000, fallback: 0 });
    if (rule_limit !== undefined) fields.rule_limit = clampInt(rule_limit, { min: 0, max: 100000, fallback: 0 });
    if (business_name !== undefined) fields.business_name = optionalString(business_name, 'business_name', LIMITS.CONTACT_NAME);
    if (owner_name !== undefined) fields.owner_name = optionalString(owner_name, 'owner_name', LIMITS.CONTACT_NAME);
    if (body.wa_enabled !== undefined) fields.wa_enabled = body.wa_enabled ? 1 : 0;

    const updated = await updateUser(id, fields);

    // Role changes must apply to sessions that already exist: a demoted admin
    // holds a token carrying role:"admin", and although middleware/auth.js
    // re-reads the role from the database on every request, revoking removes
    // any reliance on that single downstream check.
    if (fields.role && fields.role !== target.role) {
        revokeAllSessionsForUser(id);
    }

    // If suspended or rejected, tear down their live WhatsApp session (and its Chrome
    // process, and its SSE streams) so it can't keep sending on their behalf.
    if (fields.status && fields.status !== 'active') {
        try { await destroyClientForUser(id); } catch (e) { /* non-fatal */ }
    }

    // If WhatsApp access was revoked, immediately tear down their active
    // WhatsApp session so they can't keep sending messages after losing access.
    if (fields.wa_enabled === 0) {
        try { await destroyClientForUser(id); } catch (e) { /* non-fatal */ }
    }

    res.json({ success: true, data: publicUser(updated) });
}));

// ─── Approve a pending account ────────────────────────────────
router.post('/users/:id/approve', asyncHandler(async (req, res) => {
    const id = requireId(req.params.id, 'user id');
    const target = await getUserById(id);
    if (!target) return res.status(404).json({ success: false, error: 'User not found' });

    const updated = await updateUser(id, { status: 'active' });
    res.json({ success: true, data: publicUser(updated) });
}));

// ─── Reject a pending account ─────────────────────────────────
router.post('/users/:id/reject', asyncHandler(async (req, res) => {
    const id = requireId(req.params.id, 'user id');
    if (id === req.user.id) {
        return res.status(400).json({ success: false, error: 'You cannot reject your own admin account.' });
    }
    const target = await getUserById(id);
    if (!target) return res.status(404).json({ success: false, error: 'User not found' });

    revokeAllSessionsForUser(id);
    try { await destroyClientForUser(id); } catch (e) { /* non-fatal */ }

    const updated = await updateUser(id, { status: 'rejected' });
    res.json({ success: true, data: publicUser(updated) });
}));

// ─── Delete an account and everything it owns ─────────────────
router.delete('/users/:id', asyncHandler(async (req, res) => {
    const id = requireId(req.params.id, 'user id');
    if (id === req.user.id) {
        return res.status(400).json({ success: false, error: 'You cannot delete your own account while logged in as it.' });
    }
    const target = await getUserById(id);
    if (!target) return res.status(404).json({ success: false, error: 'User not found' });

    // Order matters. Kill the live session first — awaited, unlike before, so
    // the browser and its SSE streams are actually gone before the rows
    // disappear underneath them. A background WhatsApp handler firing against
    // a deleted user_id would otherwise re-insert orphaned message rows.
    revokeAllSessionsForUser(id);
    try { await destroyClientForUser(id); } catch (e) { /* non-fatal */ }

    await deleteUserCascade(id);

    // Prove it. A cascade that silently missed a table leaves another
    // tenant's dashboard counting rows nobody owns, and the next account to
    // be assigned this id inherits them.
    const leftovers = await countOrphanedRows(id);
    if (leftovers.total > 0) {
        console.error(`❌ Account ${id} deletion left ${leftovers.total} orphaned rows:`, leftovers.byTable);
        return res.status(500).json({
            success: false,
            error: 'The account was partially deleted. An administrator has been alerted.'
        });
    }

    res.json({ success: true });
}));

// ─── Branding Settings ───────────────────────────────────────
router.get('/branding', asyncHandler(async (req, res) => {
    const settings = await getSystemSettings();
    const logoInfo = getCurrentLogoFileInfo();
    res.json({
        success: true,
        data: {
            app_title: settings.app_title || 'WA Automation',
            logo_url: logoInfo ? settings.logo_url : '',
            has_custom_logo: Boolean(logoInfo && settings.logo_url)
        }
    });
}));

router.post('/branding', handleLogoUpload, asyncHandler(async (req, res) => {
    const body = req.body || {};
    let currentSettings = await getSystemSettings();

    // 1. Update App Title if provided
    if (typeof body.app_title === 'string') {
        const cleanedTitle = body.app_title.trim();
        if (cleanedTitle.length === 0) {
            return res.status(400).json({ success: false, error: 'App title cannot be empty.' });
        }
        if (cleanedTitle.length > 100) {
            return res.status(400).json({ success: false, error: 'App title must be 100 characters or fewer.' });
        }
        await setSystemSetting('app_title', cleanedTitle);
        currentSettings.app_title = cleanedTitle;
    }

    // 2. Handle Logo Reset
    if (body.reset_logo === 'true' || body.reset_logo === true) {
        removeBrandingLogo();
        await setSystemSetting('logo_url', '');
        currentSettings.logo_url = '';
    }

    // 3. Handle New Logo Upload
    if (req.file && req.file.buffer) {
        const saved = await saveBrandingLogo(req.file.buffer);
        await setSystemSetting('logo_url', saved.url);
        currentSettings.logo_url = saved.url;
    }

    const logoInfo = getCurrentLogoFileInfo();
    res.json({
        success: true,
        data: {
            app_title: currentSettings.app_title,
            logo_url: logoInfo ? currentSettings.logo_url : '',
            has_custom_logo: Boolean(logoInfo && currentSettings.logo_url)
        }
    });
}));

module.exports = router;





