import test from 'node:test';
import assert from 'node:assert/strict';
import { formatarValor, montarEmail, preencher, primeiroNome, validarEtapa, variaveisDesconhecidas } from './modelo.js';

const PRODUTO = { nome: 'MindRenew', acesso_url: 'https://access.appmindrenew.com/', email_remetente: 'support@mydigitalaccess.site', garantia_dias: 60 };
const VENDA = { nome: 'ana SILVA', email: 'ana@example.com', valor_cents: 4400, moeda: 'usd' };
const ETAPA = { assunto: 'Your {{product}} access is ready', corpo_texto: 'Hi {{first_name}},\n\nPaid {{amount}} <b>.\n\n[[Open {{product}}|{{access_url}}]]\n\nGuarantee: {{guarantee_days}} days.' };

test('variáveis: preenche, apaga as que faltam e acha as desconhecidas', () => {
  assert.equal(preencher('a {{x}} b {{ y }}', { x: 1 }), 'a 1 b ');
  assert.deepEqual(variaveisDesconhecidas('{{product}} {{acess_url}} {{foo}}'), ['acess_url', 'foo']);
  assert.equal(primeiroNome('  ana SILVA'), 'Ana'); assert.equal(primeiroNome('J'), ''); assert.equal(primeiroNome(null), '');
  assert.equal(formatarValor(4400, 'usd'), '$44.00'); assert.equal(formatarValor(9700), '$97.00');
});

test('e-mail: assunto e corpo preenchidos, botão com https, sem HTML solto e com descadastro', () => {
  const m = montarEmail({ etapa: ETAPA, venda: VENDA, produto: PRODUTO, descadastro: 'https://painel.example/descadastrar?e=a&t=b' });
  assert.equal(m.assunto, 'Your MindRenew access is ready');
  assert.match(m.html, /<a href="https:\/\/access\.appmindrenew\.com\/"[^>]*>Open MindRenew<\/a>/);
  assert.match(m.html, /Hi Ana,/); assert.match(m.html, /\$44\.00 &lt;b&gt;/);          // HTML do texto é escapado
  assert.match(m.html, /Unsubscribe/); assert.match(m.html, /support@mydigitalaccess\.site/);
  assert.match(m.texto, /Open MindRenew: https:\/\/access\.appmindrenew\.com\//); assert.match(m.texto, /Guarantee: 60 days\./);
  assert.match(m.texto, /Unsubscribe: https:\/\/painel\.example/);
});

test('e-mail: cliente sem nome vira "Hi," e botão com destino que não é https não vira link', () => {
  const m = montarEmail({ etapa: ETAPA, venda: { ...VENDA, nome: null }, produto: { ...PRODUTO, acesso_url: 'javascript:alert(1)' } });
  assert.match(m.html, /Hi,/); assert.doesNotMatch(m.html, /Hi ,/);
  assert.doesNotMatch(m.html, /<a href="javascript/);
  assert.doesNotMatch(m.html, /Unsubscribe/);
});

test('validação da etapa', () => {
  const ok = { gatilho: 'compra', nome: 'E0', assunto: 'Hello {{product}}', corpo_texto: 'Hi {{first_name}}, welcome.', espera_h: 24, ordem: 1, produto_slug: 'mindrenew', ativo: true };
  const v = validarEtapa(ok, ['mindrenew', 'lungnew']);
  assert.equal(v.etapa.espera_h, 24); assert.equal(v.etapa.ativo, true); assert.equal(v.etapa.id, null);
  assert.equal(validarEtapa({ ...ok, ativo: 'true' }, ['mindrenew']).etapa.ativo, false);          // só true de verdade liga
  assert.match(validarEtapa({ ...ok, gatilho: 'x' }, []).erro, /gatilho/);
  assert.match(validarEtapa({ ...ok, espera_h: -1 }, ['mindrenew']).erro, /espera/i);
  assert.match(validarEtapa({ ...ok, espera_h: 99999 }, ['mindrenew']).erro, /espera/i);
  assert.match(validarEtapa({ ...ok, produto_slug: 'outro' }, ['mindrenew']).erro, /Produto/);
  assert.match(validarEtapa({ ...ok, corpo_texto: 'Hi {{acess_url}} there friend' }, ['mindrenew']).erro, /acess_url/);
  assert.match(validarEtapa({ ...ok, assunto: '' }, ['mindrenew']).erro, /assunto/i);
  assert.match(validarEtapa(null).erro, /inválido/);
});
