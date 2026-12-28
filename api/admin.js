// Your own control panel: add businesses, add services, see usage for billing.
const { db, isUuid } = require('./_lib');
module.exports = async (req, res) => {
  try {
    if (req.headers['x-admin-pin'] !== process.env.ADMIN_PIN) return res.status(401).json({ error: 'Wrong admin PIN' });
    const b = req.body || {}, bad = m => res.status(400).json({ error: m });
    if (b.action === 'create_business') {
      const slug = String(b.slug || b.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
      if (!String(b.name || '').trim() || slug.length < 2 || !String(b.staff_pin || '').trim()) return bad('Enter a name and a staff PIN.');
      if (!['platform', 'own', 'none'].includes(b.sms_mode)) return bad('Choose an SMS option.');
      if (b.sms_mode === 'own' && !/^https:\/\//.test(b.sms_gateway_url || '')) return bad('Their own SMS needs an https gateway URL.');
      let headers = null;
      if (String(b.sms_gateway_headers || '').trim()) { try { headers = JSON.parse(b.sms_gateway_headers); } catch (e) { return bad('Gateway headers must be valid JSON.'); } }
      await db('/businesses', 'POST', { name: b.name.trim(), slug, auto_messages: b.auto_messages !== 'manual', staff_pin: String(b.staff_pin).trim(), sms_mode: b.sms_mode,
        sms_gateway_url: b.sms_mode === 'own' ? b.sms_gateway_url : null, sms_gateway_headers: headers, sms_gateway_body: b.sms_gateway_body || null });
    }
    if (b.action === 'add_service') {
      if (!isUuid(b.business_id) || !String(b.name || '').trim()) return bad('Choose a business and enter a service name.');
      await db('/services', 'POST', { business_id: b.business_id, name: b.name.trim().slice(0, 60) });
    }
    if (b.action === 'cleanup') await db('/rpc/cleanup_old', 'POST', {});
    const [bs, sv, us] = await Promise.all([
      db('/businesses?select=id,name,slug,sms_mode,auto_messages&order=name'), db('/services?select=business_id,name&order=name'),
      db('/rpc/admin_usage', 'POST', {})]);
    const u = Object.fromEntries(us.map(x => [x.business_id, x]));
    res.json(bs.map(x => { const k = u[x.id] || {}; return { ...x,
      services: sv.filter(s => s.business_id === x.id).map(s => s.name),
      served: k.served || 0, whatsapp: k.whatsapp || 0, sms_we_pay: k.sms_we_pay || 0, sms_they_pay: k.sms_they_pay || 0,
      served14: k.served14 || 0, skipped14: k.skipped14 || 0, avg_wait: k.avg_wait == null ? null : k.avg_wait }; }));
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message).slice(0, 200) }); }
};
