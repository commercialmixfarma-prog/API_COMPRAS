const { getPool, sql } = require('../config/sqlServer');
const logger = require('../config/logger');
const { databaseName, getDatabases } = require('../config/settings');

/**
 * Saldo consolidado da conta do fornecedor.
 * Fonte: [Cust_Saldo Consolidado da Conta do Fornecedor], existente apenas em MIX-AL.
 * Filtros e paginação sempre como parâmetros SQL; nada da requisição é interpolado.
 */
const TABELA = '[Cust_Saldo Consolidado da Conta do Fornecedor]';

// Ordenação estável para a paginação. Troque pelas colunas-chave reais
// (ex.: 'Fornecedor'). Constante do código, nunca da requisição.
const ORDER_BY = '(SELECT NULL)';

// `dbAl` vem de configuração validada, nunca da requisição.
function buildSaldoFornecedorQuery(dbAl) {
  databaseName(dbAl);
  return `
SELECT
    s.*,
    COUNT(*) OVER() AS total_registros
FROM [${dbAl}].dbo.${TABELA} s
ORDER BY ${ORDER_BY}
OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
OPTION (RECOMPILE);
`;
}

let sqlCache = null;
function cachedQuery() {
  const { AL } = getDatabases();
  if (!sqlCache || sqlCache.key !== AL) sqlCache = { key: AL, sql: buildSaldoFornecedorQuery(AL) };
  return sqlCache.sql;
}

async function buscarSaldoFornecedor(filtros, paginacao) {
  const pool = await getPool();
  const request = pool.request();
  request.input('offset', sql.Int, (paginacao.page - 1) * paginacao.pageSize);
  request.input('pageSize', sql.Int, paginacao.pageSize);
  const start = Date.now();
  const result = await request.query(cachedQuery());
  const rows = result.recordset;
  const total = rows.length ? Number(rows[0].total_registros) : 0;
  for (const row of rows) delete row.total_registros;
  logger.debug('Consulta saldo fornecedor', { filtros, ...paginacao, linhas: rows.length, total, durationMs: Date.now() - start });
  return { rows, total };
}

module.exports = { buildSaldoFornecedorQuery, buscarSaldoFornecedor };