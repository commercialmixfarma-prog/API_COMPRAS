const { getPool, sql } = require('../config/sqlServer');
const logger = require('../config/logger');
// API de compras exporta getDatabases(); na API de vendas use:
//   const { databaseName, getDatabasesPorUf } = require('../config/settings');
const { databaseName, getDatabases: getDatabasesPorUf } = require('../config/settings');

/**
 * Rota /pedidos/cupons — alimenta SOMENTE a aba Pedidos de Eventos > Cupons.
 *
 * Fonte dos pedidos e dos valores: função painelvendas (mesma da /vendas),
 * para os números baterem com o painel. CabPedidos entra só como complemento
 * do cabeçalho (status, canal, televenda).
 *
 * O que é mais leve que a /vendas:
 *  - painelvendas executa UMA vez por UF e vai para #pv só com 19 colunas.
 *  - Sem ROW_NUMBER e sem JOIN em ItensPedido (só serviam para id_linha/desconto).
 *  - Sem Convenio, GrupoComercial, CabPromocao e frete.
 *  - Clientes, CabPedidos, Vendedores e EquipeVenda consultados 1 vez por PEDIDO,
 *    não 1 vez por item.
 *  - Cache em memória + single-flight: no máximo 1 execução por UF a cada TTL.
 *
 * Regra de valor do item: base + Imposto_iped + Outros_iped, onde a base é a
 * mesma da valorLinha da /vendas/resumo (devolução, operacao 8, usa TotalVenda;
 * venda usa preco_Iped × quantidade_Iped). O valor do pedido é a soma dos itens,
 * então valor, valor_fornecedor e itens_valor já incluem imposto e outros.
 * valor_produtos guarda o total SEM imposto/outros, para conferência.
 *
 * Limite conhecido: painelvendas não devolve pedidos R (rejeitado) e A
 * (abandonado). Eles simplesmente não aparecem na aba.
 */
function buildPedidosCuponsQuery(dbName, uf) {
  databaseName(dbName);
  if (!/^[A-Z]{2}$/.test(uf)) throw new Error('UF inválida.');
  const db = `[${dbName}].dbo`;
  return `
SET NOCOUNT ON;

SELECT
    pv.Empresa_Par, pv.Abrev_par, pv.id_cabped, pv.[data], pv.Hora, pv.cliente,
    pv.Operador, pv.Vendedor, pv.Equipe,
    pv.produto_iped, pv.Abrev_for, pv.Descricao_pro, pv.promocao_iped,
    pv.Operacao, pv.preco_Iped, pv.quantidade_Iped, pv.TotalVenda,
    pv.Imposto_iped, pv.Outros_iped
INTO #pv
FROM ${db}.painelvendas(@dataInicio, @dataFim) AS pv
OPTION (RECOMPILE);

-- Recordset 1: um registro por pedido
SELECT
    h.Empresa_Par                         AS empresa,
    h.Abrev_par                           AS empresa_nome,
    h.id_cabped                           AS id_pedido,
    RTRIM(cp.Status_CabPed)               AS status,
    CONVERT(varchar(10), h.data_ped, 23)  AS data_dia,
    CONVERT(varchar(8), h.hora_ped, 108)  AS hora,
    h.cliente                             AS id_cliente,
    c.Nome_cli                            AS razao_social,
    c.CNPJ_cli                            AS cnpj,
    cp.Canal                              AS canal,
    h.Operador                            AS realizado_por,
    v.nome_Vnd                            AS vendedor,
    vt.nome_Vnd                           AS televenda,
    ev.supervisor_eqp                     AS supervisao
FROM (
    SELECT Empresa_Par, id_cabped,
           MAX(Abrev_par) AS Abrev_par, MIN([data]) AS data_ped, MIN(Hora) AS hora_ped,
           MAX(cliente) AS cliente, MAX(Operador) AS Operador,
           MAX(Vendedor) AS Vendedor, MAX(Equipe) AS Equipe
    FROM #pv
    GROUP BY Empresa_Par, id_cabped
) h
OUTER APPLY (
    SELECT TOP 1
        Televenda_CabPed, Status_CabPed,
        CASE PedidoPor_CabPed
            WHEN 9 THEN
                CASE Operador_CabPed
                    WHEN 'SERVCON' THEN Operador_CabPed
                    WHEN 'NEXFAR' THEN Operador_CabPed
                    WHEN 'RESULT MOBILE' THEN Operador_CabPed
                    WHEN 'RESULT WEBVENDAS' THEN Operador_CabPed
                    WHEN 'E-commerce' THEN 'E-COMMERCE'
                    ELSE 'EDI-VAN'
                END
            WHEN 0 THEN 'POR VENDEDOR'
            WHEN 1 THEN CASE Operador_CabPed WHEN 'NEXFAR' THEN 'NEXFAR CALL CENTER' ELSE 'CALL CENTER' END
            WHEN 2 THEN 'POR CLIENTE'
            WHEN 3 THEN 'POR PROMOTOR'
            ELSE 'CALL-CENTER'
        END AS Canal
    FROM ${db}.CabPedidos WITH (NOLOCK)
    WHERE ID_CabPed = h.id_cabped AND Empresa_CabPed = h.Empresa_Par
) cp
OUTER APPLY (
    SELECT TOP 1 Nome_cli, CNPJ_cli FROM ${db}.Clientes WITH (NOLOCK)
    WHERE Id_Cli = h.cliente
) c
OUTER APPLY (
    SELECT TOP 1 nome_Vnd FROM ${db}.Vendedores WITH (NOLOCK)
    WHERE Id_Vnd = h.Vendedor AND Empresa_Vnd = h.Empresa_Par
) v
OUTER APPLY (
    SELECT TOP 1 nome_Vnd FROM ${db}.Vendedores WITH (NOLOCK)
    WHERE Id_Vnd = cp.Televenda_CabPed AND Empresa_Vnd = h.Empresa_Par
) vt
OUTER APPLY (
    SELECT TOP 1 supervisor_eqp FROM ${db}.EquipeVenda WITH (NOLOCK)
    WHERE Empresa_Eqp = h.Empresa_Par AND Id_Eqp = h.Equipe
) ev;

-- Recordset 2: itens, só o que a regra de cupom usa
SELECT
    pv.Empresa_Par     AS empresa,
    pv.id_cabped       AS id_pedido,
    pr.codBarra_pro    AS ean,
    pv.Abrev_for       AS fornecedor,
    pv.Descricao_pro   AS produto,
    pv.promocao_iped   AS promocao,
    pv.Operacao        AS operacao,
    pv.preco_Iped      AS preco,
    pv.quantidade_Iped AS quantidade,
    pv.TotalVenda      AS total_venda,
    pv.Imposto_iped    AS imposto_iped,
    pv.Outros_iped     AS outros_iped
FROM #pv pv
OUTER APPLY (
    SELECT TOP 1 codBarra_pro FROM ${db}.Produtos WITH (NOLOCK)
    WHERE Id_Pro = pv.produto_iped
) pr;

DROP TABLE #pv;
`;
}

