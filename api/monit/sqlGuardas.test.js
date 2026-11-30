// node --test api/monit/sqlGuardas.test.js — guardas no TEXTO do SQL do MONIT-SPPL (sem banco). Protegem regras corrigidas em 30/11/2026 contra regressão.
// O resultado de verdade dos passos em SQL só se confere com banco: ver a conferência por tabela temporária descrita no LEIA-ME do MONIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SQL_CLASSIFICAR, SQL_SEM_RASTREIO } from './sqlClassificacao.js';
import { readFileSync } from 'node:fs';

const norm = (s) => s.replace(/\s+/g, ' ');

test('sem rastreio: upsell/downsell atrelado ao pedido principal NÃO entra como "não encontrado" (mesma regra do card do Rastreio)', () => {
  assert.match(norm(SQL_SEM_RASTREIO), /NOT \(p\.status_interno = 'nao_encontrado' AND p\.rastreio_principal_id IS NOT NULL\)/);
});

test('sem rastreio: terceiro fallback de e-mail e nome (outro pedido com o mesmo order_number, desde 2026-09-01)', () => {
  const s = norm(SQL_SEM_RASTREIO);
  assert.match(s, /om AS MATERIALIZED/);
  assert.match(s, /p2\.order_number IN \(SELECT order_number FROM b0/);
  assert.match(s, /coalesce\(b0\.email0, o\.email\) AS email/);
});

test('e-mail e nome do cliente: a fulfillment (rastreio_cliente_fulfillment) é a ÚLTIMA fonte, na classificação e no sem rastreio', () => {
  for (const sql of [SQL_CLASSIFICAR, SQL_SEM_RASTREIO]) {
    const s = norm(sql);
    assert.match(s, /LEFT JOIN rastreio_cliente_fulfillment cf ON cf\.transacao_id = p\.transacao_id/);
    assert.match(s, /c1\.email, ve\.email, nullif\(cf\.email, ''\)\) AS email0/);   // fulfillment (cf) por ÚLTIMO
    assert.match(s, /c1\.nome, ve\.nome, nullif\(cf\.nome, ''\)\) AS nome0/);
  }
});

test('e-mail e nome: a VENDA do pedido (origem, evento pelo número WP-, reenvio -RS) vem antes da fulfillment, nas duas consultas', () => {
  for (const sql of [SQL_CLASSIFICAR, SQL_SEM_RASTREIO]) {
    const s = norm(sql);
    assert.match(s, /FROM rastreio_fullstack_origem og JOIN disparos_pos_venda d ON d\.transacao_id = og\.pedido_ref/);
    assert.match(s, /FROM eventos_plataforma e WHERE e\.id_rastreio = p\.order_number/);
    assert.match(s, /p\.order_number LIKE '%-RS' AND d\.transacao_id = left\(p\.order_number, -3\)/);
    assert.match(s, /coalesce\(nullif\(dv\.email, ''\), c1\.email, ve\.email, nullif\(cf\.email, ''\)\) AS email0/);
  }
});

test('classificação: qtd_rastreios lê também os retratos de rastreio_eventos', () => {
  assert.match(norm(SQL_CLASSIFICAR), /FROM rastreio_eventos ev/);
});

test('limiares do PDF seguem no SQL: 2 dias úteis, 5 dias parado, 1 dia de movimento tardio', () => {
  const s = norm(SQL_CLASSIFICAR);
  assert.match(s, /sppl_somar_dias_uteis\(coalesce\(k\.etiqueta_em, k\.shipped_at, k\.data_pedido\), 2\) <= now\(\)/);
  assert.match(s, /interval '5 days'/);
  assert.match(s, /interval '1 day'/);
});

test('KPI de não encontrados dos quadros usa a mesma regra dos atrelados', () => {
  const q = readFileSync(new URL('./quadros.js', import.meta.url), 'utf8');
  assert.match(q.replace(/\s+/g, ' '), /q\.status_interno = 'nao_encontrado' AND q\.rastreio_principal_id IS NULL/);
});

test('busca: "fora da lista" respeita desde e reembolso', () => {
  const q = readFileSync(new URL('./quadros.js', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.match(q, /m\.data_pedido < \$2::timestamptz/);
  assert.match(q, /\$3 = 'sem' AND m\.reemb/);
});

test('prazos: o join de upsell/downsell é LATERAL com LIMIT 1 (uma linha por pedido)', () => {
  const p = readFileSync(new URL('./prazos.js', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.match(p, /LEFT JOIN LATERAL \(SELECT c2\.plataforma FROM compras_upsell_downsell c2 .*LIMIT 1\) cu ON true/);
});
