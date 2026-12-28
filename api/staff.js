const L = require('./_lib');
module.exports = async (req, res) => {
  try {
    const biz = await L.staffBiz(req);
    if (!biz) return res.status(401).json({ error: 'Wrong business code or PIN' });
    const { action, service_id, name } = req.body || {};
    if (action === 'services') return res.json({ business: biz.name, services: await L.db(`/services?business_id=eq.${biz.id}&select=id,name&order=name`) });
    if (!L.isUuid(service_id)) return res.status(400).json({ error: 'Choose a service.' });
    const [own] = await L.db(`/services?id=eq.${service_id}&business_id=eq.${biz.id}&select=id`);
    if (!own) return res.status(403).json({ error: 'That service belongs to another business.' });
    const now = new Date().toISOString();

    if (action === 'add') {          // walk-in with no phone: gets a number, no messages
      if (!String(name || '').trim()) return res.status(400).json({ error: 'Enter a name.' });
      await L.db('/rpc/join_queue', 'POST', { p_service: service_id, p_name: String(name).trim().slice(0, 60), p_phone: null, p_channel: 'none' });
    }
    if (action === 'next' || action === 'skip') {
      const s = await L.snapshot(service_id);
      if (s.serving) await L.db(`/tickets?id=eq.${s.serving.id}`, 'PATCH', { status: action === 'skip' ? 'skipped' : 'done', done_at: now });
      if (action === 'next' && s.waiting[0]) {
        const n = s.waiting[0];
        await L.db(`/tickets?id=eq.${n.id}`, 'PATCH', { status: 'called', called_at: now });
        await L.notify(biz, n, `Hello ${n.name}, it is your turn at ${biz.name}! Queue number ${n.number}. Please go to the counter now.`);
      }
    }
    await L.runAlerts(service_id, biz);   // alerts and SMS backups (Automatic mode only)
    const s = await L.snapshot(service_id);
    // Manual mode: tap-to-message links the staff open on their own phone
    const lk = (t, text) => !biz.auto_messages && t.phone ? { wa: `https://wa.me/${t.phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`, tel: 'tel:' + t.phone } : {};
    res.json({
      serving: s.serving && { number: s.serving.number, name: s.serving.name, ...lk(s.serving, `Hello ${s.serving.name}, it is your turn at ${biz.name}! Queue number ${s.serving.number}. Please go to the counter now.`) },
      waiting: s.waiting.map((w, i) => ({ number: w.number, name: w.name, channel: w.channel,
        ...(i < L.AHEAD ? lk(w, `Hello ${w.name}, your queue number at ${biz.name} is ${w.number}. ${i} ahead of you. Please head back now.`) : {}) })),
      avg_min: Math.round(s.avgSec / 6) / 10,
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
};
