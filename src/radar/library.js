import { observation, fail, date, uuid, text, choice, services, sources, kinds, formats } from './inputs.js';

export async function audit(db, org, actor, entity, operation) {
  await db.query('INSERT INTO radar_audit (organization_id,actor_id,entity_id,operation) VALUES ($1,$2,$3,$4)',
    [org, actor, entity, operation]);
}

export async function lockLibrary(db, org) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('radar:' || $1, 0))", [org]);
}

export async function validateCompany(db, org, id) {
  const { rows } = await db.query('SELECT status FROM radar_company WHERE organization_id=$1 AND id=$2', [org, id]);
  if (!rows.length) fail('Empresa não encontrada.', 404);
  if (rows[0].status === 'arquivado') fail('Empresa arquivada.', 409);
}

export async function record(db, org, actor, input) {
  const data = observation(input);
  await validateCompany(db, org, data.companyId);
  const [setting] = (await db.query(
    'SELECT retention_days, paused FROM radar_source_setting WHERE organization_id=$1 AND source=$2', [org, data.source])).rows;
  if (setting?.paused) fail('Fonte pausada.', 409);

  const ids = (await db.query(
    "SELECT piece_id,bool_or(left(key,3)='id:') match_id FROM radar_identity WHERE organization_id=$1 AND key=ANY($2::text[]) GROUP BY piece_id",
    [org, data.keys])).rows;
  if (ids.length > 1) fail('A URL e o ID externo apontam para peças diferentes. Revise antes de mesclar.', 409);
  const created = ids.length === 0;
  const pieceId = ids[0]?.piece_id ?? (await db.query(
    'INSERT INTO radar_piece (organization_id,company_id,source,details) VALUES ($1,$2,$3,$4) RETURNING id',
    [org, data.companyId, data.source, data.piece])).rows[0].id;

  if (!created && data.keys.length === 2) {
    const [strong] = (await db.query(`SELECT key FROM radar_identity WHERE organization_id=$1 AND piece_id=$2
      AND left(key,3)='id:' ORDER BY key LIMIT 1`, [org,pieceId])).rows;
    if (strong && !ids.find(item => item.piece_id === pieceId && item.match_id)) {
      fail('A mesma URL já está vinculada a outro ID externo. Use o link direto da peça ou revise a identidade.',409);
    }
  }

  await db.query(
    'INSERT INTO radar_identity (organization_id,piece_id,key) SELECT $1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING',
    [org, pieceId, data.keys]);
  const expiry = setting?.retention_days ? new Date(Date.parse(data.observedAt) + setting.retention_days * 86400000) : null;
  if (expiry && expiry <= new Date()) fail('Data fora do prazo de retenção da fonte.', 409);

  const [existing] = (await db.query(
    'SELECT id FROM radar_observation WHERE organization_id=$1 AND piece_id=$2 AND fingerprint=$3 ORDER BY id LIMIT 1',
    [org, pieceId, data.fingerprint])).rows;
  if (existing) return { piece_id: pieceId, observation_id: existing.id, duplicate: true, created: false };

  const [prior] = (await db.query(
    'SELECT payload FROM radar_observation o WHERE organization_id=$1 AND piece_id=$2 AND observed_at<=$3 AND (expires_at IS NULL OR expires_at>now()) ORDER BY observed_at DESC,id DESC LIMIT 1',
    [org,pieceId,data.observedAt])).rows;
  const pieceKind = created ? data.piece.kind : (await db.query(
    "SELECT details->>'kind' AS kind FROM radar_piece WHERE organization_id=$1 AND id=$2", [org,pieceId])).rows[0].kind;
  const { rows } = await db.query(
    `INSERT INTO radar_observation
       (organization_id,piece_id,observed_at,expires_at,payload,export_allowed,fingerprint,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [org, pieceId, data.observedAt, expiry, data.payload, data.exportAllowed, data.fingerprint, actor]);
  const alerts = [];
  if (created && pieceKind === 'anúncio identificado') alerts.push('novo anúncio');
  if (data.payload.offer && data.payload.offer !== prior?.payload.offer) alerts.push('nova oferta');
  if (pieceKind === 'página comercial' && prior && pageSignature(prior.payload) !== pageSignature(data.payload)) {
    alerts.push('página alterada');
  }
  if (alerts.length) await db.query(
    'INSERT INTO radar_alert (organization_id,observation_id,kind) SELECT $1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING',
    [org,rows[0].id,alerts]);
  await audit(db, org, actor, pieceId, created ? 'criação' : 'nova observação');
  return { piece_id: pieceId, observation_id: rows[0].id, duplicate: false, created };
}

export function filters(input) {
  const end = date(input.end, 'até') || new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  const start = date(input.start, 'de') || new Date(Date.parse(end) - 29 * 86400000).toISOString().slice(0, 10);
  if (end < start || Date.parse(end) - Date.parse(start) > 365 * 86400000) fail('Escolha um período de até 366 dias.');
  return {
    start, end, service: choice(input.service, services, 'serviço'), source: choice(input.source, Object.keys(sources), 'fonte'),
    kind: choice(input.kind, kinds, 'tipo'), format: choice(input.format, formats, 'formato'),
    state: choice(input.state, ['RJ','SP'], 'estado'), city: text(input.city, 'município', 120),
    offer: text(input.offer, 'oferta'), cta: text(input.cta, 'CTA'), q: text(input.q, 'busca'),
    company_id: input.company_id ? uuid(input.company_id) : null, review: input.review === 'true'
  };
}

export const active = '(o.expires_at IS NULL OR o.expires_at > now())';

export function sample(org, f, exportOnly = false) {
  const args = [org, f.start, f.end];
  const where = [
    'o.organization_id=$1', 'p.merged_into IS NULL', active,
    "o.observed_at >= ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')",
    "o.observed_at < (($3::date+1)::timestamp AT TIME ZONE 'America/Sao_Paulo')"
  ];
  const add = (expr, value) => {
    if (value === null) return;
    args.push(value);
    where.push(expr.replace('?', '$' + args.length));
  };
  add('p.company_id=?', f.company_id);
  add('p.source=?', f.source);
  for (const key of ['service','state','kind','format']) add(`p.details->>'${key}'=?`, f[key]);
  add("lower(p.details->>'city')=lower(?)", f.city);
  for (const key of ['offer','cta']) add(`strpos(lower(o.payload->>'${key}'),lower(?))>0`, f[key]);
  add("strpos(lower(concat_ws(' ', c.name,o.payload->>'text',o.payload->>'theme',o.payload->>'hook')),lower(?))>0", f.q);
  if (f.review) where.push("((p.details->>'needs_review')::boolean OR c.status='pendente' OR p.details->>'kind'='desconhecido')");
  if (exportOnly) where.push('o.export_allowed');
  return { args, sql: `
    WITH matches AS (
      SELECT o.id observation_id, o.observed_at, o.payload, p.id piece_id, p.source, p.details,
             c.name company, c.status company_status, p.company_id,
             COALESCE(c.details->>'relationship','mercado') relationship,
             (p.details->>'kind'='página comercial' AND COALESCE((
               SELECT (prior.payload->'text',prior.payload->'offer',prior.payload->'cta',prior.payload->'destination')
                   IS DISTINCT FROM (o.payload->'text',o.payload->'offer',o.payload->'cta',o.payload->'destination')
               FROM radar_observation prior
               WHERE prior.organization_id=o.organization_id AND prior.piece_id=o.piece_id
                 AND (prior.observed_at,prior.id)<(o.observed_at,o.id)
                 AND (prior.expires_at IS NULL OR prior.expires_at>now())
                 ${exportOnly ? 'AND prior.export_allowed' : ''}
               ORDER BY prior.observed_at DESC,prior.id DESC LIMIT 1
             ),false)) page_changed
      FROM radar_observation o
      JOIN radar_piece p ON (p.organization_id,p.id)=(o.organization_id,o.piece_id)
      JOIN radar_company c ON (c.organization_id,c.id)=(p.organization_id,p.company_id)
      WHERE ${where.join(' AND ')}
    ), latest AS (
      SELECT DISTINCT ON (piece_id) * FROM matches ORDER BY piece_id,observed_at DESC,observation_id DESC
    )` };
}

export async function dataset(db, org, f, { exportOnly = false, limit = 30, offset = 0 } = {}) {
  const { sql, args } = sample(org, f, exportOnly);
  const { rows: [result] } = await db.query(`${sql}
    SELECT (SELECT count(*)::int FROM matches) captures,
      (SELECT count(*)::int FROM latest) pieces,
      (SELECT count(*)::int FROM latest WHERE details->>'kind'='anúncio identificado') ads,
      (SELECT count(*)::int FROM latest WHERE payload->>'offer' IS NOT NULL) offers,
      (SELECT count(*)::int FROM matches WHERE page_changed) page_changes,
      COALESCE((SELECT jsonb_object_agg(source,n) FROM (SELECT source,count(*) n FROM latest GROUP BY source) s),'{}') coverage,
      COALESCE((SELECT jsonb_object_agg(key,n) FROM (SELECT details->>'format' AS key,count(*) n FROM latest WHERE details->>'format' IS NOT NULL GROUP BY 1) s),'{}') formats,
      COALESCE((SELECT jsonb_object_agg(key,n) FROM (SELECT payload->>'theme' AS key,count(*) n FROM latest WHERE payload->>'theme' IS NOT NULL GROUP BY 1 ORDER BY n DESC,key LIMIT 20) s),'{}') themes,
      COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM (SELECT * FROM latest WHERE payload->>'offer' IS NOT NULL ORDER BY observed_at DESC,observation_id DESC LIMIT 8) e),'[]') offer_evidence,
      COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM (SELECT * FROM matches WHERE page_changed ORDER BY observed_at DESC,observation_id DESC LIMIT 8) e),'[]') change_evidence,
      COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM (SELECT * FROM latest
        WHERE payload->>'theme'=(SELECT payload->>'theme' FROM latest WHERE payload->>'theme' IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC,1 LIMIT 1)
        ORDER BY observed_at DESC,observation_id DESC LIMIT 8) e),'[]') theme_evidence,
      COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY observed_at DESC,observation_id DESC) FROM (
        SELECT * FROM latest ORDER BY observed_at DESC,observation_id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}
      ) page),'[]') records`, [...args, limit, offset]);
  return result;
}

function pageSignature(payload) {
  return JSON.stringify([payload.text, payload.offer, payload.cta, payload.destination]);
}

export async function timeline(db, org, id, before, limit) {
  const { rows } = await db.query(
    `SELECT o.id,o.observed_at,o.payload,o.created_by,o.export_allowed,
          COALESCE((SELECT jsonb_agg(e.id ORDER BY e.id) FROM radar_capture e
            WHERE (e.organization_id,e.observation_id)=(o.organization_id,o.id)),'[]') captures
     FROM radar_observation o WHERE o.organization_id=$1 AND o.piece_id=$2 AND ${active}
       AND ($3::uuid IS NULL OR (o.observed_at,o.id)<(SELECT observed_at,id FROM radar_observation WHERE organization_id=$1 AND piece_id=$2 AND id=$3))
     ORDER BY o.observed_at DESC,o.id DESC LIMIT $4`, [org, id, before, limit + 1]);
  const hasMore = rows.length > limit;
  const observations = rows.slice(0, limit).map((row, index) => ({
    ...row, changed: rows[index + 1] ? pageSignature(row.payload) !== pageSignature(rows[index + 1].payload) : null
  }));
  return { observations, next: hasMore ? observations.at(-1).id : null };
}

export function findings(data, f) {
  const sample = { start: f.start, end: f.end, pieces: data.pieces, captures: data.captures, coverage: data.coverage };
  const limitations = 'Amostra observacional. A cobertura varia por fonte, período e coleta manual. Não indica alcance, desempenho, segmentação ou demanda total.';
  const evidence = record => ({ id: record.observation_id, piece_id: record.piece_id, url: record.payload.url });
  const confidence = 'Limitada à cobertura da amostra e à consistência da classificação manual.';
  const conclusions = [];
  if (data.offer_evidence?.length) conclusions.push({
    fact: `${data.offers} de ${data.pieces} peças distintas têm oferta registrada. Abaixo, exemplos na amostra.`,
    evidence: data.offer_evidence.map(evidence),
    interpretation: 'As ofertas registradas podem servir de referência para revisar como a Aqualife apresenta o escopo do serviço.',
    hypothesis: 'Explicar o que está incluído na manutenção pode facilitar a decisão de solicitar orçamento.',
    confidence,
    action: 'Testar uma mensagem própria que explique a visita técnica e o acompanhamento no Care. Medir pedidos de orçamento qualificados.'
  });
  if (data.change_evidence?.length) conclusions.push({
    fact: `${data.page_changes} observações de página mudaram em relação à sua versão anterior disponível.`,
    evidence: data.change_evidence.map(evidence),
    interpretation: 'O histórico permite revisar alterações no conteúdo, oferta, CTA ou destino.',
    hypothesis: 'Uma página própria com um próximo passo claro pode facilitar pedidos de visita.',
    confidence,
    action: 'Abrir as evidências, conferir o que mudou e testar o CTA habitual contra um pedido de avaliação inicial quando o serviço estiver disponível.'
  });
  if (data.theme_evidence?.length) {
    const theme = data.theme_evidence[0].payload.theme;
    conclusions.push({
      fact: `O tema “${theme}” foi registrado em ${data.themes[theme]} das ${data.pieces} peças distintas.`,
      evidence: data.theme_evidence.map(evidence),
      interpretation: 'A frequência descreve como a amostra foi classificada.',
      hypothesis: 'Uma demonstração técnica sobre esse tema pode explicar o valor da manutenção preventiva.',
      confidence,
      action: 'Produzir conteúdo a partir de um caso autorizado e acompanhar contatos qualificados.'
    });
  }
  return { sample, limitations, conclusions,
    message: conclusions.length ? null : 'Evidência insuficiente. Registre ofertas, temas ou versões de página para gerar achados.' };
}
