/**
 * Seção "Resposta sugerida pela IA" na ficha do card do Suporte Humano (migração 159, pedido do Lucas, 27/12/2026).
 *
 * A IA analisa o e-mail do cliente como antes, mas NÃO envia: a resposta fica aqui para o agente ler, copiar ou usar como base. Todo agente avalia a
 * sugestão (boa / boa com ajuste / errada); com essas notas e o que o agente de fato enviou, o time decide se a IA já pode responder sozinha.
 */
import { api, botaoCopiar } from './emailComum.js';
import { dataHora } from './format.js';

const NOTAS = [
  ['boa', '👍 Boa', 'Eu enviaria como está'],
  ['ajuste', '✏️ Boa com ajuste', 'Serve de base, mas eu mudaria algo'],
  ['errada', '👎 Errada', 'Não serve para este caso'],
];

function el(tag, classe, texto) {
  const e = document.createElement(tag);
  if (classe) e.className = classe;
  if (texto !== undefined) e.textContent = texto;
  return e;
}

/** Monta a seção. `usarComoBase(texto)` (opcional) joga o texto na caixa de resposta do agente — não envia nada. */
export function blocoSugestaoIA(casoId, usarComoBase) {
  const raiz = el('div', 'esc-ia-sug');
  raiz.append(el('p', 'vazio-suave', 'Carregando a resposta sugerida…'));
  carregar();
  return raiz;

  async function carregar() {
    let dados = null;
    try {
      const r = await api(`/api/suporte-escalado/${casoId}/sugestao-ia`);
      if (r.ok) dados = r.dados;
    } catch { /* cai no estado de erro */ }
    desenhar(dados);
  }

  function desenhar(dados) {
    raiz.replaceChildren();
    if (!dados) { raiz.append(el('p', 'vazio-suave', 'Não consegui carregar a resposta sugerida.')); return; }
    const s = dados.sugestao;
    if (!s) {
      raiz.append(el('p', 'vazio-suave', 'Ainda não há sugestão da IA para este cliente. A IA analisa os e-mails novos a cada poucos minutos.'));
      raiz.append(aviso());
      return;
    }

    const cab = el('div', 'esc-ia-sug-cab');
    cab.append(el('strong', null, '🤖 Resposta sugerida pela IA'));
    if (s.codigo) cab.append(el('span', 'esc-ia-sug-codigo', `Caso ${s.codigo}`));
    const selo = el('span', `esc-ia-sug-selo esc-ia-sug-selo--${s.responderia ? 'sozinha' : 'humano'}`,
      s.responderia ? 'A IA enviaria esta resposta' : 'A IA não enviaria sozinha');
    cab.append(selo);
    if (s.tambem_escalaria) cab.append(el('span', 'esc-ia-sug-selo esc-ia-sug-selo--humano', 'e passaria o caso a um agente'));
    raiz.append(cab);

    if (!s.responderia && s.motivo_nao_responderia) raiz.append(el('p', 'esc-ia-sug-motivo', s.motivo_nao_responderia));
    if (s.tambem_escalaria && s.motivo_escalonamento) raiz.append(el('p', 'esc-ia-sug-motivo', `Motivo para o agente: ${s.motivo_escalonamento}`));

    if (s.texto) {
      if (s.assunto) raiz.append(el('div', 'esc-ia-sug-assunto', `Assunto: ${s.assunto}`));
      raiz.append(el('div', 'esc-ia-sug-texto', s.texto));
      const acoes = el('div', 'esc-ia-sug-acoes');
      acoes.append(botaoCopiar(s.texto, { titulo: 'Copiar a resposta sugerida' }));
      if (usarComoBase) {
        const usar = el('button', 'btn btn-fantasma', 'Usar como base da resposta');
        usar.type = 'button';
        usar.title = 'Coloca o texto na caixa de resposta para você revisar. Nada é enviado.';
        usar.addEventListener('click', () => usarComoBase(s.texto));
        acoes.append(usar);
      }
      raiz.append(acoes);
    } else if (s.erro) {
      raiz.append(el('p', 'vazio-suave', 'A IA não conseguiu gerar uma resposta para este e-mail.'));
    }

    // avaliação (todos os agentes)
    if (s.texto) {
      const aval = el('div', 'esc-ia-sug-aval');
      aval.append(el('span', 'esc-ia-sug-aval-rotulo', 'Como está esta sugestão?'));
      const botoes = el('div', 'esc-ia-sug-aval-botoes');
      const comentario = el('input', 'esc-ia-sug-comentario');
      comentario.type = 'text'; comentario.maxLength = 1000; comentario.placeholder = 'O que mudaria? (opcional)';
      comentario.value = s.meu_comentario ?? '';
      const status = el('span', 'esc-ia-sug-status', s.minha_nota ? 'Sua avaliação foi salva.' : '');
      for (const [nota, rotulo, dica] of NOTAS) {
        const b = el('button', `btn btn-fantasma esc-ia-sug-nota${s.minha_nota === nota ? ' esc-ia-sug-nota--ativa' : ''}`, rotulo);
        b.type = 'button'; b.title = dica; b.dataset.nota = nota;
        b.addEventListener('click', async () => {
          botoes.querySelectorAll('button').forEach((x) => { x.disabled = true; });
          status.textContent = 'Salvando…';
          let ok = false;
          try { ({ ok } = await api(`/api/suporte-escalado/sugestao-ia/${s.id}/avaliar`, { metodo: 'POST', corpo: { nota, comentario: comentario.value.trim() || undefined } })); } catch { ok = false; }
          botoes.querySelectorAll('button').forEach((x) => { x.disabled = false; });
          if (!ok) { status.textContent = 'Não consegui salvar. Tente de novo.'; return; }
          s.minha_nota = nota;
          botoes.querySelectorAll('button').forEach((x) => x.classList.toggle('esc-ia-sug-nota--ativa', x.dataset.nota === nota));
          status.textContent = 'Avaliação salva. Obrigado!';
        });
        botoes.append(b);
      }
      aval.append(botoes, comentario, status);
      raiz.append(aval);

      const votos = Object.entries(s.avaliacoes ?? {}).filter(([, v]) => v > 0);
      if (votos.length) {
        const nomes = { boa: 'boa', ajuste: 'boa com ajuste', errada: 'errada' };
        raiz.append(el('p', 'esc-ia-sug-meta', `Avaliações do time: ${votos.map(([k, v]) => `${v} ${nomes[k] ?? k}`).join(' · ')}`));
      }
    }

    const meta = [`Gerada em ${dataHora(s.criado_em)}`, s.modelo ? `modelo ${s.modelo}` : null,
      s.agente_ja_respondeu ? (s.parecenca_com_o_enviado != null ? `o agente já respondeu (${Math.round(s.parecenca_com_o_enviado * 100)}% parecido com a sugestão)` : 'o agente já respondeu') : null]
      .filter(Boolean).join(' · ');
    raiz.append(el('p', 'esc-ia-sug-meta', meta));
    raiz.append(aviso());
  }

  function aviso() {
    return el('p', 'esc-ia-sug-aviso', 'Só uma sugestão: nada foi enviado ao cliente. Quem responde é você.');
  }
}
