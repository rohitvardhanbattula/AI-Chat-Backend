'use strict';
/**
 * Admin access through BTP role collections (XSUAA), separate from the app's own login.
 *
 * The approuter route /admin-api/* uses authenticationType "xsuaa" and forwards the
 * user's token (destination property forwardAuthToken=true). This middleware validates
 * that token against this app's XSUAA binding and requires the scope $XSAPPNAME.Admin,
 * which a role collection grants (role template "Admin" of application ai-chatbackend).
 */
let service = null;
let initError = null;

function getService() {
    if (service || initError) return service;
    try {
        const xsenv = require('@sap/xsenv');
        const { XsuaaService } = require('@sap/xssec');
        const { xsuaa } = xsenv.getServices({ xsuaa: { tag: 'xsuaa' } });
        service = new XsuaaService(xsuaa);
    } catch (err) {
        initError = err;
        console.warn('[admin] XSUAA binding not available, admin dashboard disabled:', err?.message);
    }
    return service;
}

/** Express middleware: 401 without a valid token, 403 without the Admin scope. */
async function requireXsuaaAdmin(req, res, next) {
    const svc = getService();
    if (!svc) return res.status(503).json({ error: 'The admin dashboard is not configured on this system (no XSUAA binding).' });
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in through the admin page to continue.' });
    }
    try {
        const { createSecurityContext } = require('@sap/xssec');
        const ctx = await createSecurityContext(svc, { jwt: auth.slice(7) });
        if (!ctx.checkLocalScope('Admin')) {
            return res.status(403).json({ error: 'Your user does not have the AI Chat Admin role collection.' });
        }
        req.admin = { email: ctx.token?.email || ctx.getEmail?.() || null, user: ctx.getLogonName?.() || null };
        next();
    } catch (err) {
        console.warn('[admin] token rejected:', err?.message);
        res.status(401).json({ error: 'Your admin session is not valid. Reload the page to sign in again.' });
    }
}

module.exports = { requireXsuaaAdmin };
