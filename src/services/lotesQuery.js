const { getPool, sql } = require('../config/sqlServer');
const logger = require('../config/logger');
const { databaseName, getDatabases, UFS_ESTOQUE } = require('../config/settings');

// Coluna de código do produto na tabela Produtos (constante deste arquivo).
const COL_CODIGO_PRODUTO = 'ID_pro';

/**
 * Consulta de estoque por lote (View_EstoqueLote), em TRÊS etapas no mesmo lote SQL:
 *
 *   1) #lotes: a view é lida UMA única vez, só para a empresa da UF pedida.
 *      A view é lenta (cerca de 25 s para a AL), então nunca é consultada de novo.
 *   2) #base: #lotes + produtos da planilha sem lote (conferidos contra a #lotes).
 *   3) Cadastros (Produtos, Fornecedor, planilhas) ligados sobre a #base.
 *
 * Origem dos dados:
 *   - tem_lote = 1: lotes da View_EstoqueLote, que só entrega itens com saldo;
 *   - tem_lote = 0: produtos da planilha da UF sem nenhum lote na view. Saem com
 *     estoque = 0 e com lote, vencimento e data_entrada NULL (esperado).
 *
 * A view não tem UF. Ela é derivada do banco e do código da empresa:
 *   MIX-AL: 1 = AL, 4 = AL-FILIAL | MIX-SE: 1 = SE
 * O código 1 existe nos dois bancos: ao filtrar por empresa, informe também a uf.
 *
 * Produtos é ligado pelo CÓDIGO do produto, nunca pelo EAN. Vários lotes do
 * mesmo produto continuam saindo em linhas separadas.
 *
 * Sem o filtro uf, as três filiais são lidas na mesma requisição e o tempo soma.
 *
 * Filtros e paginação são sempre parâmetros SQL. Nomes de banco vêm de
 * configuração validada por allowlist; nenhum texto da requisição é interpolado.
 */
function buildBase(dbAl, dbSe) {
  databaseName(dbAl); databaseName(dbSe);
  const al = `[${dbAl}].dbo`, se = `[${dbSe}].dbo`;

  // Argumentos são constantes deste arquivo, nunca dados da requisição.
  // O NOT EXISTS consulta a cópia #lotes, nunca a view de novo.
  const produtosSemLote = (empresa, uf, schema, planilha) => `
    UNION ALL
    SELECT ${empresa}, '${uf}', p.[Código], p.EAN, NULL, NULL, NULL, 0, 0
    FROM (SELECT DISTINCT [Código], EAN FROM ${schema}.${planilha}) p
    WHERE (@uf IS NULL OR @uf = '${uf}')
      AND NOT EXISTS (
        SELECT 1 FROM #lotes l
        WHERE l.UF = '${uf}' AND l.Produto = p.[Código])`;

  return `
SET NOCOUNT ON;

-- Etapa 1: a view é lida UMA vez, só para a empresa da UF pedida
SELECT x.*
INTO #lotes
FROM (
    SELECT
        v.Empresa,
        CASE CAST(v.Empresa AS varchar(30))
            WHEN '1' THEN 'AL'
            WHEN '4' THEN 'AL-FILIAL'
        END AS UF,
        v.[Cod.Produto] AS Produto,
        v.EAN, v.Lote, v.Vencimento, v.[Data Entrada], v.Estoque,
        1 AS tem_lote
    FROM ${al}.View_EstoqueLote v
    WHERE CAST(v.Empresa AS varchar(30)) IN ('1', '4')
      AND (@uf IS NULL
           OR (@uf = 'AL' AND CAST(v.Empresa AS varchar(30)) = '1')
           OR (@uf = 'AL-FILIAL' AND CAST(v.Empresa AS varchar(30)) = '4'))

    UNION ALL
    SELECT v.Empresa, 'SE', v.[Cod.Produto],
           v.EAN, v.Lote, v.Vencimento, v.[Data Entrada], v.Estoque, 1
    FROM ${se}.View_EstoqueLote v
    WHERE CAST(v.Empresa AS varchar(30)) = '1'
      AND (@uf IS NULL OR @uf = 'SE')
) x
OPTION (RECOMPILE);

-- Etapa 2: lotes + produtos da planilha sem lote
SELECT b.*
INTO #base
FROM (
    SELECT Empresa, UF, Produto, EAN, Lote, Vencimento, [Data Entrada], Estoque, tem_lote
    FROM #lotes${produtosSemLote(1, 'AL', al, 'PlanilhaDadosPro01_MTZ_AL')}
${produtosSemLote(4, 'AL-FILIAL', al, 'PlanilhaDadosPro01_FIL_AL')}
${produtosSemLote(1, 'SE', se, 'PlanilhaDadosPro01_SE')}
) b
OPTION (RECOMPILE);
`;
}