const sqlCache = new Map();
function getSqlPorUf(uf, database) {
  const key = `${uf}:${database}`;
  if (!sqlCache.has(key)) sqlCache.set(key, buildPedidosCuponsQuery(database, uf));
  return sqlCache.get(key);
}

const txt = (v) => (v == null ? null : String(v).trim());
const num = (v) => (v == null || v === '' ? 0 : Number(v));

const cent = (v) => (Number.isFinite(v) ? Math.round(v * 100) : 0);

/**
 * Valores do item em centavos (inteiros, para não acumular erro de float).
 * base = regra da valorLinha (/vendas/resumo); total = base + imposto + outros.
 */
function centavosItem(i) {
  const base = cent(Number(i.operacao) === 8 ? num(i.total_venda) : num(i.preco) * num(i.quantidade));
  const imposto = cent(num(i.imposto_iped));
  const outros = cent(num(i.outros_iped));
  return { base, imposto, outros, total: base + imposto + outros };
}

/** Junta os 2 recordsets em 1 objeto por pedido, no formato que a aba consome. */
function montarPedidos(uf, cabecalhos, itens) {
  const mapa = new Map();
  for (const c of cabecalhos) {
    mapa.set(`${c.empresa}|${c.id_pedido}`, {
      id_pedido: c.id_pedido,
      empresa: c.empresa,
      empresa_nome: txt(c.empresa_nome),
      base: uf,
      status: txt(c.status),
      criado_em: `${c.data_dia}T${c.hora || '00:00:00'}`,
      id_cliente: c.id_cliente,
      razao_social: txt(c.razao_social),
      cnpj: txt(c.cnpj),
      canal: c.canal,
      realizado_por: txt(c.realizado_por),
      vendedor: txt(c.vendedor),
      televenda: txt(c.televenda),
      supervisao: txt(c.supervisao),
      valor: 0,          // produtos + imposto + outros
      valor_produtos: 0, // sem imposto/outros
      imposto: 0,
      outros: 0,
      fornecedores: [],
      produtos: [],
      valor_fornecedor: {},
      itens_valor: [], // [ean, fornecedor, valor, promocao, imposto_iped, outros_iped]
      _cent: 0, _base: 0, _imp: 0, _out: 0, _centForn: new Map(), _prod: new Set(),
    });
  }
  for (const i of itens) {
    const p = mapa.get(`${i.empresa}|${i.id_pedido}`);
    if (!p) continue;
    const forn = txt(i.fornecedor) || 'SEM FORNECEDOR';
    const c = centavosItem(i);
    p._cent += c.total; p._base += c.base; p._imp += c.imposto; p._out += c.outros;
    p._centForn.set(forn, (p._centForn.get(forn) || 0) + c.total);
    if (i.produto) p._prod.add(txt(i.produto));
    p.itens_valor.push([txt(i.ean), forn, c.total / 100, i.promocao ?? null, c.imposto / 100, c.outros / 100]);
  }
  const saida = [];
  for (const p of mapa.values()) {
    p.valor = p._cent / 100;
    p.valor_produtos = p._base / 100;
    p.imposto = p._imp / 100;
    p.outros = p._out / 100;
    for (const [forn, c] of p._centForn) p.valor_fornecedor[forn] = c / 100;
    p.fornecedores = [...p._centForn.keys()];
    p.produtos = [...p._prod];
    delete p._cent; delete p._base; delete p._imp; delete p._out; delete p._centForn; delete p._prod;
    saida.push(p);
  }
  return saida;
}

