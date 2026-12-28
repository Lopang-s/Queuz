const { db, isUuid, cleanPhone, bizBySlug, bizById } = require('./_lib');
module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') {       // the page asks: which business is this QR code for?
      const b = await bizBySlug(req.query.b);
      if (!b) return res.status(404).json({ error: 'Unknown business. Please scan the QR code at the counter.' });
      const services = await db(`/services?business_id=eq.${b.id}&select=id,name&order=name`);
      return res.json({ business: b.name, manual: !b.auto_messages, sms: b.auto_messages && b.sms_mode !== 'none', services });
    }
    const { service_id, name, phone, channel } = req.body || {};
    const p = cleanPhone(phone);
    if (!isUuid(service_id) || !String(name || '').trim() || !p)
      return res.status(400).json({ error: 'Enter your name and a valid Botswana phone number.' });
    const [svc] = await db(`/services?id=eq.${service_id}`);
    const biz = svc && await bizById(svc.business_id);
    if (!biz) return res.status(400).json({ error: 'Please choose a service.' });
    const ch = !biz.auto_messages ? 'whatsapp' : ['whatsapp', 'sms'].includes(channel) ? channel : null;
    if (!ch) return res.status(400).json({ error: 'Choose how we should message you.' });
    if (ch === 'sms' && biz.sms_mode === 'none') return res.status(400).json({ error: 'This business sends WhatsApp messages only.' });
    const t = await db('/rpc/join_queue', 'POST', { p_service: service_id, p_name: String(name).trim().slice(0, 60), p_phone: p, p_channel: ch });
    const n = process.env.WHATSAPP_NUMBER;   // digits only, e.g. 26771234567
    const wa = n && biz.auto_messages && ch === 'whatsapp' ? `https://wa.me/${n}?text=${encodeURIComponent(process.env.WHATSAPP_JOIN_TEXT || 'JOIN')}` : null;
    res.json({ id: t.id, wa_link: wa });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong. Please try again.' }); }
};
