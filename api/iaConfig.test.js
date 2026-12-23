import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ??= 'postgres://teste:teste@127.0.0.1:1/teste';   // db.js exige; nenhum teste abre conexão (o banco é falso)
const { validarConfig, montarPrompt, aproxTokens, previa, salvarRascunho, publicar, restaurar, testar, ESQUEMA_RESPOSTA } = await import('./iaConfig.js');
const { configIA, limparCacheIA } = await import('./iaConfigLeitura.js');

const etapa = (o = {}) => ({ titulo: 'Regra A', descricao: '', texto: 'Texto A', com_cabecalho: true, ativa: true, ...o });
const cfgOk = (o = {}) => ({ modelo: 'claude-haiku-4-5', max_tokens: 900, temperatura: null, ativo: false, extras: {}, etapas: [etapa()], ...o });

test('montarPrompt: cabeçalho só nas etapas que o usam, só as ligadas, em ordem', () => {
  const p = montarPrompt([etapa({ titulo: 'Intro', com_cabecalho: false, texto: '  Você é a IA.\n\n' }), etapa({ titulo: 'B', texto: 'bbb' }), etapa({ titulo: 'Fora', ativa: false, texto: 'xxx' })]);
  assert.equal(p, `Você é a IA.\n\n${'='.repeat(50)}\nB\n${'='.repeat(50)}\nbbb`);
  assert.ok(!p.includes('xxx'));
});
test('aproxTokens: ordem de grandeza', () => { assert.equal(aproxTokens('a'.repeat(360)), 100); assert.equal(aproxTokens(''), 0); });

test('validarConfig: aceita o que é válido e normaliza', () => {
  const { valor } = validarConfig(cfgOk({ temperatura: '0.30', extras: { lote: '40', desconhecido: 9 }, etapas: [etapa({ titulo: '  Regra  ' })] }));
  assert.equal(valor.temperatura, 0.3); assert.deepEqual(valor.extras, { lote: 40 }); assert.equal(valor.etapas[0].titulo, 'Regra'); assert.equal(valor.ativo, false);
});
test('validarConfig: junta TODOS os erros numa mensagem', () => {
  assert.throws(() => validarConfig({ modelo: 'x', max_tokens: 10, temperatura: 2, etapas: [] }), (e) => e.statusCode === 400 && /Modelo inválido/.test(e.detalhe) && /tokens/.test(e.detalhe) && /temperatura/.test(e.detalhe) && /pelo menos uma etapa/.test(e.detalhe));
});
test('validarConfig: precisa de uma etapa ligada com texto', () => {
  assert.throws(() => validarConfig(cfgOk({ etapas: [etapa({ ativa: false })] })), /ao menos uma etapa ligada/);
  assert.throws(() => validarConfig(cfgOk({ etapas: [etapa({ texto: '   ' })] })), /ao menos uma etapa ligada/);
});
test('validarConfig: extras fora da faixa e título vazio', () => {
  assert.throws(() => validarConfig(cfgOk({ extras: { lote: 0 } })), /E-mails por rodada/);
  assert.throws(() => validarConfig(cfgOk({ etapas: [etapa({ titulo: ' ' })] })), /título obrigatório/);
});
test('previa devolve texto, caracteres e etapas ligadas', () => {
  const r = previa({ etapas: [etapa({ texto: 'abc' }), etapa({ titulo: 'Off', ativa: false })] });
  assert.equal(r.etapas_ativas, 1); assert.equal(r.caracteres, r.prompt.length); assert.ok(r.prompt.includes('abc'));
});

/* banco falso: guarda o que foi pedido e devolve respostas programadas */
function bancoFalso(respostas = []) {
  const chamadas = [];
  const q = async (sql, params) => { chamadas.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); const r = respostas.shift(); return r ?? { rows: [], rowCount: 1 }; };
  return { chamadas, query: q, transacao: async (fn) => fn({ query: q }) };
}
test('salvarRascunho grava o JSON validado e não toca nas tabelas publicadas', async () => {
  const db = bancoFalso();
  await salvarRascunho(db, 'resposta_pendentes', cfgOk(), 'Lucas');
  assert.equal(db.chamadas.length, 1); assert.match(db.chamadas[0].sql, /UPDATE email_ia\.ia_agentes SET rascunho/);
  const gravado = JSON.parse(db.chamadas[0].params[1]); assert.equal(gravado.salvo_por, 'Lucas'); assert.equal(gravado.modelo, 'claude-haiku-4-5');
});
test('salvarRascunho recusa corpo inválido antes de gravar', async () => {
  const db = bancoFalso();
  await assert.rejects(() => salvarRascunho(db, 'x_ia', { modelo: '', etapas: [] }, 'L'), (e) => e.statusCode === 400);
  assert.equal(db.chamadas.length, 0);
});
test('publicar: sem rascunho dá 409; com rascunho troca etapas, sobe a versão e grava o histórico', async () => {
  const sem = bancoFalso([{ rows: [{ versao: 3, rascunho: null }] }]);
  await assert.rejects(() => publicar(sem, 'resposta_pendentes', '', 'L'), (e) => e.statusCode === 409);
  const db = bancoFalso([{ rows: [{ versao: 3, rascunho: { ...cfgOk({ etapas: [etapa(), etapa({ titulo: 'B', texto: 'bbb' })] }), salvo_por: 'x' } }] }]);
  const r = await publicar(db, 'resposta_pendentes', ' ajuste do tom ', 'Lucas');
  assert.deepEqual(r, { ok: true, versao: 4 });
  const sqls = db.chamadas.map((c) => c.sql);
  assert.ok(sqls.some((s) => /UPDATE email_ia\.ia_agentes SET modelo/.test(s)) && sqls.some((s) => /DELETE FROM email_ia\.ia_prompt_etapas/.test(s)));
  assert.equal(sqls.filter((s) => /INSERT INTO email_ia\.ia_prompt_etapas/.test(s)).length, 2);
  const h = db.chamadas.find((c) => /ia_agentes_historico/.test(c.sql)); assert.equal(h.params[1], 4); assert.equal(h.params[3], 'ajuste do tom');
});
test('restaurar copia a versão antiga para o rascunho (não publica)', async () => {
  const db = bancoFalso([{ rows: [{ snapshot: cfgOk() }] }]);
  await restaurar(db, 'resposta_pendentes', 1, 'Lucas');
  assert.match(db.chamadas[1].sql, /SET rascunho/); assert.ok(!db.chamadas.some((c) => /SET modelo/.test(c.sql)));
  await assert.rejects(() => restaurar(bancoFalso([{ rows: [] }]), 'resposta_pendentes', 9, 'L'), (e) => e.statusCode === 404);
});

