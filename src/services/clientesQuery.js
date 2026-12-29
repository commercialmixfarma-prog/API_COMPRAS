const { getPool, sql } = require('../config/sqlServer');
const logger = require('../config/logger');
const { databaseName, getDatabases } = require('../config/settings');

/**
 * Clientes com convênio, grupo comercial e posição de crédito (MIX-AL + MIX-SE).
 *
 * A view de crédito tem nome diferente em cada banco. Os nomes são constantes do
 * código; os bancos vêm de configuração validada. Nada da requisição é interpolado.
 * Os filtros ficam dentro de cada bloco do UNION ALL para que a comparação de
 * texto use a collation do próprio banco.
 */
const VIEW_CREDITO = Object.freeze({
  AL: '[cust_LIMITE E SALDO DO CLIENTE]',
  SE: '[cust_LIMITE SALDO CLIENTE]',
});
const UFS_CLIENTES = Object.freeze(Object.keys(VIEW_CREDITO));

function buildBloco(uf, dbName) {
  databaseName(dbName);
  const db = `[${dbName}].dbo`;
  return `
    SELECT
        '${uf}'                   AS uf,
        c.Empresa_Cli             AS empresa,
        c.id_cli                  AS cod_cliente,
        c.Nome_cli                AS razao_social,
        c.CNPJ_cli                AS cnpj,
        c.Bairro_cli              AS bairro,
        c.Cidade_cli              AS cidade,
        c.Convenio_cli            AS cod_convenio,
        v.Nome_Conv               AS convenio,
        g.Id_GrupCom              AS cod_grupo,
        g.Nome_GrupCom            AS grupo_comercial,
        cr.[Limite de Crédito]    AS limite_credito,
        cr.Saldo                  AS saldo,
        cr.[Total em aberto]      AS total_em_aberto,
        cr.[Total Vencido]        AS total_vencido,
        cr.[Limite do Grupo]      AS limite_grupo
    FROM ${db}.Clientes c
    LEFT JOIN ${db}.Convenio v
        ON v.Empresa_Conv = c.Empresa_Cli
       AND v.Id_Conv      = c.Convenio_cli
    LEFT JOIN ${db}.GrupoComercial g
        ON g.Empresa_grupcom = c.Empresa_Cli
       AND g.Id_GrupCom      = c.Grupo_Cli
    LEFT JOIN ${db}.${VIEW_CREDITO[uf]} cr
        ON cr.[Código] = c.id_cli
    WHERE (@uf IS NULL OR @uf = '${uf}')
      AND (@empresa IS NULL OR CAST(c.Empresa_Cli AS varchar(30)) = @empresa)
      AND (@cliente IS NULL OR CAST(c.id_cli AS varchar(30)) = @cliente)
      AND (@convenio IS NULL OR CAST(c.Convenio_cli AS varchar(30)) = @convenio)
      AND (@grupo IS NULL OR CAST(c.Grupo_Cli AS varchar(30)) = @grupo)
      AND (@cnpj IS NULL OR
           REPLACE(REPLACE(REPLACE(REPLACE(c.CNPJ_cli, '.', ''), '/', ''), '-', ''), ' ', '') = @cnpj)`;
}

function buildClientesQuery(databases) {
  return `
WITH clientes AS (${UFS_CLIENTES.map(uf => buildBloco(uf, databases[uf])).join('\n\n    UNION ALL\n')}
)
SELECT
    uf, empresa, cod_cliente, razao_social, cnpj, bairro, cidade,
    cod_convenio, convenio, cod_grupo, grupo_comercial,
    limite_credito, saldo, total_em_aberto, total_vencido, limite_grupo,
    COUNT(*) OVER() AS total_registros
FROM clientes
ORDER BY uf, empresa, cod_cliente
OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
OPTION (RECOMPILE);
`;
}

const sqlCache = new Map();
function cachedQuery() {
  const databases = getDatabases();
  const key = UFS_CLIENTES.map(uf => databases[uf]).join(':');
  if (!sqlCache.has(key)) sqlCache.set(key, buildClientesQuery(databases));
  return sqlCache.get(key);
}

/** filtros: objeto já validado na rota. Campo ausente vira NULL (filtro desligado). */
async function buscarClientes(filtros, paginacao) {
  const pool = await getPool();
  const request = pool.request();
  request.input('uf', sql.VarChar(2), filtros.uf ?? null);
  for (const nome of ['empresa', 'cliente', 'cnpj', 'convenio', 'grupo']) {
    request.input(nome, sql.VarChar(30), filtros[nome] ?? null);
  }
  request.input('offset', sql.Int, (paginacao.page - 1) * paginacao.pageSize);
  request.input('pageSize', sql.Int, paginacao.pageSize);

  const start = Date.now();
  const result = await request.query(cachedQuery());
  const rows = result.recordset;
  const total = rows.length ? Number(rows[0].total_registros) : 0;
  for (const row of rows) delete row.total_registros;
  // Não registrar os filtros: podem conter CNPJ/CPF.
  logger.debug('Consulta de clientes', { ...paginacao, linhas: rows.length, total, durationMs: Date.now() - start });
  return { rows, total };
}

module.exports = { buildClientesQuery, buscarClientes, UFS_CLIENTES };
