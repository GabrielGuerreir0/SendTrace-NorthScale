import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parecenca, responderia, motivoNaoResponderia, tambemEscalaria, NOTAS, CRITERIO } from './iaSugestoes.js';

test('parecença: textos iguais = 1, sem nada em comum = 0, vazio = null; ignora acento e caixa', () => {
  assert.equal(parecenca('Olá mundo bom', 'ola MUNDO bom'), 1);
  assert.equal(parecenca('abc def', 'xyz uvw'), 0);
  assert.equal(parecenca('', 'abc'), null);
});

test('a IA "enviaria" quando há resposta válida e o cliente não tinha card antes', () => {
  assert.equal(responderia({ texto: 'oi', destino: 'ia', elegivel_antigo: true }), true);
  assert.equal(responderia({ texto: 'oi', destino: 'humano', elegivel_antigo: true }), true);   // como no fluxo antigo: responde E escala
  assert.equal(responderia({ texto: 'oi', elegivel_antigo: false }), false);
  assert.equal(responderia({ texto: null, erro: 'falhou' }), false);
  assert.equal(responderia(null), false);
});

test('motivos de não enviar e "também escalaria" são separados', () => {
  assert.match(motivoNaoResponderia({ texto: 'oi', elegivel_antigo: false }), /já tinha card/);
  assert.match(motivoNaoResponderia({ erro: 'x' }), /não conseguiu gerar/);
  assert.equal(motivoNaoResponderia({ texto: 'oi', elegivel_antigo: true }), null);
  assert.equal(tambemEscalaria({ destino: 'humano' }), true);
  assert.equal(tambemEscalaria({ destino: 'ia' }), false);
});

test('notas aceitas e critério para liberar o envio automático', () => {
  assert.deepEqual(NOTAS, ['boa', 'ajuste', 'errada']);
  assert.deepEqual(CRITERIO, { minimo_avaliacoes: 20, percentual_boa: 90 });
});

test('sugestão da IA de acesso (info produto): "humano" quer dizer que não enviaria sozinha, com o motivo; nunca "também escalaria"', async () => {
  const { responderia, motivoNaoResponderia, tambemEscalaria } = await import('./iaSugestoes.js');
  const ok = { agente: 'info_acesso', texto: 'Hi', destino: 'ia', elegivel_antigo: true };
  assert.equal(responderia(ok), true); assert.equal(motivoNaoResponderia(ok), null); assert.equal(tambemEscalaria(ok), false);
  const agente = { agente: 'info_acesso', texto: 'Hi', destino: 'humano', motivo_escalonamento: 'Cliente escreveu em pt', elegivel_antigo: true };
  assert.equal(responderia(agente), false); assert.equal(motivoNaoResponderia(agente), 'Cliente escreveu em pt'); assert.equal(tambemEscalaria(agente), false);
  const naoAcesso = { agente: 'info_acesso', texto: null, destino: 'humano', motivo_escalonamento: 'Não é pedido de acesso ao app.' };
  assert.equal(motivoNaoResponderia(naoAcesso), 'Não é pedido de acesso ao app.');
  assert.equal(tambemEscalaria({ agente: 'pendentes', texto: 'x', destino: 'humano' }), true);   // os casos do n8n continuam como antes
});
