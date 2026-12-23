// Montado sem prefixo no app.js: app.use(require('./routes/pedidosCupons'));
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { buscarPedidosCupons, buscarPedidosCuponsUf } = require('../services/pedidosCuponsQuery');

const router = express.Router();

// Com caminho, para não exigir token em rotas inexistentes (que devem dar 404).
router.use('/pedidos/cupons', requireAuth);

const DATA = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DIAS = 3; // evento: a aba consulta dia a dia; trava períodos longos

function periodo(req, res) {
  const { dataInicio, dataFim = dataInicio } = req.query;
  if (!DATA.test(dataInicio || '') || !DATA.test(dataFim) || dataFim < dataInicio) {
    res.status(400).json({ erro: 'Informe dataInicio e dataFim (YYYY-MM-DD).' });
    return null;
  }
  if ((new Date(dataFim) - new Date(dataInicio)) / 86400000 >= MAX_DIAS) {
    res.status(400).json({ erro: `Período máximo de ${MAX_DIAS} dias.` });
    return null;
  }
  return { dataInicio, dataFim, forcar: req.query.forcar === 'true' };
}

function responder(res, r, p) {
  res.set('Cache-Control', 'private, max-age=60');
  res.json({
    success: true,
    periodo: { dataInicio: p.dataInicio, dataFim: p.dataFim },
    atualizado_em: new Date(r.atualizado_em).toISOString(),
    desatualizado: r.desatualizado,
    total: r.pedidos.length,
    data: r.pedidos,
  });
}

router.get('/pedidos/cupons', async (req, res, next) => {
  const p = periodo(req, res);
  if (!p) return;
  try {
    responder(res, await buscarPedidosCupons(p.dataInicio, p.dataFim, { forcar: p.forcar }), p);
  } catch (e) { next(e); }
});

router.get('/pedidos/cupons/por-uf/:uf', async (req, res, next) => {
  const p = periodo(req, res);
  if (!p) return;
  try {
    const uf = String(req.params.uf).toUpperCase();
    responder(res, await buscarPedidosCuponsUf(uf, p.dataInicio, p.dataFim, { forcar: p.forcar }), p);
  } catch (e) { next(e); }
});

module.exports = router;
