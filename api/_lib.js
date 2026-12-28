// Shared helpers: database, queue maths, and sending (WhatsApp + SMS) for many businesses.
const SB = process.env.SUPABASE_URL + '/rest/v1';
const KEY = process.env.SUPABASE_SERVICE_KEY;
const AHEAD = +(process.env.ALERT_AHEAD || 3);
const WAIT_MS = +(process.env.FALLBACK_MINUTES || 3) * 60000;

async function db(path, method = 'GET', body) {
  const r = await fetch(SB + path, {
    method,
    // New-style secret keys (sb_secret_...) go in apikey only; old JWT-style service_role keys also go in Authorization
    headers: { apikey: KEY, ...(String(KEY).startsWith('eyJ') ? { Authorization: 'Bearer ' + KEY } : {}), 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(t);
  return t ? JSON.parse(t) : null;
}
const isUuid = s => /^[0-9a-f-]{36}$/i.test(String(s || ''));
const isSlug = s => /^[a-z0-9-]{2,40}$/.test(String(s || ''));
const today = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10); // Botswana = UTC+2

function cleanPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 8) d = '267' + d;
  else if (d.length === 9 && d.startsWith('0')) d = '267' + d.slice(1);
  return d.length === 11 && d.startsWith('267') ? '+' + d : null;
}

async function bizBySlug(slug) { if (!isSlug(slug)) return null; return (await db(`/businesses?slug=eq.${slug}`))[0] || null; }
async function bizById(id) { return (await db(`/businesses?id=eq.${id}`))[0] || null; }
async function staffBiz(req) {   // staff log in with business code + PIN
  const b = await bizBySlug(req.headers['x-business']);
  return b && b.staff_pin === req.headers['x-staff-pin'] ? b : null;
}

async function snapshot(sid) {
  const q = `service_id=eq.${sid}&queue_date=eq.${today()}`;
  const [svc] = await db(`/services?id=eq.${sid}`);
  if (!svc) throw new Error('Unknown service');
  const waiting = await db(`/tickets?${q}&status=eq.waiting&order=number.asc`);
  const [serving] = await db(`/tickets?${q}&status=eq.called&order=number.desc&limit=1`);
  const done = await db(`/tickets?${q}&status=eq.done&order=done_at.desc&limit=10&select=called_at,done_at`);
  const secs = done.map(t => (new Date(t.done_at) - new Date(t.called_at)) / 1000).filter(s => s > 0);
  const avgSec = secs.length >= 3 ? secs.reduce((a, b) => a + b) / secs.length : svc.avg_service_sec;
  return { svc, waiting, serving: serving || null, avgSec };
}
const etaMin = (s, ahead) => Math.max(1, Math.round((ahead + (s.serving ? 1 : 0)) * s.avgSec / 60));

// ---- sending (only used by businesses in Automatic mode) ----
async function logMsg(biz, ticketId, channel, paidBy, ok) {
  try { await db('/messages', 'POST', { business_id: biz.id, ticket_id: ticketId, channel, paid_by: paidBy, ok }); } catch (e) { console.error(e); }
}
async function twilio(to, from, body, callback) {
  const sid = process.env.TWILIO_SID;
  const f = new URLSearchParams({ To: to, From: from, Body: body });
  if (callback) f.set('StatusCallback', callback);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + process.env.TWILIO_TOKEN).toString('base64') },
    body: f,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) console.error('Twilio send failed', j);
  return r.ok ? j.sid : null;
}
async function ownGateway(biz, to, text) {    // the business's own SMS provider (bank, network, etc.)
  try {
    const esc = v => JSON.stringify(String(v)).slice(1, -1);
    const tpl = biz.sms_gateway_body || '{"to":"{{to}}","message":"{{message}}"}';
    const body = tpl.split('{{to}}').join(esc(to)).split('{{message}}').join(esc(text));
    const r = await fetch(biz.sms_gateway_url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(biz.sms_gateway_headers || {}) }, body });
    if (!r.ok) console.error('Own gateway failed', r.status);
    return r.ok;
  } catch (e) { console.error(e); return false; }
}
async function send(biz, channel, phone, body, ticketId) {
  if (channel === 'whatsapp') {
    const sid = await twilio('whatsapp:' + phone, process.env.TWILIO_WHATSAPP_FROM, body, `${process.env.BASE_URL}/api/twilio-status?t=${ticketId}`);
    await logMsg(biz, ticketId, 'whatsapp', 'platform', !!sid); return sid;
  }
  if (biz.sms_mode === 'own') {
    const ok = await ownGateway(biz, phone, body);
    await logMsg(biz, ticketId, 'sms', 'business', ok); return ok ? 'own' : null;
  }
  if (biz.sms_mode === 'platform') {
    const sid = await twilio(phone, process.env.TWILIO_SMS_FROM, body);
    await logMsg(biz, ticketId, 'sms', 'platform', !!sid); return sid;
  }
  return null;   // WhatsApp-only business: no SMS
}
async function notify(biz, t, body) {
  if (t.channel === 'none' || !biz.auto_messages) return;
  const sid = await send(biz, t.channel, t.phone, body, t.id);
  await db(`/tickets?id=eq.${t.id}`, 'PATCH', {
    notify_sent_at: new Date().toISOString(), notify_sid: sid, notify_body: body,
    notify_read: false, notify_failed: !sid, sms_fallback_sent: false,
  });
}
async function runAlerts(sid, biz) {
  if (!biz.auto_messages) return;   // test-run mode: staff message people by hand
  const s = await snapshot(sid);
  for (const [i, t] of s.waiting.entries()) {
    if (i >= AHEAD || t.alerted) continue;
    const got = await db(`/tickets?id=eq.${t.id}&alerted=eq.false`, 'PATCH', { alerted: true });
    if (!got.length) continue;
    await notify(biz, t, `Hello ${t.name}, your queue number at ${biz.name} is ${t.number}. ${i} ahead of you (about ${etaMin(s, i)} min). Please head back now.`);
  }
  if (biz.sms_mode === 'none') return;   // no SMS backup for WhatsApp-only businesses
  const pend = await db(`/tickets?service_id=eq.${sid}&queue_date=eq.${today()}&channel=eq.whatsapp&status=in.(waiting,called)&notify_read=eq.false&sms_fallback_sent=eq.false&notify_sent_at=not.is.null`);
  for (const t of pend) {
    if (!t.notify_failed && Date.now() - new Date(t.notify_sent_at) < WAIT_MS) continue;
    const got = await db(`/tickets?id=eq.${t.id}&sms_fallback_sent=eq.false`, 'PATCH', { sms_fallback_sent: true });
    if (got.length) await send(biz, 'sms', t.phone, t.notify_body, t.id);
  }
}
module.exports = { AHEAD, db, isUuid, isSlug, today, cleanPhone, bizBySlug, bizById, staffBiz, snapshot, etaMin, notify, send, runAlerts };
