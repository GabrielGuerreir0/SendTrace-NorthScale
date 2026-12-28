/**
 * "Resposta sugerida pela IA" no card do Suporte Humano (migração 159, pedido do Lucas, 27/12/2026).
 *
 * A IA de resposta (fluxos do n8n) analisa o e-mail como sempre, mas em vez de enviar grava a resposta em email_ia.ia_sugestoes. Este módulo só LÊ essas
 * sugestões, guarda a nota de cada agente e mede se a IA já está pronta para responder sozinha. NADA aqui envia e-mail.
 */
import { query as consultaReal } from '../server/db.js';

export const bancoReal = { query: consultaReal };

export const NOTAS = ['boa', 'ajuste', 'errada'];
/** Para liberar o envio automático de um caso (E-xx): amostra mínima e % de "boa" (os demais critérios ficam na tela). */
export const CRITERIO = { minimo_avaliacoes: 20, percentual_boa: 90 };

/** Parecença (0–1) entre o que a IA sugeriu e o que o agente enviou: palavras em comum / palavras distintas dos dois textos. */
export function parecenca(a, b) {
  const palavras = (t) => new Set(String(t ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]{3,}/g) ?? []);
  const A = palavras(a), B = palavras(b);
  if (!A.size || !B.size) return null;
  let comuns = 0;
  for (const p of A) if (B.has(p)) comuns += 1;
  return Math.round((comuns / (A.size + B.size - comuns)) * 100) / 100;
}

/** Sugestões da IA de acesso dos info produtos (api/infoAcesso.js, 28/12): lá `destino = 'humano'` quer dizer "não enviaria sozinha", não "enviaria e escalaria". */
const eInfoAcesso = (s) => s?.agente === 'info_acesso';

/** A IA enviaria esta resposta? (como no fluxo antigo: resposta válida e cliente que ainda não tinha card). `destino = 'humano'` é à parte: ela enviava E escalava. */
export function responderia(s) {
  return !!(s && !s.erro && s.texto && s.elegivel_antigo !== false && (!eInfoAcesso(s) || s.destino === 'ia'));
}

/** Por que a IA NÃO enviaria sozinha (texto curto para o card); null quando enviaria. */
export function motivoNaoResponderia(s) {
  if (!s) return null;
  if (eInfoAcesso(s) && !s.erro && s.destino === 'humano') return s.motivo_escalonamento || 'A IA de acesso deixaria este caso para o agente.';
  if (s.erro || !s.texto) return 'A IA não conseguiu gerar uma resposta para este e-mail.';
  if (s.elegivel_antigo === false) return 'Cliente que já tinha card antes: a regra antiga deixava só o agente responder.';
  return null;
}

/** A IA, além de responder, passaria o caso a um agente (caso sensível: ameaça de chargeback, saúde etc.)? */
export function tambemEscalaria(s) {
  return !!(s && s.destino === 'humano' && !eInfoAcesso(s));
}

/** Sugestão mais recente para o caso (pelo e-mail do cliente) + nota deste usuário + o que o agente já enviou depois. */
export async function sugestaoDoCaso(casoId, usuario, db = bancoReal) {
  const { rows: casos } = await db.query('SELECT id, lower(remetente_email) AS email FROM email_ia.suporte_escalado WHERE id = $1', [casoId]);
  const caso = casos[0];
  if (!caso) return null;
  const { rows } = await db.query(
    `SELECT s.id, s.email_id, s.agente, s.codigo, s.assunto, s.texto, s.destino, s.motivo_escalonamento, s.elegivel_antigo, s.modelo, s.versao_config, s.erro, s.criado_em
       FROM email_ia.ia_sugestoes s
      WHERE lower(s.remetente_email) = $1
      ORDER BY s.criado_em DESC, s.id DESC LIMIT 1`, [caso.email]);
  const s = rows[0];
  if (!s) return { sugestao: null };
  const [{ rows: minha }, { rows: resumo }, { rows: enviada }] = await Promise.all([
    db.query('SELECT nota, comentario FROM email_ia.ia_sugestoes_avaliacoes WHERE sugestao_id = $1 AND usuario = $2', [s.id, usuario]),
    db.query('SELECT nota, count(*)::int AS n FROM email_ia.ia_sugestoes_avaliacoes WHERE sugestao_id = $1 GROUP BY nota', [s.id]),
    db.query(`SELECT corpo_texto, enviado_em FROM email_ia.respostas_agente WHERE caso_id = $1 AND enviado_em >= $2 ORDER BY enviado_em LIMIT 1`, [casoId, s.criado_em]),
  ]);
  return {
    sugestao: {
      ...s,
      responderia: responderia(s),
      tambem_escalaria: tambemEscalaria(s),
      motivo_nao_responderia: motivoNaoResponderia(s),
      minha_nota: minha[0]?.nota ?? null,
      meu_comentario: minha[0]?.comentario ?? null,
      avaliacoes: Object.fromEntries(resumo.map((r) => [r.nota, r.n])),
      agente_ja_respondeu: enviada.length > 0,
      parecenca_com_o_enviado: enviada[0] ? parecenca(s.texto, enviada[0].corpo_texto) : null,
    },
  };
}

