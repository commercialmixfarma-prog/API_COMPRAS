const express = require('express');
const { validationResult, matchedData } = require('express-validator');
const { buscarSaldoFornecedor } = require('../services/saldoFornecedorQuery');
const { requireAuth } = require('../middleware/auth');
const { validatePaginacao, limitReads } = require('../middleware/readLimits');
const router = express.Router();
router.use(requireAuth);

// Por enquanto sem filtros além da paginação.
// TODO: adicionar filtros (ex.: fornecedor) quando as colunas forem definidas.
const validateSaldoFornecedor = [
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ erro: 'Dados inválidos.', detalhes: errors.array().map(e => ({ campo: e.path, mensagem: e.msg })) });
    }
    req.filtrosSaldoFornecedor = matchedData(req, { locations: ['query'] });
    next();
  },
];

/**
 * GET /saldofornecedor
 * Saldo consolidado da conta do fornecedor (somente MIX-AL).
 * Paginação: page, pageSize (mesmas regras de /estoque/lotes).
 */
router.get('/', validateSaldoFornecedor, validatePaginacao, limitReads, async (req, res, next) => {
  try {
    const { rows, total } = await buscarSaldoFornecedor(req.filtrosSaldoFornecedor, req.paginacao);
    const { page, pageSize } = req.paginacao;
    res.json({ success: true, total, page, pageSize, totalPaginas: Math.max(1, Math.ceil(total / pageSize)), filtros: req.filtrosSaldoFornecedor, data: rows });
  } catch (err) { next(err); } finally { req.releaseReadSlot(); }
});

module.exports = router;