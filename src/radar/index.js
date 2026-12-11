import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import {
  candidates, searches, sources, services, classifications, kinds, formats, stages,
  uuid, text, date, choice, url, company, taxonomy, fields, hash, fail
} from './inputs.js';
import { active, audit, lockLibrary, validateCompany, record, filters, dataset, timeline, findings } from './library.js';
import { headers, readCsv, csv, reportLimit, reportRows, sendPdf } from './exports.js';
import { creativeLanguage } from './creative-language.js';

const prefix = '/api/admin/observatorio';
const captureUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2097152, files: 1, fields: 0 } }).single('capture');
const exists = (row, label = 'Registro') => row || fail(`${label} não encontrado.`, 404);

function pageNumber(value) {
  if (value == null) return 0;
  const n = Number(value);
  if (typeof value !== 'string' || !Number.isSafeInteger(n) || n < 0 || n > 10000) fail('Página inválida.');
  return n;
}

function action(input) {
  const status = choice(input.status || 'descoberta', stages, 'status', true);
  const details = {
    ...fields(input, {
      owner: 120, indicator: 200, hypothesis: 1200, problem: 500, audience: 200, message: 1200,
      hook: 450, format: 120, cta: 250, material: 750, effort: 200, budget: 120,
      rationale: 750, result: 750, attribution: 500, result_source: 300, deduplication: 500, city: 120
    }),
    title: text(input.title, 'título', 200, true),
    priority: choice(input.priority, ['alta','média','baixa'], 'prioridade', true),
    service: choice(input.service, services, 'serviço', true),
    state: choice(input.state, ['RJ','SP'], 'estado', true),
    due_on: date(input.due_on, 'prazo'), destination: url(input.destination, 'página de destino'),
    funnel: choice(input.funnel, ['Contato','Lead qualificado','Orçamento','Contrato'], 'etapa do funil')
  };
  if (!details.rationale || !details.hypothesis) fail('Informe hipótese e justificativa da prioridade.');
  if (['aprovado','em execução','concluído'].includes(status) && (!details.owner || !details.indicator)) {
    fail('Informe responsável e indicador para aprovar ou executar o teste.');
  }
  if (details.result && (!details.result_source || !details.attribution || !details.deduplication || !details.funnel)) {
    fail('Para registrar resultado, inclua origem, etapa, atribuição e deduplicação.');
  }
  if (!Array.isArray(input.evidence_ids) || !input.evidence_ids.length || input.evidence_ids.length > 20) {
    fail('Vincule entre 1 e 20 observações ao briefing.');
  }
  return { status, details, evidence: [...new Set(input.evidence_ids.map(uuid))] };
}