// Etapa 3: cadastros ligados sobre a #base, mais os filtros restantes.
function buildCte(dbAl, dbSe) {
  const al = `[${dbAl}].dbo`, se = `[${dbSe}].dbo`;
  return `
WITH lotes AS (
    SELECT
        nl.Empresa                                       AS empresa,
        nl.UF                                            AS uf,
        nl.Produto                                       AS codigo,
        nl.EAN                                           AS ean,
        nl.Lote                                          AS lote,
        TRY_CONVERT(date, nl.Vencimento)                 AS vencimento_data,
        TRY_CONVERT(date, nl.[Data Entrada])             AS data_entrada_data,
        nl.Estoque                                       AS estoque,
        nl.tem_lote                                      AS tem_lote,
        COALESCE(p_al.descricao_pro, p_se.descricao_pro) AS nome_produto,
        COALESCE(f_al.ID_for, f_se.ID_for)               AS codigo_fornecedor,
        COALESCE(f_al.abrev_for, f_se.abrev_for)         AS fornecedor,
        COALESCE(pdpma.UFO, pdpfa.UFO, pdps.UFO)         AS ufo,
        COALESCE(pdpma.DDE, pdpfa.DDE, pdps.DDE)         AS dde,
        COALESCE(pdpma.[Tabela Imp], pdpfa.[Tabela Imp], pdps.[Tabela Imp])    AS tabela_imp,
        COALESCE(pdpma.Substancia, pdpfa.Substancia, pdps.Substancia)          AS substancia,
        COALESCE(pdpma.Media, pdpfa.Media, pdps.Media)   AS media,
        COALESCE(pdpma.PF, pdpfa.PF, pdps.PF)            AS pf,
        COALESCE(pdpma.[PC.Custo], pdpfa.[PC.Custo], pdps.[PC.Custo])          AS pc_custo,
        COALESCE(pdpma.[% Custo ICM], pdpfa.[% Custo ICM], pdps.[% Custo ICM]) AS pct_custo_icm,
        COALESCE(pdpma.Tipo, pdpfa.Tipo, pdps.Tipo)      AS tipo
    FROM #base nl

    -- Produtos (pelo CÓDIGO) e Fornecedor: MIX-AL para AL / AL-FILIAL, MIX-SE para SE
    LEFT JOIN ${al}.Produtos p_al
        ON p_al.[${COL_CODIGO_PRODUTO}] = nl.Produto AND nl.UF <> 'SE'
    LEFT JOIN ${se}.Produtos p_se
        ON p_se.[${COL_CODIGO_PRODUTO}] = nl.Produto AND nl.UF = 'SE'
    LEFT JOIN ${al}.Fornecedor f_al
        ON f_al.ID_for = p_al.fornec_pro AND nl.UF <> 'SE'
    LEFT JOIN ${se}.Fornecedor f_se
        ON f_se.ID_for = p_se.fornec_pro AND nl.UF = 'SE'

    -- Planilhas: uma por UF
    LEFT JOIN ${al}.PlanilhaDadosPro01_MTZ_AL pdpma
        ON pdpma.EAN = nl.EAN AND pdpma.[Código] = nl.Produto AND nl.UF = 'AL'
    LEFT JOIN ${al}.PlanilhaDadosPro01_FIL_AL pdpfa
        ON pdpfa.EAN = nl.EAN AND pdpfa.[Código] = nl.Produto AND nl.UF = 'AL-FILIAL'
    LEFT JOIN ${se}.PlanilhaDadosPro01_SE pdps
        ON pdps.EAN = nl.EAN AND pdps.[Código] = nl.Produto AND nl.UF = 'SE'
),
filtrado AS (
    SELECT l.*
    FROM lotes l
    WHERE (@empresa IS NULL OR CAST(l.empresa AS varchar(30)) = @empresa)
      AND (@produto IS NULL OR CAST(l.codigo AS varchar(30)) = @produto)
      AND (@ean IS NULL OR CAST(l.ean AS varchar(30)) = @ean)
      AND (@lote IS NULL OR l.lote = @lote)
      AND (@fornecedor IS NULL OR CAST(l.codigo_fornecedor AS varchar(30)) = @fornecedor)
      AND (@vencimentoDe IS NULL OR l.vencimento_data >= @vencimentoDe)
      AND (@vencimentoAte IS NULL OR l.vencimento_data <= @vencimentoAte)
      AND (@somenteComEstoque = 0 OR l.estoque > 0)
)`;
}