test('testar: usa o rascunho, manda o esquema só nas IAs do n8n e devolve o JSON lido', async () => {
  const agente = { chave: 'resposta_pendentes', onde_roda: 'n8n', modelo: 'claude-haiku-4-5', max_tokens: 900, temperatura: null, ativo: false, extras: {}, rascunho: cfgOk({ modelo: 'claude-sonnet-5', max_tokens: 1234, temperatura: 0.2 }) };
  const db = bancoFalso([{ rows: [agente] }, { rows: [etapa()] }]);
  let enviado;
  const cliente = { messages: { create: async (p) => { enviado = p; return { content: [{ type: 'text', text: '{"resposta":"Hi","cenario_reembolso":"nao_aplica"}' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }; } } };
  const r = await testar(db, 'resposta_pendentes', { mensagem: 'Where is my order?', cliente });
  assert.equal(r.usou, 'rascunho'); assert.equal(enviado.model, 'claude-sonnet-5'); assert.equal(enviado.max_tokens, 1234); assert.equal(enviado.temperature, 0.2);
  assert.deepEqual(enviado.output_config.format.schema, ESQUEMA_RESPOSTA); assert.equal(r.json.resposta, 'Hi'); assert.equal(r.uso.output_tokens, 5);
  assert.ok(enviado.system.includes('Texto A'));
});
test('testar: sem chave, mensagem vazia e erro da Anthropic viram erros claros', async () => {
  await assert.rejects(() => testar(bancoFalso(), 'x_ia', { mensagem: ' ', cliente: {} }), (e) => e.statusCode === 400);
  await assert.rejects(() => testar(bancoFalso(), 'x_ia', { mensagem: 'oi', cliente: null }), (e) => e.statusCode === 503);
  const agente = { chave: 'x_ia', onde_roda: 'painel', modelo: 'claude-haiku-4-5', max_tokens: 100, temperatura: null, ativo: true, extras: {}, rascunho: null };
  const db = bancoFalso([{ rows: [agente] }, { rows: [etapa()] }]);
  await assert.rejects(() => testar(db, 'x_ia', { mensagem: 'oi', cliente: { messages: { create: async () => { throw new Error('model not found'); } } } }), (e) => e.statusCode === 502 && /model not found/.test(e.detalhe));
});

test('configIA: lê do banco, monta o prompt, faz cache de 60 s e cai no padrão se o banco falhar', async () => {
  limparCacheIA();
  const padrao = { modelo: 'padrao-x', max_tokens: 111, temperatura: 0, prompt: 'PADRAO' };
  const db = bancoFalso([{ rows: [{ ativo: true, modelo: 'claude-sonnet-5', max_tokens: 500, temperatura: '0.50' }] }, { rows: [etapa({ texto: 'do banco' })] }, { rows: [{ versao: 7 }] }]);
  let agora = 1000;
  const a = await configIA('ia_teste', padrao, { db, agora: () => agora });
  assert.deepEqual([a.modelo, a.max_tokens, a.temperatura, a.versao, a.deBanco], ['claude-sonnet-5', 500, 0.5, 7, true]); assert.ok(a.prompt.includes('do banco'));
  const n = db.chamadas.length;
  await configIA('ia_teste', padrao, { db, agora: () => agora + 59_000 }); assert.equal(db.chamadas.length, n, 'dentro de 60 s não consulta de novo');
  const falho = { query: async () => { throw new Error('relation "email_ia.ia_agentes" does not exist'); } };
  limparCacheIA();
  const b = await configIA('ia_teste', padrao, { db: falho });
  assert.deepEqual([b.modelo, b.max_tokens, b.prompt, b.deBanco, b.ativo], ['padrao-x', 111, 'PADRAO', false, true]);
  limparCacheIA();
  const c = await configIA('ia_teste', padrao, { db: bancoFalso([{ rows: [] }]) });
  assert.equal(c.deBanco, false);
});