export function registrarRadar({ app, query, withTransaction, exigeLogin }) {
  const router = express.Router();
  const db = { query };
  const wrap = fn => async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (error) {
      if (res.headersSent) return next(error);
      if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ erro: error.message });
      if (error.code === '23505') return res.status(409).json({ erro: 'Já existe um registro com essa identidade.' });
      if (error.code === '42P01') return res.status(503).json({ erro: 'Schema do Radar pendente de migração.' });
      console.error('[radar]', error.code || error.name);
      res.status(500).json({ erro: 'Falha interna do Radar.' });
    }
  };
  router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
  router.use(exigeLogin, wrap(async (req, res, next) => {
    const { id, organization_id: org, role } = req.usuario;
    const granted = role === 'gestor' && org && (await query(
      'SELECT 1 FROM radar_access WHERE organization_id=$1 AND user_id=$2', [org,id])).rowCount > 0;
    if (!org || (role !== 'admin' && !granted)) return res.status(403).json({ erro: 'Acesso restrito ao Aqualife Radar.' });
    req.radar = { org, actor: id };
    next();
  }));
  app.use(prefix, router);

  router.get('/config', wrap(async (req, res) => {
    const { org } = req.radar;
    const stored = (await query('SELECT source,retention_days,paused FROM radar_source_setting WHERE organization_id=$1', [org])).rows;
    res.json({ services, classifications, kinds, formats, stages, candidates, searches, can_grant: req.usuario.role === 'admin',
      sources: Object.entries(sources).map(([id, [name, mode, link, notes]]) => {
        const setting = stored.find(item => item.source === id);
        return { id, name, mode: setting?.paused ? 'pausado' : mode, link, notes, retention_days: setting?.retention_days ?? null };
      }) });
  }));

  router.put('/sources/:id', wrap(async (req, res) => {
    const { org, actor } = req.radar;
    if (req.usuario.role !== 'admin') fail('Configuração restrita ao administrador.', 403);
    const source = choice(req.params.id, Object.keys(sources), 'fonte', true);
    const { retention_days: keep, paused } = req.body;
    if ((keep !== null && (!Number.isInteger(keep) || keep < 1 || keep > 3650)) || typeof paused !== 'boolean') {
      fail('Informe retenção entre 1 e 3650 dias ou deixe em branco, e indique se a fonte está pausada.');
    }
    await withTransaction(async client => {
      await lockLibrary(client, org);
      await client.query(`INSERT INTO radar_source_setting VALUES ($1,$2,$3,$4)
        ON CONFLICT (organization_id,source) DO UPDATE SET retention_days=$3,paused=$4`, [org, source, keep, paused]);
      if (keep !== null) await client.query(
        `UPDATE radar_observation o SET expires_at=LEAST(o.expires_at,o.observed_at+make_interval(days=>$3))
         FROM radar_piece p WHERE (o.organization_id,o.piece_id)=(p.organization_id,p.id)
           AND o.organization_id=$1 AND p.source=$2`, [org,source,keep]);
      await audit(client, org, actor, org, 'configuração de fonte');
    });
    res.json({ ok: true });
  }));

  router.get('/access', wrap(async (req, res) => {
    if (req.usuario.role !== 'admin') fail('Configuração restrita ao administrador.', 403);
    res.json((await query(`SELECT u.id,u.name,(a.user_id IS NOT NULL) granted FROM app_user u
      LEFT JOIN radar_access a ON (u.organization_id,u.id)=(a.organization_id,a.user_id)
      WHERE u.organization_id=$1 AND u.ativo AND u.role='gestor' ORDER BY u.name LIMIT 100`, [req.radar.org])).rows);
  }));

  router.put('/access/:id', wrap(async (req, res) => {
    if (req.usuario.role !== 'admin') fail('Configuração restrita ao administrador.', 403);
    const { org, actor } = req.radar;
    const user = uuid(req.params.id);
    const granted = req.body.granted;
    if (typeof granted !== 'boolean') fail('Informe a permissão.');
    await withTransaction(async client => {
      if (granted) {
        const result = await client.query(`INSERT INTO radar_access (organization_id,user_id)
          SELECT $1,id FROM app_user WHERE organization_id=$1 AND role='gestor' AND ativo AND id=$2
          ON CONFLICT (organization_id,user_id) DO UPDATE SET user_id=EXCLUDED.user_id RETURNING user_id`, [org,user]);
        exists(result.rows[0], 'Gestor ativo');
      } else await client.query('DELETE FROM radar_access WHERE organization_id=$1 AND user_id=$2', [org,user]);
      await audit(client, org, actor, user, granted ? 'acesso concedido' : 'acesso revogado');
    });
    res.json({ ok: true });
  }));

  router.get('/companies', wrap(async (req, res) => {
    const page = pageNumber(req.query.page);
    const needle = text(req.query.q, 'empresa') || '';
    res.json((await query(`SELECT id,name,status,details FROM radar_company WHERE organization_id=$1
      AND strpos(lower(concat_ws(' ',name,details->>'aliases')),lower($2))>0
      ORDER BY name,id LIMIT 101 OFFSET $3`, [req.radar.org, needle, page * 100])).rows);
  }));

  router.get('/companies/:id', wrap(async (req, res) => {
    const id = uuid(req.params.id);
    const { org } = req.radar;
    const item = exists((await query('SELECT id,name,status,details FROM radar_company WHERE organization_id=$1 AND id=$2', [org,id])).rows[0], 'Empresa');
    const { rows: channels } = await query('SELECT id,source,url,verified,evidence_url FROM radar_channel WHERE organization_id=$1 AND company_id=$2 ORDER BY source,url LIMIT 100', [org,id]);
    res.json({ ...item, channels });
  }));

  const saveCompany = wrap(async (req, res) => {
    const { name, status, details } = company(req.body);
    const { org, actor } = req.radar;
    const id = req.params.id ? uuid(req.params.id) : null;
    const result = await withTransaction(async client => {
      await lockLibrary(client, org);
      const { rows } = id
        ? await client.query("UPDATE radar_company SET name=$2,status=$3,details=jsonb_strip_nulls(jsonb_build_object('relationship',details->'relationship')) || $4::jsonb WHERE organization_id=$1 AND id=$5 RETURNING id", [org,name,status,details,id])
        : await client.query('INSERT INTO radar_company (organization_id,name,status,details) VALUES ($1,$2,$3,$4) RETURNING id', [org,name,status,details]);
      const row = exists(rows[0], 'Empresa');
      await audit(client, org, actor, row.id, id ? 'cadastro atualizado' : 'cadastro criado');
      return row;
    });
    res.status(id ? 200 : 201).json(result);
  });
  router.post('/companies', saveCompany);
  router.put('/companies/:id', saveCompany);

  const saveChannel = wrap(async (req, res) => {
    const { org, actor } = req.radar;
    const companyId = uuid(req.params.id);
    const id = req.params.channel ? uuid(req.params.channel) : null;
    const source = choice(req.body.source, Object.keys(sources), 'fonte', true);
    const link = url(req.body.url, 'canal', true);
    const verified = req.body.verified === true;
    const evidence = url(req.body.evidence_url, 'evidência do canal', verified);
    const row = await withTransaction(async client => {
      await lockLibrary(client, org);
      await validateCompany(client, org, companyId);
      const args = [org,companyId,source,link,verified,evidence];
      const result = id
        ? await client.query(`UPDATE radar_channel SET source=$3,url=$4,verified=$5,evidence_url=$6
          WHERE organization_id=$1 AND company_id=$2 AND id=$7 RETURNING id`, [...args,id])
        : await client.query(`INSERT INTO radar_channel (organization_id,company_id,source,url,verified,evidence_url)
          VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, args);
      const channel = exists(result.rows[0], 'Canal');
      await audit(client, org, actor, companyId, 'canal atualizado');
      return channel;
    });
    res.status(id ? 200 : 201).json(row);
  });
  router.post('/companies/:id/channels', saveChannel);
  router.put('/companies/:id/channels/:channel', saveChannel);
  router.delete('/companies/:id/channels/:channel', wrap(async (req, res) => {
    const { org, actor } = req.radar;
    const id = uuid(req.params.id);
    await withTransaction(async client => {
      exists((await client.query('DELETE FROM radar_channel WHERE organization_id=$1 AND company_id=$2 AND id=$3 RETURNING id',
        [org,id,uuid(req.params.channel)])).rows[0], 'Canal');
      await audit(client, org, actor, id, 'canal removido');
    });
    res.sendStatus(204);
  }));

  router.get('/pieces', wrap(async (req, res) => {
    const filter = filters(req.query);
    const page = pageNumber(req.query.page);
    const data = await dataset(db, req.radar.org, filter, { offset: page * 30 });
    res.json({ ...data, filter, page });
  }));
  router.post('/pieces', wrap(async (req, res) => {
    const { org, actor } = req.radar;
    const result = await withTransaction(async client => {
      await lockLibrary(client, org);
      return record(client, org, actor, req.body);
    });
    res.status(result.duplicate ? 200 : 201).json(result);
  }));
  router.get('/pieces/:id', wrap(async (req, res) => {
    const id = uuid(req.params.id);
    const { org } = req.radar;
    const before = req.query.before ? uuid(req.query.before) : null;
    const piece = exists((await query(`SELECT p.id,p.company_id,p.source,p.details,p.merged_into,c.name company
      FROM radar_piece p JOIN radar_company c ON (p.organization_id,p.company_id)=(c.organization_id,c.id)
      WHERE p.organization_id=$1 AND p.id=$2`, [org,id])).rows[0], 'Peça');
    const stats = (await query(`SELECT min(observed_at) first_seen,max(observed_at) last_seen,count(*)::int count
      FROM radar_observation o WHERE organization_id=$1 AND piece_id=$2 AND ${active}`, [org,id])).rows[0];
    res.json({ ...piece, ...stats, ...(await timeline(db, org, id, before, 25)) });
  }));

  router.put('/pieces/:id', wrap(async (req, res) => {
    const { org, actor } = req.radar;
    const id = uuid(req.params.id);
    const details = taxonomy(req.body);
    await withTransaction(async client => {
      await lockLibrary(client, org);
      exists((await client.query('UPDATE radar_piece SET details=$3 WHERE organization_id=$1 AND id=$2 AND merged_into IS NULL RETURNING id',
        [org,id,details])).rows[0], 'Peça ativa');
      await audit(client, org, actor, id, 'classificação alterada');
    });
    res.json({ ok: true });
  }));

  router.post('/pieces/:id/merge', wrap(async (req, res) => {
    const { org, actor } = req.radar;
    const id = uuid(req.params.id);
    const target = uuid(req.body.target_id);
    if (id === target) fail('Escolha outra peça.');
    await withTransaction(async client => {
      await lockLibrary(client, org);
      const { rows } = await client.query(`SELECT id,company_id,source FROM radar_piece
        WHERE organization_id=$1 AND id=ANY($2) AND merged_into IS NULL`, [org,[id,target]]);
      if (rows.length !== 2) fail('Peça ativa não encontrada.', 404);
      if (rows[0].company_id !== rows[1].company_id || rows[0].source !== rows[1].source) {
        fail('As peças devem ter a mesma empresa e fonte.', 409);
      }
      await client.query('UPDATE radar_identity SET piece_id=$3 WHERE organization_id=$1 AND piece_id=$2', [org,id,target]);
      await client.query('UPDATE radar_observation SET piece_id=$3 WHERE organization_id=$1 AND piece_id=$2', [org,id,target]);
      await client.query('UPDATE radar_piece SET merged_into=$3 WHERE organization_id=$1 AND (id=$2 OR merged_into=$2)', [org,id,target]);
      await audit(client, org, actor, id, 'mesclada');
      await audit(client, org, actor, target, 'recebeu mesclagem');
    });
    res.json({ id: target });
  }));

  router.get('/audit/:id', wrap(async (req, res) => {
    const offset = pageNumber(req.query.page) * 100;
    res.json((await query(`SELECT operation,actor_id,occurred_at FROM radar_audit WHERE organization_id=$1 AND entity_id=$2
      ORDER BY id DESC LIMIT 100 OFFSET $3`, [req.radar.org,uuid(req.params.id),offset])).rows);
  }));

  router.get('/observations/:id', wrap(async (req, res) => {
    res.json(exists((await query(`SELECT o.id,o.piece_id,o.observed_at,o.payload,p.source,c.name company FROM radar_observation o
      JOIN radar_piece p ON (p.organization_id,p.id)=(o.organization_id,o.piece_id)
      JOIN radar_company c ON (c.organization_id,c.id)=(p.organization_id,p.company_id)
      WHERE o.organization_id=$1 AND o.id=$2 AND ${active}`, [req.radar.org,uuid(req.params.id)])).rows[0], 'Observação'));
  }));

  router.delete('/observations/:id', wrap(async (req, res) => {
    if (req.usuario.role !== 'admin') fail('Exclusão restrita ao administrador.', 403);
    const { org, actor } = req.radar;
    await withTransaction(async client => {
      await lockLibrary(client, org);
      const result = await client.query('DELETE FROM radar_observation WHERE organization_id=$1 AND id=$2 RETURNING piece_id',
        [org,uuid(req.params.id)]);
      await audit(client, org, actor, exists(result.rows[0], 'Observação').piece_id, 'observação excluída');
    });
    res.sendStatus(204);
  }));

  router.post('/observations/:id/captures', (req, res, next) => {
    if (req.get('X-Radar-Capture-Authorized') !== 'true') return res.status(400).json({ erro:'Confirme a autorização de armazenamento.' });
    captureUpload(req, res, error => error ? res.status(400).json({ erro:'Envie apenas uma captura de até 2 MiB.' }) : next());
  }, wrap(async (req, res) => {
    const id = uuid(req.params.id);
    const { org, actor } = req.radar;
    if (!req.file) fail('Selecione uma imagem autorizada.');
    const options = { limitInputPixels: 12000000, failOn: 'warning' };
    let buffer;
    try {
      const image = sharp(req.file.buffer, options);
      const { format, pages } = await image.metadata();
      if (!['jpeg','png','webp'].includes(format) || (pages ?? 1) !== 1) fail('Formato inválido.');
      buffer = await image.rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    } catch { fail('Use PNG, JPEG ou WebP estático de até 12 megapixels.'); }
    if (buffer.length > 2097152) fail('Captura muito grande.');
    const digest = hash(buffer);
    const capture = await withTransaction(async client => {
      const data = await client.query(`SELECT piece_id FROM radar_observation o WHERE organization_id=$1 AND id=$2
          AND ${active} FOR UPDATE`, [org,id]);
      const row = exists(data.rows[0], 'Observação');
      const prior = (await client.query('SELECT id,sha256 FROM radar_capture WHERE organization_id=$1 AND observation_id=$2 LIMIT 10', [org,id])).rows;
      const existing = prior.find(item => item.sha256 === digest);
      if (existing) return existing;
      if (prior.length >= 10) fail('Limite de 10 capturas por observação.', 409);
      const inserted = await client.query('INSERT INTO radar_capture (organization_id,observation_id,sha256,content) VALUES ($1,$2,$3,$4) RETURNING id',
        [org,id,digest,buffer]);
      await audit(client, org, actor, row.piece_id, 'captura anexada');
      return inserted.rows[0];
    });
    res.status(201).json({ id: capture.id });
  }));
  router.get('/captures/:id', wrap(async (req, res) => {
    const capture = exists((await query(`SELECT e.content FROM radar_capture e JOIN radar_observation o
      ON (e.organization_id,e.observation_id)=(o.organization_id,o.id)
      WHERE e.organization_id=$1 AND e.id=$2 AND ${active}`, [req.radar.org,uuid(req.params.id)])).rows[0], 'Captura');
    res.type('image/jpeg').attachment('aqualife-radar-evidencia.jpg').send(capture.content);
  }));

  router.get('/csv/template', (_req,res) => res.type('text/csv').attachment('radar-modelo.csv').send(csv([headers])));
  router.post('/csv', wrap(async (req,res) => {
    const { org, actor } = req.radar;
    const parsed = readCsv(req.body.content);
    const preview = req.body.commit !== true;
    const result = await withTransaction(async client => {
      await lockLibrary(client, org);
      if (preview) await client.query('SAVEPOINT preview');
      const results = [];
      for (const row of parsed) {
        await client.query('SAVEPOINT import_row');
        try {
          if (row.invalid) fail('Número de colunas diferente do cabeçalho.');
          const item = await record(client, org, actor, row.input);
          results.push({ line: row.line, status: item.duplicate ? 'duplicado' : item.created ? 'nova peça' : 'nova observação' });
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT import_row');
          if (!error.status) throw error;
          results.push({ line: row.line, status: 'erro', error: error.message });
        }
        await client.query('RELEASE SAVEPOINT import_row');
      }
      if (preview) await client.query('ROLLBACK TO SAVEPOINT preview');
      return results;
    });
    res.json({ preview, rows: result });
  }));

  router.get('/alerts', wrap(async (req,res) => {
    const result = await query(`SELECT a.observation_id,a.kind,o.observed_at,c.name company
      FROM radar_alert a JOIN radar_observation o ON (a.organization_id,a.observation_id)=(o.organization_id,o.id)
      JOIN radar_piece p ON (o.organization_id,o.piece_id)=(p.organization_id,p.id)
      JOIN radar_company c ON (p.organization_id,p.company_id)=(c.organization_id,c.id)
      WHERE a.organization_id=$1 AND a.muted_at IS NULL AND ${active}
      ORDER BY o.observed_at DESC,a.kind LIMIT 20`,[req.radar.org]);
    res.json(result.rows);
  }));

  router.put('/alerts/:id', wrap(async (req,res) => {
    const kind = choice(req.body.kind,['nova oferta','novo anúncio','página alterada'],'tipo de alerta',true);
    const row = await query('UPDATE radar_alert SET muted_at=now() WHERE organization_id=$1 AND observation_id=$2 AND kind=$3 RETURNING kind',
      [req.radar.org,uuid(req.params.id),kind]);
    exists(row.rows[0],'Alerta');
    res.sendStatus(204);
  }));

  router.get('/weeks', wrap(async (req,res) => {
    const result = await query(`SELECT week_start::text AS start,week_end::text AS end FROM radar_week
      WHERE organization_id=$1 ORDER BY week_start DESC LIMIT 12`,[req.radar.org]);
    res.json(result.rows);
  }));

  router.get('/jobs', wrap(async (req,res) => {
    const result = await query("SELECT last_attempt,last_success,failures FROM radar_job_state WHERE name='radar:manutencao'");
    res.json({ enabled:process.env.RADAR_JOBS_ENABLED === 'true', last:result.rows[0] || null });
  }));

  router.get('/analysis', wrap(async (req, res) => {
    const f = filters(req.query);
    res.json(findings(await dataset(db,req.radar.org,f,{limit:100}),f));
  }));
  router.get('/creative-language', wrap(async (req,res) => {
    const { company_id:marketCompany, ...filter } = filters(req.query);
    const placement = choice(req.query.placement,['publicacao','organico','anuncio','pagina'],'tipo de distribuição') || 'publicacao';
    const expression = text(req.query.expression,'expressão',250);
    res.json(await creativeLanguage(db, req.radar.org, { ...filter, company_id:null }, { marketCompany, placement, expression }));
  }));

  router.post('/compare', wrap(async (req,res) => {
    const { groups } = req.body;
    if (!Array.isArray(groups) || groups.length < 2 || groups.length > 4) fail('Compare de 2 a 4 grupos.');
    const common = filters(req.body.filter || {});
    if (!common.service || !common.state) fail('Selecione serviço e estado para comparar.');
    const selections = groups.map(group => filters({ ...common, review: String(common.review), ...fields(group || {}, {
      company_id: 36,start: 10,end: 10
    }) }));
    const days = ({start,end}) => Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
    if (new Set(selections.map(days)).size !== 1) fail('Use períodos com a mesma duração em dias.');
    const result = await Promise.all(selections.map(async filter => ({
      filter, data: await dataset(db,req.radar.org,filter,{limit:10})
    })));
    res.json({ groups:result, limitations: 'Compare a duração, a cobertura e o tamanho da amostra. Diferenças podem decorrer da coleta.' });
  }));

  router.get('/report/:format', wrap(async (req,res) => {
    const format = choice(req.params.format,['pdf','csv'],'formato',true);
    const f = filters(req.query);
    const data = await dataset(db,req.radar.org,f,{exportOnly:true,limit:reportLimit});
    if (data.pieces > reportLimit) fail('Reduza o período ou adicione filtros para exportar até 1000 peças.');
    const report = reportRows(data,f,findings(data,f).limitations);
    if (format === 'pdf') return sendPdf(res,report);
    res.type('text/csv').attachment('aqualife-radar.csv').send(csv([
      ...report.context, [],
      ['Empresa','Fonte','Observada em','Serviço','Estado','Município','Tipo','Oferta','CTA','ID da observação','URL'], ...report.items
    ]));
  }));

  router.get('/actions', wrap(async (req,res) => {
    const page = pageNumber(req.query.page);
    const rows = (await query(`SELECT a.id,a.status,a.details,a.updated_at,
      COALESCE((SELECT jsonb_agg(e.observation_id ORDER BY e.observation_id) FROM radar_action_evidence e
        JOIN radar_observation o ON (e.organization_id,e.observation_id)=(o.organization_id,o.id)
        WHERE (e.organization_id,e.action_id)=(a.organization_id,a.id) AND ${active}),'[]') evidence_ids
      FROM radar_action a WHERE organization_id=$1
      ORDER BY CASE details->>'priority' WHEN 'alta' THEN 1 WHEN 'média' THEN 2 ELSE 3 END, updated_at DESC,id
      LIMIT 30 OFFSET $2`, [req.radar.org,page*30])).rows;
    res.json(rows);
  }));

  const saveAction = wrap(async (req,res) => {
    const { org, actor } = req.radar;
    const id = req.params.id ? uuid(req.params.id) : null;
    const { status, details, evidence } = action(req.body);
    const result = await withTransaction(async client => {
      const count = (await client.query(`SELECT id FROM radar_observation o WHERE organization_id=$1 AND id=ANY($2)
        AND ${active} ORDER BY id FOR KEY SHARE`,[org,evidence])).rowCount;
      if (count !== evidence.length) fail('Uma evidência não está disponível nesta organização.',404);
      const row = id
        ? exists((await client.query('UPDATE radar_action SET status=$2,details=$3,updated_at=now() WHERE organization_id=$1 AND id=$4 RETURNING id',
          [org,status,details,id])).rows[0],'Oportunidade')
        : (await client.query('INSERT INTO radar_action (organization_id,status,details) VALUES ($1,$2,$3) RETURNING id',[org,status,details])).rows[0];
      await client.query('DELETE FROM radar_action_evidence WHERE organization_id=$1 AND action_id=$2',[org,row.id]);
      await client.query('INSERT INTO radar_action_evidence SELECT $1,$2,unnest($3::uuid[])',[org,row.id,evidence]);
      await audit(client,org,actor,row.id,'oportunidade atualizada');
      return row;
    });
    res.status(id ? 200 : 201).json(result);
  });
  router.post('/actions',saveAction);
  router.put('/actions/:id',saveAction);
  router.use((_req,res) => res.status(404).json({erro:'Rota do Radar não encontrada.'}));
}