function buildLotesQuery(dbAl, dbSe) {
  return `${buildBase(dbAl, dbSe)}${buildCte(dbAl, dbSe)}
SELECT
    empresa, uf, codigo, ean, lote,
    CONVERT(varchar(10), vencimento_data, 23)               AS vencimento,
    CONVERT(varchar(10), data_entrada_data, 23)             AS data_entrada,
    DATEDIFF(day, CAST(GETDATE() AS date), vencimento_data) AS dias_para_vencer,
    estoque, tem_lote, nome_produto, codigo_fornecedor, fornecedor,
    ufo, dde, tabela_imp, substancia, media, pf, pc_custo, pct_custo_icm, tipo,
    COUNT(*) OVER()                                         AS total_registros
FROM filtrado
ORDER BY uf, empresa, codigo, ean, lote, vencimento_data, data_entrada_data, estoque
OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
OPTION (RECOMPILE);
`;
}

/**
 * Resumo agregado no próprio SQL Server (não carrega as linhas no Node).
 * Indicadores de lote contam só tem_lote = 1; produtos sem lote têm coluna própria.
 * Janelas de vencimento são cumulativas a partir de hoje: 30 ⊂ 60 ⊂ 90 dias.
 */
function buildResumoQuery(dbAl, dbSe) {
  return `${buildBase(dbAl, dbSe)}${buildCte(dbAl, dbSe)},
hoje AS (SELECT CAST(GETDATE() AS date) AS d)
SELECT
    f.uf, f.empresa,
    SUM(f.tem_lote)                                                      AS total_lotes,
    SUM(CAST(f.estoque AS decimal(18,3)))                                AS estoque_total,
    COUNT(DISTINCT f.codigo)                                             AS produtos_distintos,
    COUNT(DISTINCT CASE WHEN f.tem_lote = 1 THEN f.codigo END)           AS produtos_com_estoque,
    COUNT(DISTINCT CASE WHEN f.tem_lote = 0 THEN f.codigo END)           AS produtos_sem_estoque,
    COUNT(DISTINCT f.codigo_fornecedor)                                  AS fornecedores_distintos,
    SUM(CASE WHEN f.tem_lote = 1 AND f.vencimento_data IS NULL THEN 1 ELSE 0 END) AS lotes_sem_vencimento,
    SUM(CASE WHEN f.vencimento_data <  h.d THEN 1 ELSE 0 END)            AS lotes_vencidos,
    SUM(CASE WHEN f.vencimento_data <  h.d THEN CAST(f.estoque AS decimal(18,3)) ELSE 0 END) AS estoque_vencido,
    SUM(CASE WHEN f.vencimento_data >= h.d AND f.vencimento_data < DATEADD(day,30,h.d) THEN 1 ELSE 0 END) AS lotes_vencem_30d,
    SUM(CASE WHEN f.vencimento_data >= h.d AND f.vencimento_data < DATEADD(day,60,h.d) THEN 1 ELSE 0 END) AS lotes_vencem_60d,
    SUM(CASE WHEN f.vencimento_data >= h.d AND f.vencimento_data < DATEADD(day,90,h.d) THEN 1 ELSE 0 END) AS lotes_vencem_90d,
    SUM(CASE WHEN f.vencimento_data >= h.d AND f.vencimento_data < DATEADD(day,30,h.d) THEN CAST(f.estoque AS decimal(18,3)) ELSE 0 END) AS estoque_vence_30d,
    SUM(CASE WHEN f.vencimento_data >= h.d AND f.vencimento_data < DATEADD(day,60,h.d) THEN CAST(f.estoque AS decimal(18,3)) ELSE 0 END) AS estoque_vence_60d,
    SUM(CASE WHEN f.vencimento_data >= h.d AND f.vencimento_data < DATEADD(day,90,h.d) THEN CAST(f.estoque AS decimal(18,3)) ELSE 0 END) AS estoque_vence_90d,
    SUM(CASE WHEN f.tem_lote = 1 AND f.nome_produto IS NULL THEN 1 ELSE 0 END) AS lotes_sem_cadastro_produto,
    SUM(CASE WHEN f.tem_lote = 1 AND f.ufo IS NULL AND f.dde IS NULL AND f.pf IS NULL AND f.tipo IS NULL THEN 1 ELSE 0 END) AS lotes_sem_planilha
FROM filtrado f
CROSS JOIN hoje h
GROUP BY f.uf, f.empresa
ORDER BY f.uf, f.empresa
OPTION (RECOMPILE);
`;
}

