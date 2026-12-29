const express = require('express');
const { buscarClientes, UFS_CLIENTES } = require('../services/clientesQuery');
const { requireAuth } = require('../middleware/auth');
const { validatePaginacao, limitReads } = require('../middleware/readLimits');
const router = express.Router();
router.use(requireAuth);

const ID_RE = /^[A-Za-z0-9._-]{1,30}$/;
// CPF (11) ou CNPJ (14, inclusive alfanumérico), já sem pontuação.
const DOCUMENTO_RE = /^(\d{11}|[A-Z0-9]{12}\d{2})$/;

function validateClientes(req, res, next) {
  const erros = [], filtros = {};
  const origem = { ...req.query };
  if (req.params.uf) origem.uf = req.params.uf;

  for (const nome of ['uf', 'empresa', 'cliente', 'cnpj', 'convenio', 'grupo']) {
    const bruto = origem[nome];
    if (bruto === undefined || bruto === '') continue;
    let valor = typeof bruto === 'string' ? bruto.trim() : '';
    if (nome === 'uf') {
      valor = valor.toUpperCase();
      if (!UFS_CLIENTES.includes(valor)) { erros.push(`uf deve ser um de: ${UFS_CLIENTES.join(', ')}.`); continue; }
    } else if (nome === 'cnpj') {
      valor = valor.replace(/[.\/\s-]/g, '').toUpperCase();
      if (!DOCUMENTO_RE.test(valor)) { erros.push('cnpj deve ser um CNPJ ou CPF completo, com ou sem pontuação.'); continue; }
    } else if (!ID_RE.test(valor)) {
      erros.push(`${nome} inválido (até 30 caracteres alfanuméricos).`); continue;
    }
    filtros[nome] = valor;
  }
  if (erros.length) return res.status(400).json({ success: false, error: erros.join(' ') });
  req.filtrosClientes = filtros;
  next();
}

async function listar(req, res, next) {
  try {
    const { rows, total } = await buscarClientes(req.filtrosClientes, req.paginacao);
    const { page, pageSize } = req.paginacao;
    res.json({ success: true, total, page, pageSize, totalPaginas: Math.max(1, Math.ceil(total / pageSize)), filtros: req.filtrosClientes, data: rows });
  } catch (err) { next(err); } finally { req.releaseReadSlot(); }
}

/**
 * GET /clientes            (AL + SE)
 * GET /clientes/por-uf/:uf (somente a UF informada)
 * Filtros opcionais: uf, empresa, cliente, cnpj, convenio, grupo.
 * Paginação: page, pageSize (mesmas regras de /estoque/lotes).
 */
router.get('/', validateClientes, validatePaginacao, limitReads, listar);
router.get('/por-uf/:uf', validateClientes, validatePaginacao, limitReads, listar);

module.exports = router;
