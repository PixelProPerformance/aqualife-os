# Aqualife Radar

Módulo interno no Aqualife OS. A unidade de comparação é empresa, serviço, região e período de observação. A biblioteca começa vazia. Os candidatos aparecem como sugestões para revisão e entram no cadastro somente por ação do operador.

## Auditoria e integração

Base revisada: `main`, commit `b296111`. O checkout chegou limpo. A árvore não contém `AGENTS.md`. O repositório usa Node ESM, Express 4, HTML/CSS/JS estático e PostgreSQL, com scripts/migrações SQL incrementais e regressões via `node --test`.

| Componente existente | Reutilização | Alteração | Componente do Radar |
| --- | --- | --- | --- |
| Admin estático, logo e navegação | Sessão do admin e padrão visual | Entrada Radar no menu do admin | Página e ativos do Radar |
| JWT, usuário ativo e revogação | `exigeLogin`, `app_user`, `organization` | Verificar escopo em cada chamada | Autorização de admin e concessão explícita a gestor ativo da organização |
| PostgreSQL, `query`, `withTransaction` | Pool e transações | Aplicar migrações aditivas | Cadastros, peças, observações, capturas, oportunidades, alertas e rotina |
| Multer, Sharp e volume de uploads público | Parser e recodificação de imagens | Entrega autorizada por endpoint | Capturas JPEG privadas no PostgreSQL com link por sessão |
| Analytics e geração técnica do OS | Organização dos dados e identidade | Relatório isolado do funil e dos relatórios Care | CSV e PDF por recorte, limitados aos registros autorizados |
| OpenAI em `server.js` | Integração existente identificada | Análise própria funciona sem credenciais | Achados determinísticos e links internos de evidência |
| Tarefas no servidor | Padrão de timers, transações e SQL | Opt-in operacional | Rotina com trava consultiva e estado persistente |

No Railway, `positive-encouragement/aqualife-os` segue `main` e é a produção documentada. Em `clever-youth`, o serviço web usado na homologação estava fixado a `feat/marketplace-fase5-pagamentos`. O serviço chamado `aqualife-os-staging` tinha comando de backfill e não é o alvo web para esta entrega. Os serviços web exibiam seus próprios mounts de uploads. Confirme novamente fonte, função e banco antes de publicar ou executar qualquer migração. [Operação de ambientes e backups do projeto](../marketplace/OPERACAO-FASE1.md).

## Executar

1. Use Node 22 e a versão de pnpm adotada no CI. Execute `pnpm install --frozen-lockfile`.
2. Com o esquema base do Aqualife OS já instalado em um **banco de desenvolvimento isolado**, configure `DATABASE_URL`, `JWT_SECRET` e as demais configurações locais do OS. Aplique em ordem com `psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL" -f migrations/radar/0001_radar.sql` e depois `psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL" -f migrations/radar/0002_operations.sql`. Ambas as migrações são transacionais e reaplicáveis.
3. Execute `pnpm start`. Entre com um administrador da organização e abra **Administração → Radar**. Habilite `RADAR_JOBS_ENABLED=true` no processo web apenas depois das migrações, se a rotina de relatórios e limpeza estiver autorizada para o ambiente.
4. Rode as regressões com `pnpm test`. Para o cenário de ponta a ponta, aponte `RADAR_TEST_DATABASE_URL` para um PostgreSQL local de teste e execute `node --test tests/radar.integration.test.mjs`. O teste usa um schema isolado. O CI do Marketplace também roda o teste via `PG_TEST_URL`.

A produção segue a branch principal automaticamente. Faça revisão do diff, passe pelo CI e valide em homologação separada antes de autorizar merge/deploy. Um rollback de código volta ao deploy anterior. Preserve as tabelas aditivas para uma retomada posterior. Não restaure banco nem mova volumes como parte do rollback do módulo.

