'use strict';
/** Messages users see when the admin portal's rules stop a request. */
const BLOCKED_MESSAGE = 'Your account has been blocked by an administrator. Contact your admin if you think this is a mistake.';

function limitReachedMessage(kind, max) {
    return kind === 'chats'
        ? `You've reached your limit of ${max} chats. Delete an older chat to start a new one, or ask your admin for more.`
        : `This chat has reached its limit of ${max} messages. Start a new chat to continue, or ask your admin for more.`;
}

module.exports = { BLOCKED_MESSAGE, limitReachedMessage };