async function consultarUf(uf, dataInicio, dataFim) {
  const database = getDatabasesPorUf()[uf];
  if (!database) throw new Error(`UF "${uf}" não configurada.`);
  const pool = await getPool();
  const request = pool.request();
  request.input('dataInicio', sql.Date, dataInicio);
  request.input('dataFim', sql.Date, dataFim);
  const start = Date.now();
  const result = await request.query(getSqlPorUf(uf, database));
  const [cabecalhos = [], itens = []] = result.recordsets;
  logger.info(`Consulta pedidos/cupons ${uf} ${dataInicio} -> ${dataFim}`, {
    pedidos: cabecalhos.length, itens: itens.length, durationMs: Date.now() - start,
  });
  return montarPedidos(uf, cabecalhos, itens);
}

// ---------- Cache + single-flight ----------
const TTL_HOJE_MS = Number(process.env.PEDIDOS_CUPONS_TTL_MS || 180000);            // 3 min
const TTL_PASSADO_MS = Number(process.env.PEDIDOS_CUPONS_TTL_PASSADO_MS || 900000); // 15 min
const TZ = process.env.TZ_NEGOCIO || 'America/Maceio';
const cache = new Map();       // chave -> { em, dados }
const emAndamento = new Map(); // chave -> Promise

const hoje = () => new Date().toLocaleDateString('sv-SE', { timeZone: TZ }); // yyyy-mm-dd

async function buscarPedidosCuponsUf(uf, dataInicio, dataFim, { forcar = false } = {}) {
  const chave = `${uf}|${dataInicio}|${dataFim}`;
  const ttl = dataFim >= hoje() ? TTL_HOJE_MS : TTL_PASSADO_MS;
  const atual = cache.get(chave);
  if (!forcar && atual && Date.now() - atual.em < ttl) {
    return { pedidos: atual.dados, atualizado_em: atual.em, cache: true, desatualizado: false };
  }
  if (!emAndamento.has(chave)) {
    emAndamento.set(chave, consultarUf(uf, dataInicio, dataFim)
      .then((dados) => { cache.set(chave, { em: Date.now(), dados }); return dados; })
      .finally(() => emAndamento.delete(chave)));
  }
  try {
    const dados = await emAndamento.get(chave);
    return { pedidos: dados, atualizado_em: cache.get(chave).em, cache: false, desatualizado: false };
  } catch (err) {
    // Banco fora/lento: devolve o último resultado bom em vez de derrubar a conferência.
    if (atual) {
      logger.warn(`pedidos/cupons ${uf}: falha na consulta, servindo cache antigo.`, { erro: err.message });
      return { pedidos: atual.dados, atualizado_em: atual.em, cache: true, desatualizado: true };
    }
    throw err;
  }
}

async function buscarPedidosCupons(dataInicio, dataFim, opts) {
  const pedidos = [];
  let atualizadoEm = Date.now();
  let desatualizado = false;
  for (const uf of Object.keys(getDatabasesPorUf())) {
    const r = await buscarPedidosCuponsUf(uf, dataInicio, dataFim, opts);
    for (const p of r.pedidos) pedidos.push(p);
    atualizadoEm = Math.min(atualizadoEm, r.atualizado_em);
    desatualizado = desatualizado || r.desatualizado;
  }
  return { pedidos, atualizado_em: atualizadoEm, desatualizado };
}

// Limpeza simples para o Map não crescer indefinidamente.
setInterval(() => {
  const limite = Date.now() - 2 * TTL_PASSADO_MS;
  for (const [k, v] of cache) if (v.em < limite) cache.delete(k);
}, TTL_PASSADO_MS).unref();

module.exports = { buildPedidosCuponsQuery, montarPedidos, buscarPedidosCuponsUf, buscarPedidosCupons };