No Railway, use `node scripts/radar-release.mjs --apply` no pre-deploy do serviço web. O comando valida projeto, ambiente, serviço e banco e aplica as duas migrations em uma transação com trava de execução. Para uma validação de release em homologação, configure temporariamente o comando web `node scripts/start-radar-staging.mjs`. Ele executa o teste HTTP contra o processo web que acabou de subir e remove as duas organizações sintéticas da execução. O log `radar-staging-http` deve mostrar `PASS` antes de promover a revisão. Produção usa o comando de inicialização habitual.

## Rotina de uso

- Cadastre a empresa como pendente ou selecione um candidato. Para validar, registre data e fonte. Cada classificação leva serviço, estado, município e evidência de atendimento quando disponível. Local da empresa, área declarada, local mostrado e região citada pelo anúncio são independentes.
- Registre uma peça com URL e anotação. Identidade canônica e ID externo são hashados; a mesma peça aceita novas observações com data própria. Guarde links ou anexe apenas imagens autorizadas. Arquivos de até 2 MiB e 12 megapixels são convertidos para JPEG, sem metadados. A tela permite comparar as versões e acessar a trilha de operações.
- Baixe o modelo, use IDs de empresas já cadastradas e timestamps ISO 8601 com fuso. A prévia valida até 250 linhas e mostra duplicatas sem persistir. A confirmação reaplica a validação e importa as linhas válidas. Reenvios iguais são idempotentes.
- Compare pelo mesmo serviço/estado e períodos de igual duração. A amostra considera a observação válida mais recente que satisfaz os filtros, por peça e período. O número de observações inclui as demais capturas temporais no recorte. Alterações de página comparam texto, oferta, CTA e destino com a versão imediatamente anterior disponível. Visualizações, curtidas e comentários manuais aparecem na observação em que foram capturados, quando disponíveis e permitidos. Nulos mantêm o estado “Não disponível”.
- Na biblioteca, vincule evidências a um briefing. Ao aprovar ou executar, informe responsável e indicador. Resultados próprios usam etapa do funil, origem, regra de atribuição e deduplicação. Um clique no WhatsApp não equivale a contato qualificado.
- Exporte PDF/CSV na seção Relatórios. Só entram os campos de resumo e URLs de observações marcadas para exportação. Imagens, anotações brutas, métricas de terceiros e briefings ficam fora desses arquivos. O limite é 1.000 peças por exportação. Os resumos semanais abrem o recorte vivo, sujeito à retenção. O comparador permite períodos mensais de duração equivalente.
- A rotina do servidor revisa a cada 15 minutos. A segunda-feira às 8h no fuso de São Paulo marca a disponibilidade do último recorte semanal. A trava SQL evita execução simultânea. Remoção de dados vencidos é feita em lotes de 500. Alertas de nova oferta, novo anúncio e mudança em página são internos e silenciáveis.

## Linguagem criativa

1. Em Empresas, marque o cadastro dos canais próprios como **Perfil próprio da Aqualife**. Os demais cadastros entram no lado Mercado da comparação.
2. Na Biblioteca, registre a URL direta da publicação ou anúncio e a evidência. Em **Serviço, região e análise da mensagem**, preencha **Chamada literal** ou **CTA literal** com trechos curtos, mantendo o texto da peça. Resumos existentes ficam na observação, sem virar transcrições automaticamente.
3. Abra **Linguagem criativa** e filtre período, serviço, estado, fonte e empresa. A tela mostra contagens com evidências dos dois lados, cobertura de transcrição e busca por expressão. A comparação usa uma observação recente de cada peça em cada recorte, agrupa frases ignorando caixa, pontuação e espaços e preserva a grafia nas evidências.
4. **Publicações em perfis** são peças com publicação identificada e distribuição desconhecida. Use **Orgânico confirmado** quando houver comprovação de distribuição e link de evidência. Anúncios identificados e páginas comerciais têm recortes próprios. A classificação se refere às peças registradas e a ferramenta não coleta a atividade das contas automaticamente.

`GET /creative-language` recebe os filtros de período, estado, serviço, fonte e empresa, além de `placement` (`publicacao`, `organico`, `anuncio`, `pagina`) e `expression`. O filtro de empresa é aplicado ao lado Mercado. Os campos opcionais `creative_call`, `creative_cta` e `organic_basis` estão disponíveis no CSV. A distribuição orgânica exige `kind=publicação` e `evidence_url`.

