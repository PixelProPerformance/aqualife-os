import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import pg from 'pg';
import sharp from 'sharp';

const url = process.env.RADAR_TEST_DATABASE_URL || process.env.PG_TEST_URL;
const prefix = '/api/admin/observatorio';

test('Radar: permissões reais, deduplicação, CSV, evidências privadas, experimento e relatórios', {skip:!url}, async () => {
  const target = new URL(url);
  assert.ok(['localhost','127.0.0.1'].includes(target.hostname), 'Execute em PostgreSQL de teste local.');
  const schema = 'radar_test_' + randomUUID().replaceAll('-','');
  const root = new pg.Client({connectionString:url});
  await root.connect();
  let server;
  try {
    await root.query(`CREATE SCHEMA ${schema}; SET search_path=${schema},public;
      CREATE TABLE organization (id uuid PRIMARY KEY);
      CREATE TABLE app_user (id uuid PRIMARY KEY, name text, email text, role text, organization_id uuid, ativo boolean);
      CREATE TABLE revoked_token (jti text PRIMARY KEY,expires_at timestamptz)`);
    for (const name of ['0001_radar.sql','0002_operations.sql']) {
      const sql = await readFile(new URL('../migrations/radar/' + name,import.meta.url),'utf8');
      await root.query(sql);
      await root.query(sql);
    }
    const org = randomUUID();
    const otherOrg = randomUUID();
    await root.query('INSERT INTO organization VALUES ($1),($2)', [org,otherOrg]);
    const roles = {};
    for (const [key,role,tenant] of [['admin','admin',org],['other','admin',otherOrg],['gestor','gestor',org],['client','cliente',org],['tech','tecnico',org],['seller','lojista',org]]) {
      roles[key] = randomUUID();
      await root.query('INSERT INTO app_user VALUES ($1,$2,$3,$4,$5,true)', [roles[key],key,key+'@tests.invalid',role,tenant]);
    }
    target.searchParams.set('options',`-c search_path=${schema},public`);
    process.env.DATABASE_URL = target.href;
    const { gerarToken } = await import('../src/auth.js');
    const { app } = await import('../src/server.js');
    const { maintainRadar } = await import('../src/radar/jobs.js');
    const { query, withTransaction } = await import('../src/db.js');
    server = app.listen(0,'127.0.0.1');
    await once(server,'listening');
    const tokens = Object.fromEntries(Object.entries(roles).map(([key,id])=>[key,gerarToken({id})]));
    async function call(path,{actor='admin',status=200,method='GET',json,form,attested=false}={}) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${prefix}${path}`, {
        method,
        headers: { ...(actor ? {authorization:'Bearer '+tokens[actor]} : {}),
          ...(json ? {'content-type':'application/json'} : {}), ...(attested ? {'x-radar-capture-authorized':'true'} : {}) },
        body:json ? JSON.stringify(json) : form
      });
      assert.equal(response.status,status,`${method} ${path}: ${await response.clone().text()}`);
      if (status === 204) return;
      if (response.headers.get('content-type')?.startsWith('application/json')) return response.json();
      return response;
    }
    await call('/config',{actor:null,status:401});
    for (const actor of ['gestor','client','tech','seller']) await call('/config',{actor,status:403});
    await call('/access/' + roles.client,{method:'PUT',json:{granted:true},status:404});
    await call('/access/' + roles.gestor,{method:'PUT',json:{granted:true}});
    await call('/config',{actor:'gestor'});
    await call('/access/' + roles.gestor,{method:'PUT',json:{granted:false}});
    await call('/config',{actor:'gestor',status:403});

    const service = 'Manutenção de lago ornamental ou de carpas';
    const company = await call('/companies',{method:'POST',status:201,json:{name:'Fixture de integração'}});
    const companyDetail = await call('/companies/' + company.id);
    assert.equal(companyDetail.status,'pendente');
    await call('/companies/' + company.id,{actor:'other',status:404});
    await call('/companies/' + company.id + '/channels',{method:'POST',status:201,json:{
      source:'site',url:'https://www.iana.org/domains/reserved',verified:false
    }});

    const moment = offset => new Date(Date.now()-offset*60000).toISOString();
    const base = {company_id:company.id,source:'site',url:'https://www.iana.org/domains/reserved',
      observed_at:moment(40),text:'Fixture privada',kind:'página comercial',state:'RJ',city:'Rio de Janeiro',
      offer:'=HYPERLINK("fixture")',cta:'Orçamento',service, export_allowed:true};
    const first = await call('/pieces',{method:'POST',status:201,json:base});
    const duplicate = await call('/pieces',{method:'POST',json:base});
    assert.equal(duplicate.duplicate,true);
    const next = await call('/pieces',{method:'POST',status:201,json:{
      ...base,url:base.url+'?utm_medium=ref',observed_at:moment(20),text:'Segunda versão reservada',offer:'Oferta privada',export_allowed:false
    }});
    assert.equal(first.piece_id,next.piece_id);
    await call('/pieces',{method:'POST',actor:'other',json:base,status:404});
    await call('/observations/' + next.observation_id,{actor:'other',status:404});

    const pieces = await call('/pieces?state=RJ&' + new URLSearchParams({service,cta:'orçamento'}));
    assert.equal(pieces.pieces,1);
    assert.equal(pieces.captures,2);
    assert.equal(pieces.page_changes,1);
    assert.equal(pieces.records[0].details.format,null);
    const detail = await call('/pieces/' + first.piece_id);
    assert.equal(detail.observations[0].changed,true);
    const found = await call('/analysis');
    assert.ok(found.conclusions.some(item=>item.evidence.some(e=>e.id === next.observation_id)));
    await call('/compare',{method:'POST',json:{filter:{state:'RJ',service},groups:[{company_id:company.id},{}]}});

    const upload = image => { const form = new FormData(); form.set('capture',new Blob([image]),'foto.png'); return form; };
    const image = await sharp({create:{width:4,height:4,channels:3,background:'white'}}).png().toBuffer();
    const capturesRoute = '/observations/' + first.observation_id + '/captures';
    await call(capturesRoute,{method:'POST',form:upload(image),status:400});
    await call(capturesRoute,{method:'POST',form:upload('arquivo inválido'),attested:true,status:400});
    const capture = await call(capturesRoute,{method:'POST',form:upload(image),attested:true,status:201});
    await call('/captures/' + capture.id,{actor:'other',status:404});
    const jpeg = await call('/captures/' + capture.id);
    assert.match(jpeg.headers.get('content-type'),/^image\/jpeg/);
    assert.match(jpeg.headers.get('cache-control'),/no-store/);

    const observed = moment(4);
    const file = [
      'company_id,source,url,observed_at,text',
      `${company.id},site,https://www.iana.org/about,${observed},CSV autorizado`,
      `${company.id},site,https://www.iana.org/about,${observed},CSV autorizado`,
      'sem identificador,site,url,tempo,texto'
    ].join('\n');
    const preview = await call('/csv',{method:'POST',json:{content:file}});
    assert.deepEqual(preview.rows.map(row=>row.status),['nova peça','duplicado','erro']);
    assert.equal((await call('/pieces')).pieces,1);
    const imported = await call('/csv',{method:'POST',json:{content:file,commit:true}});
    assert.deepEqual(imported.rows.map(row=>row.status),['nova peça','duplicado','erro']);
    const match = await call('/pieces?q=CSV');
    await call('/pieces/' + match.records[0].piece_id + '/merge',{method:'POST',json:{target_id:first.piece_id}});
    assert.equal((await call('/pieces')).pieces,1);

    const brief = {title:'Teste interno',status:'aprovado',priority:'alta',rationale:'Oferta visível e esforço baixo.',
      hypothesis:'Escopo explícito aumenta pedidos qualificados.',state:'RJ',service,owner:'Marketing',
      indicator:'Orçamentos',evidence_ids:[first.observation_id]};
    await call('/actions',{method:'POST',actor:'other',json:brief,status:404});
    await call('/actions',{method:'POST',json:{...brief,owner:null},status:400});
    const action = await call('/actions',{method:'POST',json:brief,status:201});
    await call('/actions/' + action.id,{method:'PUT',json:{...brief,status:'em execução'}});
    assert.equal((await call('/actions'))[0].status,'em execução');
    const report = await (await call('/report/csv')).text();
    assert.match(report,/'=HYPERLINK/);
    assert.doesNotMatch(report,/Oferta privada|Fixture privada/);
    const pdf = Buffer.from(await (await call('/report/pdf')).arrayBuffer());
    assert.equal(pdf.subarray(0,4).toString(),'%PDF');

    const alerts = await call('/alerts');
    const pageAlert = alerts.find(row=>row.kind === 'página alterada');
    assert.equal(pageAlert.observation_id,next.observation_id);
    await call('/alerts/' + pageAlert.observation_id,{method:'PUT',json:{kind:pageAlert.kind},status:204});
    assert.ok(!(await call('/alerts')).some(row=>row.kind === 'página alterada'));
    await root.query("UPDATE radar_observation SET expires_at=now()-interval '1 minute' WHERE id=$1",[first.observation_id]);
    await call('/captures/' + capture.id,{status:404});
    await maintainRadar(query,withTransaction);
    await maintainRadar(query,withTransaction);
    assert.equal((await call('/weeks')).length,1);
    assert.deepEqual((await call('/actions'))[0].evidence_ids,[]);
    assert.equal((await root.query('SELECT count(*)::int n FROM radar_capture')).rows[0].n,0);
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await root.end();
  }
});

test('Radar routes are mounted before the API fallback and require authentication', async () => {
  const { app } = await import('../src/server.js');
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ['/config','/report/pdf','/captures/' + randomUUID(),'/weeks']) {
      const response = await fetch(base + prefix + path);
      assert.equal(response.status,401);
    }
    const response = await fetch(base + '/observatorio.html');
    assert.equal(response.status,200);
    assert.match(await response.text(), /Aqualife Radar/);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
