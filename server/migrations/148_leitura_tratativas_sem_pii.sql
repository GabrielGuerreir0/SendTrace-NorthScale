-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
--  148 · Leitura das tratativas do Suporte Ativo, sem dados pessoais (30/11/2026)
--
--  O Atlas mostra, ao lado de cada caso do monitoramento, se já houve tratativa no SendTrace (quantas, quando e de que tipo). Para isso o papel de
--  leitura precisa enxergar `sppl_ativo_acoes` e `sppl_ativo_tickets`, mas SEM e-mail e nome do cliente e SEM o texto livre das tratativas
--  (detalhe, nota, assunto). Só muda a lista de regras (`leitura_regras()`) e roda de novo `atualizar_grants_leitura()`. Idempotente.
--  Desfazer: voltar `leitura_regras()` para a versão da migração 147 e rodar `SELECT public.atualizar_grants_leitura();`.
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.leitura_regras() RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'negadas', jsonb_build_array(
      jsonb_build_object('tabela', 'public.auth_user',                       'motivo', 'hash de senha do Django'),
      jsonb_build_object('tabela', 'public.django_session',                  'motivo', 'sessões do Django (chave e dados)'),
      jsonb_build_object('tabela', 'public.authtoken_token',                 'motivo', 'tokens da API antiga (Django REST)'),
      jsonb_build_object('tabela', 'public.painel_sessoes',                  'motivo', 'sessões do painel (token)'),
      jsonb_build_object('tabela', 'public.painel_reset_senha',              'motivo', 'tokens de redefinição de senha'),
      jsonb_build_object('tabela', 'public.config_disparos_bkp_postmark_1810', 'motivo', 'cópia da config com o descadastro_segredo'),
      jsonb_build_object('tabela', 'public.chaves_leitura',                  'motivo', 'hashes das chaves de leitura'),
      jsonb_build_object('tabela', 'public.leitura_auditoria',               'motivo', 'registro de consultas (só administradores)')
    ),
    'parciais', jsonb_build_array(
      jsonb_build_object('tabela', 'public.painel_usuarios',     'ocultas', jsonb_build_array('senha_hash', 'senha_salt', 'senha_params', 'senha_expira_em', 'trocar_senha'), 'motivo', 'credenciais do painel'),
      jsonb_build_object('tabela', 'public.aberturas_disparo',   'ocultas', jsonb_build_array('token'),    'motivo', 'token do pixel de abertura'),
      jsonb_build_object('tabela', 'email_ia.aberturas_email',   'ocultas', jsonb_build_array('token'),    'motivo', 'token do pixel de abertura'),
      jsonb_build_object('tabela', 'email_ia.anexos',            'ocultas', jsonb_build_array('conteudo'), 'motivo', 'conteúdo binário (use /api/anexo/:id ou /api/imagem/:id)'),
      jsonb_build_object('tabela', 'email_ia.respostas_anexos',  'ocultas', jsonb_build_array('conteudo'), 'motivo', 'conteúdo binário'),
      jsonb_build_object('tabela', 'public.biblioteca_materiais','ocultas', jsonb_build_array('conteudo'), 'motivo', 'conteúdo binário (use /api/biblioteca/:id/arquivo)'),
      jsonb_build_object('tabela', 'public.monit_pedidos',        'ocultas', jsonb_build_array('email_cliente', 'nome_cliente', 'endereco', 'outros_rastreios'), 'motivo', 'dados pessoais do cliente (o Atlas lê só o necessário para acompanhar os casos)'),
      jsonb_build_object('tabela', 'public.pesquisa_estorno_convites', 'ocultas', jsonb_build_array('token'), 'motivo', 'token do link da pesquisa (criada depois da 115; a concessão de agora a abriria)'),
      jsonb_build_object('tabela', 'public.sppl_ativo_tickets', 'ocultas', jsonb_build_array('email', 'nome'), 'motivo', 'dados pessoais do cliente no Suporte Ativo'),
      jsonb_build_object('tabela', 'public.sppl_ativo_acoes', 'ocultas', jsonb_build_array('detalhe', 'trat_nota', 'trat_assunto'), 'motivo', 'texto livre das tratativas (pode citar o cliente)'),
      jsonb_build_object('tabela', 'public.rastreio_cliente_fulfillment', 'ocultas', jsonb_build_array('email', 'nome'), 'motivo', 'e-mail e nome do cliente vindos da fulfillment')
    ),
    'substituidas', jsonb_build_array(
      jsonb_build_object('tabela', 'public.config_disparos', 'use', 'public.config_disparos_leitura', 'motivo', 'a linha descadastro_segredo assina os links de descadastro')
    )
  )
$$;

SELECT public.atualizar_grants_leitura();
