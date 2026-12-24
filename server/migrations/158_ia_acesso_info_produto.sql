-- ════════════════════════════════════════════════════════════════════════════
--  158 · IA de acesso dos info produtos (MindRenew, NewLung)
--
--  Quando um cliente de info produto escreve dizendo que não consegue entrar no app, esta IA responde sozinha com o link do app que ELE comprou
--  e com o passo a passo do login (os apps entram só com o e-mail da compra: sem senha e sem código). Roda no painel (api/infoAcesso.js).
--
--  NASCE DESLIGADA e, mesmo ligada, só SIMULA até alguém trocar "Enviar de verdade" para 1 na página Configurações da IA:
--    · `info_acesso`            → ligada/desligada, modelo, limite de tokens e o prompt que decide "é um pedido de acesso?" (só classifica);
--    · `info_acesso_resposta`   → o TEXTO do e-mail que vai ao cliente (etapa única). Não chama o Claude: é só o modelo da mensagem.
--  A copy do e-mail é do CS: o texto abaixo é RASCUNHO até a Késsia aprovar.
--  Idempotente: nunca sobrescreve o que foi editado na página.
-- ════════════════════════════════════════════════════════════════════════════

INSERT INTO email_ia.ia_agentes (chave, nome, descricao, onde_roda, fluxo_n8n, modelo, max_tokens, temperatura, ativo, extras, ordem, versao, atualizado_por)
VALUES ($ia$info_acesso$ia$, $ia$Acesso de info produto (cliente sem conseguir entrar)$ia$,
        $ia$Lê o e-mail de cliente de info produto (MindRenew, NewLung) e decide se ele pede ajuda para entrar no app. Se sim, e se a compra tem acesso ativo, responde com o link do app que ele comprou e o passo a passo do login. Só simula enquanto "Enviar de verdade" for 0.$ia$,
        'painel', NULL, $ia$claude-haiku-4-5$ia$, 300, 0, false, $ia${"enviar_de_verdade": 0, "janela_horas": 48, "lote": 20}$ia$::jsonb, 20, 1, 'criado na migração 158')
ON CONFLICT (chave) DO NOTHING;

INSERT INTO email_ia.ia_prompt_etapas (agente, ordem, titulo, descricao, texto, com_cabecalho)
SELECT * FROM (VALUES
  ($ia$info_acesso$ia$, 1, $ia$Instruções do sistema$ia$, $ia$Texto enviado ao modelo como instrução fixa. Ele só classifica; quem monta a resposta é o código, com o texto da IA "Texto da resposta".$ia$,
   $ia$Você lê UM e-mail de um cliente de um produto digital (um aplicativo de acesso, chamado MindRenew ou NewLung) e decide se o pedido PRINCIPAL dele é ajuda para ENTRAR/ACESSAR o aplicativo.

Marque "sem_acesso": true quando o cliente diz, de forma clara, que:
 - não consegue entrar, fazer login ou abrir o aplicativo;
 - não recebeu o link, o acesso, o login, a senha ou o código;
 - perdeu o link de acesso ou pergunta onde/como acessa o que comprou;
 - o login dá erro de "sem acesso", "e-mail não encontrado" ou parecido.

Marque "sem_acesso": false quando o e-mail:
 - pede reembolso, cancelamento ou fala de cobrança, assinatura ou renovação;
 - reclama do conteúdo, dos resultados ou do produto;
 - cita chargeback, disputa, advogado, procon ou ameaça;
 - mistura o pedido de acesso com outro assunto relevante;
 - é resposta automática, propaganda, e-mail vazio ou fala de produto físico (frasco, entrega, rastreio).

"confianca": "alta" só quando o pedido de acesso é inequívoco e é o assunto principal. Na dúvida, "media" ou "baixa" (um humano atende).
"idioma": idioma em que o cliente escreveu: "en", "pt" ou "es".

Responda SOMENTE com JSON: {"sem_acesso": true|false, "confianca": "alta|media|baixa", "idioma": "en|pt|es", "motivo": "até 15 palavras em português, sem dados pessoais"}$ia$, false)
) v(agente, ordem, titulo, descricao, texto, com_cabecalho)
WHERE NOT EXISTS (SELECT 1 FROM email_ia.ia_prompt_etapas x WHERE x.agente = $ia$info_acesso$ia$);

INSERT INTO email_ia.ia_agentes (chave, nome, descricao, onde_roda, fluxo_n8n, modelo, max_tokens, temperatura, ativo, extras, ordem, versao, atualizado_por)
VALUES ($ia$info_acesso_resposta$ia$, $ia$Texto da resposta — acesso de info produto$ia$,
        $ia$É o e-mail que a IA "Acesso de info produto" manda ao cliente. Não chama o Claude: modelo, limite e ligada/desligada desta IA não têm efeito (quem liga é a IA de acesso). Marcadores: {{nome}}, {{acessos}} (um link por produto comprado), {{email}} (e-mail da compra). Rascunho: copy do CS, só vale depois do aval da Késsia.$ia$,
        'painel', NULL, $ia$claude-haiku-4-5$ia$, 300, 0, false, '{}'::jsonb, 21, 1, 'criado na migração 158')
ON CONFLICT (chave) DO NOTHING;

INSERT INTO email_ia.ia_prompt_etapas (agente, ordem, titulo, descricao, texto, com_cabecalho)
SELECT * FROM (VALUES
  ($ia$info_acesso_resposta$ia$, 1, $ia$Texto do e-mail$ia$, $ia$Corpo do e-mail enviado ao cliente (em inglês: os apps e a operação dos info produtos são em inglês). Aceita **negrito** e listas.$ia$,
   $ia$Hi {{nome}},

Thanks for reaching out, and sorry for the trouble getting in. Your access is active.

Here is your link:

{{acessos}}

How to sign in:
1. Open the link above.
2. Enter the email address you used for your purchase: **{{email}}**
3. That's it. There is no password and no code to type.

If it still doesn't work, please check that you typed exactly the email above (a different email address won't be recognized) and reply to this message. We'll help you right away.

Best regards,
Customer Support$ia$, false)
) v(agente, ordem, titulo, descricao, texto, com_cabecalho)
WHERE NOT EXISTS (SELECT 1 FROM email_ia.ia_prompt_etapas x WHERE x.agente = $ia$info_acesso_resposta$ia$);

-- Cada e-mail é avaliado uma vez. `decisao`: enviado | simulado | escalar (um humano atende) | sem_compra_ativa | falhou.
CREATE TABLE IF NOT EXISTS email_ia.info_acesso_execucoes (
  id             bigserial PRIMARY KEY,
  email_id       bigint NOT NULL UNIQUE,
  remetente      text NOT NULL,
  produtos       text[] NOT NULL DEFAULT '{}',
  decisao        text NOT NULL CHECK (decisao IN ('enviado', 'simulado', 'escalar', 'sem_compra_ativa', 'falhou')),
  confianca      text,
  idioma         text,
  motivo         text,
  resposta       text,
  message_id     text,
  modelo         text,
  versao_config  integer,
  criado_em      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS info_acesso_execucoes_remetente ON email_ia.info_acesso_execucoes (lower(remetente), criado_em DESC);
CREATE INDEX IF NOT EXISTS info_acesso_execucoes_criado ON email_ia.info_acesso_execucoes (criado_em DESC);
COMMENT ON TABLE email_ia.info_acesso_execucoes IS 'O que a IA de acesso de info produto decidiu para cada e-mail (158). Uma linha por e-mail; "simulado" = decidiu responder mas "Enviar de verdade" estava em 0.';