## Fontes, cobertura e custos

Documentação consultada em 10/12/2026. Nenhuma chamada autenticada com conta Aqualife foi executada.

| Fonte | Estado e autorização | Campos e limites |
| --- | --- | --- |
| Instagram Business Discovery | Manual no Radar. A API exige token de usuário autorizado, conta profissional elegível. No Facebook Login, a referência lista `instagram_basic`, `instagram_manage_insights` e `pages_read_engagement`, com requisitos adicionais conforme o papel no Business Manager. | Metadados e métricas básicas públicas de contas profissionais elegíveis. Sem coleta de insights privados. Revalidar permissões, quotas e termos aplicáveis ao aplicativo antes de ativar. [Business Discovery e permissões](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/business_discovery) |
| Meta Ad Library | Manual no Brasil, com cobertura parcial. A documentação cobre anúncios políticos, eleitorais ou sociais em escala global e anúncios de outros tipos em regiões específicas. | Guardar URL/ID, anunciante, data da observação, texto descritivo e destino público, conforme os termos. [API da Biblioteca de Anúncios](https://pt-br.facebook.com/ads/library/api) |
| Google Ads Transparency Center | Manual no Brasil, com cobertura parcial. A documentação distingue disponibilidade de API para dados de anúncios veiculados no EEE. | Guardar referência de anunciante/criativo, data e destino visível. [Política de transparência](https://support.google.com/adspolicy/answer/13733850) |
| Sites, busca e Maps | Manual. Somente páginas, resultados e links selecionados. | Registrar data e contexto. Consultas pontuais não medem posição permanente. A Places API tem condições próprias de armazenamento e atribuição. [Política do Places](https://developers.google.com/maps/documentation/places/web-service/policies) |
| YouTube e outras fontes | Fora da coleta do Radar. | Políticas específicas de armazenamento, download e uso precisam ser verificadas antes de uma integração. [Políticas do YouTube](https://developers.google.com/youtube/terms/developer-policies) |
| Meta Ads, Google Ads, analytics, CRM próprios | Resultado pode ser registrado manualmente. Conexões externas dependem da autorização Aqualife. | Verificar escopos de leitura, regras de atribuição e deduplicação no sistema de origem. |

A operação manual exige autorização da fonte, inclusive para captura, reprodução e exportação. Comece por links. Defina prazos no painel conforme termos, finalidade e licenças da observação. A redução de prazo antecipa o vencimento, sem reativar registros. Observações vencidas saem do acesso e das exportações imediatamente. A rotina remove os dados de observação e anexos do banco ativo. Exports já baixados e cópias de backup seguem a política de seus respectivos destinos. Briefings devem usar referência e redação própria. Links para fonte e destino são exibidos ao usuário. O servidor não busca URLs externas. Toda gravação usa os dados da organização autenticada. Administradores podem excluir uma observação e capturas associadas quando necessário.

Não há consumo de API/IA ou compra de mídia pelo módulo entregue. O volume de evidências compõe o custo do PostgreSQL existente. A ativação futura de conectores deve incluir um registro de configuração de região, campos, escopos, quota/custo, retenção, reprodução, atribuição e direitos para análise ou IA antes de chamadas com dados reais.

### Resolução de identidade inicial

- **Kraken Aquarismo.** O site cruza o perfil informado e declara Rio de Janeiro, projetos de aquários e lagos e manutenção. Cobertura por município pendente. [Site oficial](https://www.krakenaquarismo.com.br/)
- **Ecotop.** O site lista duas lojas no município do Rio de Janeiro e consultoria em projetos e manutenção. Cobertura de atendimento e execução recorrente pendentes. [Ecotop Aquarium Gallery](https://ecotopag.com.br/)
- **Aquarismo sem Mistério.** Os canais oferecem cursos e materiais. Candidato a referência editorial. [Links publicados pelo canal](https://linktr.ee/AquarismoSemMisterioOficial)
- **Gênesis Ecossistemas.** A empresa publica projetos de lagos, localização em Holambra e serviços de manutenção de lagos e piscinas naturais. Cobertura exata por município pendente. [Site da empresa](https://genesisecossistemas.com/home/) · [Serviço de manutenção](https://genesisecossistemas.com/manutencao/)
- **Life Ecossistemas.** O canal se identifica como empresa capixaba que oferece lagos ornamentais e piscinas biológicas. Atendimento em RJ/SP pendente. [Canal da empresa](https://www.youtube.com/channel/UCbvyidWz_LbgVHcE4MnA-ug)
- **Mundosub.** Identidade pendente. Há resultados de mergulho para o mesmo nome e uma empresa de lagos chamada Mundo Submerso. Falta evidência para fazer a associação. [Diretório de mergulho](https://www.tdisdi.com.br/centros-de-mergulho-no-brasil) · [Mundo Submerso](https://mundosubmerso.com.br/aquarios)

## Contratos HTTP

Base `/api/admin/observatorio`, JSON, Bearer do OS e escopo pela organização da sessão. Erros usam `{erro}` com 400, 401, 403, 404, 409 ou 503. Respostas e capturas privadas usam `Cache-Control: private, no-store`. IDs são UUIDs.

- `GET /config` retorna taxonomia, fontes, candidatos e permissão administrativa. `PUT /sources/:source` recebe `{retention_days,paused}`. `GET /access` lista gestores e `PUT /access/:id` recebe `{granted}`, para administradores.
- `GET /companies?page&q`, `POST /companies`, `GET/PUT /companies/:id`. Envie `name,status,aliases,category,address,declared_area,owner,priority,site,verified_on,evidence_url,scopes[]`. `POST /companies/:id/channels` e `PUT/DELETE /companies/:id/channels/:channel` usam `source,url,verified,evidence_url` nas gravações.
- `GET /pieces` aceita `start,end,company_id,service,state,city,source,kind,format,offer,cta,q,review,page`. `POST /pieces` recebe os campos do modelo CSV e retorna `piece_id,observation_id,duplicate,created`. `GET /pieces/:id?before=` inclui histórico. `PUT /pieces/:id` recebe a taxonomia completa. `POST /pieces/:id/merge` recebe `target_id`. `GET /audit/:id?page=` abre a trilha.
- `GET /observations/:id` abre uma evidência. `DELETE /observations/:id` é restrito ao admin. `POST /observations/:id/captures` usa multipart `capture` e confirmação `X-Radar-Capture-Authorized: true`. `GET /captures/:id` devolve JPEG privado.
- `GET /csv/template` devolve o modelo. `POST /csv` recebe `{content,commit}` e retorna `preview,rows[]{line,status,error?}`.
- `GET /analysis` recebe os filtros da biblioteca e retorna amostra, conclusões e limitações. `POST /compare` recebe `{filter,groups:[{company_id,start,end}]}`; dois a quatro grupos. `GET /report/pdf` e `GET /report/csv` usam filtros da biblioteca e devolvem arquivo.
- `GET /actions?page=`, `POST /actions`, `PUT /actions/:id` gerenciam briefing/experimento e suas evidências. Grave `title,status,priority,service,state,hypothesis,rationale,evidence_ids` e os campos opcionais do briefing. Aprovação e execução exigem `owner,indicator`.
- `GET /alerts` lista alertas ativos, `PUT /alerts/:id` recebe `kind` para silenciar, `GET /weeks` lista recortes semanais e `GET /jobs` informa a rotina.

## Escopo da coleta assistida

A comparação temporal de páginas, alertas internos, retenção no servidor e achados com evidências estão implementados. A coleta de sites é manual. Um coletor automático precisa de lista de páginas concedidas, revisão contratual, checagem de robots.txt e proteção de rede e redirecionamentos antes de acessar qualquer domínio. Business Discovery e leitura de contas próprias precisam de credenciais, revisão de direitos de uso e validação com o aplicativo real. O módulo funciona com a operação manual nesses casos.
