'use strict';
const { verifyAccessToken, ConfigError } = require('./jwt');

async function requireAuth(req, res, next) {
    const token = req.headers['x-custom-auth'] || 
                  (req.headers['authorization'] || '').replace('Bearer ', '') || 
                  null;
    if (!token) {
        return res.status(401).json({ error: 'Missing Authorization header.' });
    }

    try {
        const payload = await verifyAccessToken(token);
        if (require('../admin/config').isBlocked(payload?.userId)) {
            return res.status(403).json({ error: require('../admin/messages').BLOCKED_MESSAGE, code: 'blocked' });
        }
        req.user = payload; // { userId, username }
        next();
    } catch (err) {
        if (err instanceof ConfigError) {
            console.error('[Auth] Server misconfiguration:', err.message);
            return res.status(500).json({ error: 'Server authentication is misconfigured. Contact an administrator.' });
        }
        return res.status(401).json({ error: err.message || 'Unauthorized.' });
    }
}

module.exports = { requireAuth };