const sqlCache = new Map();
function cached(kind, builder) {
  const { AL, SE } = getDatabases();
  const key = `${kind}:${AL}:${SE}`;
  if (!sqlCache.has(key)) sqlCache.set(key, builder(AL, SE));
  return sqlCache.get(key);
}

/**
 * filtros: objeto já validado por middleware (readLimits.validateFiltros).
 * Campos ausentes viram NULL no SQL (filtro desligado).
 */
function bindFiltros(request, filtros) {
  request.input('uf', sql.NVarChar(20), filtros.uf ?? null);
  request.input('empresa', sql.VarChar(30), filtros.empresa ?? null);
  request.input('produto', sql.VarChar(30), filtros.produto ?? null);
  request.input('ean', sql.VarChar(30), filtros.ean ?? null);
  request.input('lote', sql.NVarChar(60), filtros.lote ?? null);
  request.input('fornecedor', sql.VarChar(30), filtros.fornecedor ?? null);
  request.input('vencimentoDe', sql.Date, filtros.vencimentoDe ?? null);
  request.input('vencimentoAte', sql.Date, filtros.vencimentoAte ?? null);
  request.input('somenteComEstoque', sql.Bit, filtros.somenteComEstoque ? 1 : 0);
}

async function buscarLotes(filtros, paginacao) {
  const pool = await getPool();
  const request = pool.request();
  bindFiltros(request, filtros);
  request.input('offset', sql.Int, (paginacao.page - 1) * paginacao.pageSize);
  request.input('pageSize', sql.Int, paginacao.pageSize);
  const start = Date.now();
  const result = await request.query(cached('lotes', buildLotesQuery));
  const rows = result.recordset;
  const total = rows.length ? Number(rows[0].total_registros) : 0;
  for (const row of rows) delete row.total_registros;
  logger.debug('Consulta de lotes', { filtros, ...paginacao, linhas: rows.length, total, durationMs: Date.now() - start });
  return { rows, total };
}

async function resumirLotes(filtros) {
  const pool = await getPool();
  const request = pool.request();
  bindFiltros(request, filtros);
  const start = Date.now();
  const result = await request.query(cached('resumo', buildResumoQuery));
  logger.debug('Resumo de lotes', { filtros, grupos: result.recordset.length, durationMs: Date.now() - start });
  return result.recordset;
}

module.exports = { buildLotesQuery, buildResumoQuery, buscarLotes, resumirLotes, UFS_ESTOQUE };