/** Grava (ou troca) a nota deste usuário para a sugestão. */
export async function avaliar(sugestaoId, usuario, nota, comentario, db = bancoReal) {
  if (!NOTAS.includes(nota)) return { erro: 'Nota inválida.', status: 400 };
  if (!usuario) return { erro: 'Usuário não identificado.', status: 400 };
  const { rows: existe } = await db.query('SELECT 1 FROM email_ia.ia_sugestoes WHERE id = $1', [sugestaoId]);
  if (!existe.length) return { erro: 'Sugestão não encontrada.', status: 404 };
  await db.query(
    `INSERT INTO email_ia.ia_sugestoes_avaliacoes (sugestao_id, usuario, nota, comentario) VALUES ($1, $2, $3, $4)
     ON CONFLICT (sugestao_id, usuario) DO UPDATE SET nota = EXCLUDED.nota, comentario = EXCLUDED.comentario, atualizado_em = now()`,
    [sugestaoId, usuario, nota, comentario ? String(comentario).slice(0, 1000) : null]);
  return { ok: true };
}

/**
 * Painel "a IA já está pronta?": por caso do Manual (E-xx), quantas sugestões, quantas avaliadas, % de "boa", parecença média com o que o agente enviou
 * e se o caso já bate o critério. Os casos sensíveis (saúde, ameaça de chargeback) ficam fora do envio automático mesmo com nota alta.
 */
export async function prontidao({ dias = 30 } = {}, db = bancoReal) {
  const { rows } = await db.query(
    `SELECT s.id, s.agente, coalesce(s.codigo, '—') AS codigo, s.destino, s.erro, s.elegivel_antigo, s.texto, s.criado_em,
            (SELECT corpo_texto FROM email_ia.respostas_agente r
               JOIN email_ia.suporte_escalado c ON c.id = r.caso_id
              WHERE lower(c.remetente_email) = lower(s.remetente_email) AND r.enviado_em >= s.criado_em ORDER BY r.enviado_em LIMIT 1) AS enviado,
            (SELECT count(*) FILTER (WHERE a.nota = 'boa') FROM email_ia.ia_sugestoes_avaliacoes a WHERE a.sugestao_id = s.id)::int AS boas,
            (SELECT count(*) FILTER (WHERE a.nota = 'ajuste') FROM email_ia.ia_sugestoes_avaliacoes a WHERE a.sugestao_id = s.id)::int AS ajustes,
            (SELECT count(*) FILTER (WHERE a.nota = 'errada') FROM email_ia.ia_sugestoes_avaliacoes a WHERE a.sugestao_id = s.id)::int AS erradas
       FROM email_ia.ia_sugestoes s
      WHERE s.criado_em > now() - make_interval(days => $1::int)
        AND (s.agente <> 'info_acesso' OR s.texto IS NOT NULL)`, [Math.min(Math.max(Number(dias) || 30, 1), 365)]);   // e-mail de info produto que não é pedido de acesso não conta
  const porCodigo = new Map();
  const geral = { sugestoes: rows.length, responderia: 0, tambem_escalaria: 0, fora_da_regra_antiga: 0, com_erro: 0, avaliadas: 0, boa: 0, ajuste: 0, errada: 0 };
  for (const r of rows) {
    const c = porCodigo.get(r.codigo) ?? { codigo: r.codigo, sugestoes: 0, avaliadas: 0, boa: 0, ajuste: 0, errada: 0, parecencas: [] };
    c.sugestoes += 1;
    if (responderia(r)) geral.responderia += 1; else if (r.erro || !r.texto) geral.com_erro += 1; else geral.fora_da_regra_antiga += 1;
    if (tambemEscalaria(r)) geral.tambem_escalaria += 1;
    const votos = r.boas + r.ajustes + r.erradas;
    if (votos) {
      // uma sugestão vale por uma avaliação: a nota mais frequente (empate → a pior, para não inflar o resultado)
      const nota = r.erradas >= r.boas && r.erradas >= r.ajustes ? 'errada' : (r.ajustes >= r.boas ? 'ajuste' : 'boa');
      c.avaliadas += 1; c[nota] += 1; geral.avaliadas += 1; geral[nota] += 1;
    }
    const p = r.enviado ? parecenca(r.texto, r.enviado) : null;
    if (p !== null) c.parecencas.push(p);
    porCodigo.set(r.codigo, c);
  }
  const casos = [...porCodigo.values()].map((c) => {
    const pct = c.avaliadas ? Math.round((c.boa / c.avaliadas) * 100) : null;
    const parecenca_media = c.parecencas.length ? Math.round((c.parecencas.reduce((x, y) => x + y, 0) / c.parecencas.length) * 100) / 100 : null;
    const { parecencas, ...resto } = c;
    return { ...resto, percentual_boa: pct, parecenca_media, pronto: c.avaliadas >= CRITERIO.minimo_avaliacoes && pct !== null && pct >= CRITERIO.percentual_boa && c.errada === 0 };
  }).sort((a, b) => b.sugestoes - a.sugestoes);
  return { dias: Number(dias) || 30, criterio: CRITERIO, geral, casos };
}
