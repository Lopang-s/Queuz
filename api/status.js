const { db, isUuid } = require('./_lib');
module.exports = async (req, res) => {
  try {
    if (!isUuid(req.query.id)) return res.status(404).json({ error: 'Ticket not found.' });
    const r = await db('/rpc/ticket_status', 'POST', { p_ticket: req.query.id });
    if (!r) return res.status(404).json({ error: 'Ticket not found.' });
    res.setHeader('Cache-Control', 's-maxage=15, stale-while-revalidate=30');
    res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
};
