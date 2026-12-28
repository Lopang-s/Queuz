// Twilio calls this when a WhatsApp message is delivered / read / failed (Automatic mode only).
const { db, isUuid } = require('./_lib');
module.exports = async (req, res) => {
  try {
    const { t } = req.query, { MessageStatus: st, MessageSid: sid } = req.body || {};
    if (isUuid(t) && sid) {
      const where = `/tickets?id=eq.${t}&notify_sid=eq.${encodeURIComponent(sid)}`;
      if (st === 'read') await db(where, 'PATCH', { notify_read: true });
      if (st === 'failed' || st === 'undelivered') await db(where, 'PATCH', { notify_failed: true });
    }
  } catch (e) { console.error(e); }
  res.status(200).end();
};
