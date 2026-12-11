const prefix = '/api/admin/observatorio';
const token = localStorage.getItem('aqualife_token');
const view = document.querySelector('#view');
const status = document.querySelector('#status');
const nav = document.querySelector('#navigation');
const dialog = document.querySelector('#editor');
const dialogContent = document.querySelector('#editor-content');
const sections = {
  overview: 'Visão geral', companies: 'Empresas', library: 'Biblioteca', compare: 'Comparador', creative: 'Linguagem criativa',
  actions: 'Oportunidades', reports: 'Relatórios', sources: 'Fontes e revisão'
};
const ui = { section: 'overview', filter: {}, creativeFilter: {}, listStyle: 'cards', company: null };
const unavailable = 'Não disponível';
let config;

function tagged(tag, value, className) {
  const el = document.createElement(tag);
  if (value != null) el.textContent = value;
  if (className) el.className = className;
  return el;
}
const panel = (...children) => {
  const el = tagged('section', null, 'panel');
  el.append(...children);
  return el;
};
function group(className, ...children) {
  const el = tagged('div', null, className);
  el.append(...children);
  return el;
}
function message(value, error = false) {
  status.textContent = value;
  status.classList.toggle('error', error);
}
function button(label, onClick, primary = false) {
  const el = tagged('button', label, primary ? 'primary' : '');
  el.type = 'button';
  el.addEventListener('click', async () => {
    const localOutput = el.closest('dialog') ? dialogContent.querySelector(':scope > [data-error]') : null;
    el.disabled = true;
    try {
      if (localOutput) localOutput.textContent = '';
      else message('');
      await onClick();
    } catch (error) {
      if (localOutput) localOutput.textContent = error.message;
      else message(error.message, true);
    } finally { el.disabled = false; }
  });
  return el;
}
function link(label, href) {
  const el = tagged('a', label);
  el.href = href;
  el.target = '_blank';
  el.rel = 'noopener noreferrer';
  return el;
}
function pairs(values) {
  const list = tagged('dl');
  for (const [label, value] of values) {
    const cell = tagged('dd');
    cell.append(value ?? unavailable);
    list.append(tagged('dt', label), cell);
  }
  return list;
}
const DateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });
const LocalInput = new Intl.DateTimeFormat('sv-SE', {
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'America/Sao_Paulo'
});
const when = value => value ? DateTime.format(new Date(value)) : unavailable;
const localInput = value => LocalInput.format(new Date(value)).replace(' ', 'T');
const calendar = value => value ? value.split('-').reverse().join('/') : unavailable;
const sampleSize = ({pieces,captures}) =>
  `${pieces} ${pieces === 1 ? 'peça' : 'peças'} · ${captures} ${captures === 1 ? 'observação' : 'observações'}`;
const sourceName = id => config.sources.find(source => source.id === id)?.name || id;
const sourceOptions = () => config.sources.map(({id,name}) => [id,name]);
const stateOptions = ['RJ', 'SP'];
const priorities = ['alta','média','baixa'];
const qs = object => new URLSearchParams(Object.entries(object).filter(([,value]) => value != null && value !== '')).toString();

async function request(path, options = {}) {
  const response = await fetch(prefix + path, {
    method: options.method || 'GET',
    headers: { Authorization: 'Bearer ' + token, ...(options.json ? {'Content-Type':'application/json'} : {}),
      ...(options.attested ? {'X-Radar-Capture-Authorized':'true'} : {}) },
    body: options.json ? JSON.stringify(options.json) : options.form
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.erro || 'Falha ao acessar o Radar.');
  }
  if (options.download) {
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const download = document.createElement('a');
    download.href = url;
    download.download = options.download;
    download.click();
    setTimeout(() => URL.revokeObjectURL(url),60000);
    return;
  }
  if (response.status !== 204) return response.json();
}

function field(form, key, label, value, options = {}) {
  const wrapper = tagged('label', null, options.wide ? 'full' : '');
  const caption = tagged('span', label);
  let control;
  if (options.choices) {
    control = tagged('select');
    const blank = tagged('option', options.empty || 'Selecionar');
    blank.value = '';
    control.append(blank);
    for (const item of options.choices) {
      const [id, name] = Array.isArray(item) ? item : [item,item];
      const option = tagged('option', name);
      option.value = id;
      control.append(option);
    }
  } else if (options.long) control = tagged('textarea');
  else {
    control = tagged('input');
    control.type = options.type || 'text';
  }
  control.name = key;
  if (options.list) control.setAttribute('list', options.list);
  if (control.type === 'checkbox') {
    wrapper.classList.add('check');
    control.checked = Boolean(value);
    wrapper.append(control, caption);
  } else {
    control.value = value ?? '';
    if (options.required) control.required = true;
    wrapper.append(caption, control);
  }
  form.append(wrapper);
  return control;
}

const formValues = form => Object.fromEntries(new FormData(form));
function submit(form, label, handler, errorOutput = status) {
  const save = tagged('button', label, 'primary');
  save.type = 'submit';
  form.append(group('full row', save));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    errorOutput.textContent = '';
    try { await handler(formValues(form)); }
    catch (error) {
      errorOutput.textContent = error.message;
      errorOutput.classList.add('error');
    } finally { save.disabled = false; }
  });
  return form;
}

function editor(title, ...children) {
  document.querySelector('#editor-title').textContent = title;
  const feedback = tagged('p', '', 'error');
  feedback.dataset.error = '';
  feedback.setAttribute('role','alert');
  dialogContent.replaceChildren(feedback, ...children);
  if (!dialog.open) dialog.showModal();
  return feedback;
}
document.querySelector('#close-editor').addEventListener('click', () => dialog.close());

let companies = [];
async function reloadCompanies() {
  const all = [];
  for (let page = 0; ; page++) {
    const batch = await request('/companies?' + qs({page}));
    all.push(...batch.slice(0, 100));
    if (batch.length <= 100) break;
  }
  companies = all;
}
const companyOptions = (includeArchived = true) => companies.filter(row => includeArchived || row.status !== 'arquivado')
  .map(({id,name,status,details}) => [id, name + (details.relationship === 'aqualife' ? ' · perfil próprio' : '') + (status === 'pendente' ? ' · pendente' : '')]);

async function refresh(section = ui.section) {
  ui.section = section;
  document.querySelector('main').setAttribute('aria-busy', 'true');
  for (const item of nav.children) {
    if (item.dataset.section === section) item.setAttribute('aria-current','page');
    else item.removeAttribute('aria-current');
  }
  const views = { overview, companies: companiesView, library, compare, creative, actions, reports, sources: sourcesView };
  view.replaceChildren(tagged('p', 'Carregando…', 'muted'));
  try { await views[section](); }
  finally { document.querySelector('main').setAttribute('aria-busy','false'); }
}

function filterPanel(filter, onSubmit) {
  const form = tagged('form', null, 'grid');
  field(form,'start','De',filter.start,{type:'date'});
  field(form,'end','Até',filter.end,{type:'date'});
  field(form,'state','Estado',filter.state,{choices:stateOptions,empty:'Todos'});
  field(form,'city','Município',filter.city);
  field(form,'service','Serviço',filter.service,{choices:config.services,empty:'Todos'});
  field(form,'company_id','Empresa',filter.company_id,{choices:companyOptions(),empty:'Todas'});
  field(form,'source','Fonte',filter.source,{choices:sourceOptions(),empty:'Todas'});
  field(form,'kind','Tipo de peça',filter.kind,{choices:config.kinds,empty:'Todos'});
  const other = tagged('details', null, 'full');
  const inputs = tagged('div', null, 'grid secondary');
  field(inputs,'q','Busca por texto, tema ou empresa',filter.q);
  field(inputs,'format','Formato',filter.format,{choices:config.formats,empty:'Todos'});
  field(inputs,'offer','Oferta contém',filter.offer);
  field(inputs,'cta','CTA contém',filter.cta);
  other.append(tagged('summary','Mais filtros'), inputs);
  if (filter.q || filter.format || filter.offer || filter.cta) other.open = true;
  form.append(other);
  return panel(submit(form,'Aplicar filtros', onSubmit));
}

function stats(data) {
  const tiles = [
    ['Peças distintas',data.pieces], ['Anúncios identificados',data.ads], ['Peças com oferta',data.offers],
    ['Alterações de página',data.page_changes]
  ];
  return group('grid', ...tiles.map(([label,value]) => {
    const item = panel(tagged('small',label),tagged('span',value));
    item.classList.add('stat');
    return item;
  }));
}

function distribution(title, values, format = key => key) {
  const item = panel(tagged('h3',title));
  const entries = Object.entries(values || {});
  if (entries.length) item.append(pairs(entries.map(([key,n]) => [format(key),String(n)])));
  else item.append(tagged('p','Sem registros para este recorte.','muted'));
  return item;
}

async function overview() {
  const query = qs(ui.filter);
  const [data, findings, items, alerts] = await Promise.all([request('/pieces?' + query),request('/analysis?' + query),request('/actions'),request('/alerts')]);
  const changes = panel(tagged('h2','Mudanças recentes'));
  for (const alert of alerts.slice(0,6)) changes.append(group('row secondary',
    button(alert.company + ' · ' + alert.kind,()=>showEvidence(alert.observation_id)),tagged('small',when(alert.observed_at)),
    button('Silenciar',async () => { await request('/alerts/' + alert.observation_id,{method:'PUT',json:{kind:alert.kind}});await overview(); })));
  if (!alerts.length) changes.append(tagged('p','Nenhum alerta ativo.','muted'));
  const prioritised = items.filter(item => !['concluído','descartado'].includes(item.status)).slice(0,3);
  const opportunities = panel(tagged('h2','Oportunidades priorizadas'));
  if (!prioritised.length) opportunities.append(tagged('p','Cadastre uma oportunidade a partir de uma evidência da biblioteca.','muted'));
  for (const item of prioritised) opportunities.append(group('row secondary',button(item.details.title, () => editAction(item)),
    tagged('span',item.details.priority,'pill')));
  view.replaceChildren(filterPanel(data.filter, filter => { ui.filter = filter; return overview(); }),
    stats(data), group('grid',
      distribution('Cobertura da amostra',data.coverage,sourceName), distribution('Temas',data.themes),
      distribution('Formatos',data.formats)), changes, renderFindings(findings), opportunities);
}

function renderFindings(findings) {
  const node = panel(tagged('h2','Achados e próximos testes'),
    tagged('p',`${calendar(findings.sample.start)} a ${calendar(findings.sample.end)} · ${sampleSize(findings.sample)}`,'muted'),
    tagged('p',findings.limitations,'muted'));
  if (findings.message) node.append(tagged('p', findings.message));
  for (const conclusion of findings.conclusions) {
    node.append(pairs([['Fato observado',conclusion.fact],['Interpretação',conclusion.interpretation],
      ['Hipótese',conclusion.hypothesis],['Confiança',conclusion.confidence],['Ação sugerida',conclusion.action]]));
    const links = group('row');
    for (const [i, item] of conclusion.evidence.entries()) links.append(button('Evidência ' + (i + 1), () => showEvidence(item.id)));
    node.append(links);
  }
  return node;
}

function companyEditor(row = {}, suggested) {
  const form = tagged('form', null, 'grid');
  const d = row.details || {};
  field(form,'name','Empresa',row.name || suggested?.name,{required:true});
  field(form,'status','Status',row.status || 'pendente',{choices:['pendente','validado','arquivado'],required:true});
  field(form,'relationship','Vínculo',d.relationship || 'mercado',{choices:[['mercado','Empresa do mercado'],['aqualife','Perfil próprio da Aqualife']],required:true});
  for (const [key,label] of Object.entries({aliases:'Aliases',category:'Categoria',address:'Endereço da empresa',
    declared_area:'Área de atendimento declarada',owner:'Responsável'})) field(form,key,label,d[key]);
  field(form,'priority','Prioridade',d.priority,{choices:priorities});
  field(form,'verified_on','Última verificação',d.verified_on,{type:'date'});
  field(form,'site','Site',d.site,{type:'url'});
  const evidenceInput = field(form,'evidence_url','Fonte da verificação',d.evidence_url,{type:'url'});
  const scopes = group('full stack');
  const heading = tagged('h3','Classificações por serviço e região');
  function add(scope = {}) {
    const container = group('grid panel');
    field(container,'classification','Classificação',scope.classification,{choices:config.classifications,required:true});
    field(container,'service','Serviço',scope.service,{choices:config.services,required:true});
    field(container,'state','Estado',scope.state,{choices:stateOptions,required:true});
    field(container,'city','Município',scope.city);
    field(container,'evidence_url','Evidência de atendimento',scope.evidence_url,{type:'url'});
    container.append(button('Remover classificação',() => container.remove()));
    scopes.append(container);
  }
  for (const item of d.scopes || []) add(item);
  form.append(group('full row',heading,button('Adicionar classificação',() => add())),scopes);
  const feedback = editor(row.id ? 'Editar empresa' : 'Cadastrar empresa',form);
  submit(form,'Salvar empresa',async payload => {
    delete payload.classification;
    delete payload.service;
    delete payload.state;
    delete payload.city;
    payload.evidence_url = evidenceInput.value;
    payload.scopes = Array.from(scopes.children, container => Object.fromEntries(Array.from(
      container.querySelectorAll('[name]'), input => [input.name,input.value])));
    const saved = await request('/companies' + (row.id ? '/' + row.id : ''), {method:row.id ? 'PUT' : 'POST',json:payload});
    if (suggested?.url) {
      await request(`/companies/${saved.id}/channels`,{method:'POST',json:{source:'instagram',url:suggested.url,verified:false}});
    }
    await reloadCompanies();
    dialog.close();
    await companyDetail(saved.id);
    message('Empresa salva.');
  },feedback);
  if (suggested?.reference) dialogContent.prepend(pairs([['Fonte para revisão',link(suggested.reference_label,suggested.reference)],['Evidência disponível',suggested.notes]]));
}

function channelEditor(company, item = {}) {
  const form = tagged('form',null,'grid');
  field(form,'source','Fonte',item.source,{choices:sourceOptions(),required:true});
  field(form,'url','URL do canal',item.url,{type:'url',required:true});
  field(form,'evidence_url','Evidência da identidade',item.evidence_url,{type:'url'});
  field(form,'verified','Canal verificado',item.verified,{type:'checkbox'});
  const feedback = editor(item.id ? 'Editar canal' : 'Cadastrar canal', form);
  submit(form,'Salvar canal', async data => {
    data.verified = data.verified === 'on';
    await request(`/companies/${company.id}/channels` + (item.id ? '/' + item.id : ''),{method:item.id ? 'PUT' : 'POST',json:data});
    dialog.close();
    await companyDetail(company.id);
  },feedback);
}

async function companiesView() {
  if (ui.company) return companyDetail(ui.company);
  const heading = panel(group('row between',tagged('h2','Empresas monitoradas'),button('Cadastrar empresa',() => companyEditor(),true)));
  const table = tagged('table');
  table.append(tableHead(['Empresa','Status','Área declarada']));
  const tbody = tagged('tbody');
  for (const item of companies) {
    const row = tagged('tr');
    row.append(groupCell(button(item.name,() => companyDetail(item.id))),tagged('td',item.status),tagged('td',item.details.declared_area || unavailable));
    tbody.append(row);
  }
  table.append(tbody);
  if (companies.length) heading.append(group('table-wrap secondary',table));
  else heading.append(tagged('p','Nenhuma empresa cadastrada.','muted'));
  const candidates = panel(tagged('h3','Candidatos à verificação'),
    tagged('p','Nomes fornecidos pela Aqualife. Identidade, serviços e atendimento precisam de evidência.','muted'));
  const list = group('row');
  for (const suggested of config.candidates) {
    if (!companies.some(item => item.name.toLowerCase() === suggested.name.toLowerCase())) list.append(button(suggested.name,() => companyEditor({},suggested)));
  }
  candidates.append(list);
  view.replaceChildren(heading,candidates);
}

async function companyDetail(id) {
  const row = await request('/companies/' + id);
  ui.company = id;
  const data = await request('/pieces?' + qs({ ...ui.filter, company_id:id }));
  const node = panel(group('row between',tagged('h2',row.name),group('row',
    button('Todas as empresas',() => { ui.company = null; return companiesView(); }),
    button('Editar empresa',() => companyEditor(row)),
    button('Histórico de alterações',() => showAudit(row.id)))));
  const d = row.details;
  node.append(pairs([['Status',row.status],['Vínculo',d.relationship === 'aqualife' ? 'Perfil próprio da Aqualife' : 'Empresa do mercado'],['Endereço',d.address],['Atendimento declarado',d.declared_area],
    ['Última verificação',calendar(d.verified_on)],['Evidência',d.evidence_url && link('Abrir fonte',d.evidence_url)]]));
  for (const scope of d.scopes || []) node.append(group('row',
    tagged('span',`${scope.classification} · ${scope.service} · ${scope.city || scope.state}`,'pill'),
    scope.evidence_url ? link('Evidência de atendimento',scope.evidence_url) : tagged('small','Atendimento sem evidência vinculada')));
  const channels = panel(group('row between',tagged('h3','Canais'),button('Cadastrar canal',() => channelEditor(row))));
  for (const channel of row.channels) {
    channels.append(group('row secondary',link(sourceName(channel.source),channel.url),
      tagged('span',channel.verified ? 'Verificado' : 'Pendente','pill'),
      ...(channel.evidence_url ? [link('Evidência',channel.evidence_url)] : []),
      button('Editar',() => channelEditor(row,channel)),
      button('Remover',async () => {
        if (!window.confirm('Remover este canal do cadastro?')) return;
        await request(`/companies/${id}/channels/${channel.id}`,{method:'DELETE'});
        await companyDetail(id);
      })));
  }
  const libraryButton = button('Abrir biblioteca da empresa',() => {
    ui.filter = { ...ui.filter,company_id:id };
    return refresh('library');
  });
  view.replaceChildren(node,channels,panel(group('row between',tagged('h3','Linha do tempo no período atual'),libraryButton),
    tagged('p',`${calendar(data.filter.start)} a ${calendar(data.filter.end)}`,'muted')), renderPieces(data.records));
}

function groupCell(child) { const td = tagged('td'); td.append(child); return td; }
function tableHead(labels) {
  const header = tagged('thead');
  const row = tagged('tr');
  for (const label of labels) { const cell = tagged('th',label); cell.scope = 'col'; row.append(cell); }
  header.append(row);
  return header;
}

function taxonomyFields(form, data) {
  field(form,'kind','Tipo',data.kind || 'desconhecido',{choices:config.kinds,required:true});
  field(form,'format','Formato',data.format,{choices:config.formats});
  field(form,'service','Serviço',data.service,{choices:config.services});
  field(form,'state','Estado da análise',data.state,{choices:stateOptions});
  field(form,'city','Município da análise',data.city);
  field(form,'published_on','Publicação informada',data.published_on,{type:'date'});
  field(form,'audience','Público sugerido pela mensagem',data.audience);
  field(form,'stage','Etapa comercial',data.stage);
  field(form,'needs_review','Enviar para revisão',data.needs_review,{type:'checkbox'});
}

const observationLabels = {
  creative_call:'Chamada literal',creative_cta:'CTA literal',organic_basis:'Comprovação de distribuição orgânica',
  theme:'Tema',hook:'Resumo do gancho',problem:'Problema',benefit:'Benefício',offer:'Oferta',price:'Preço público',
  promotion:'Condição promocional',proof:'Prova',cta:'Resumo do CTA',project_location:'Local do projeto mostrado',
  source_region:'Região indicada na fonte do anúncio',search_query:'Consulta de busca',search_context:'Contexto da busca'
};

async function editObservation(piece, prior, initial = {}) {
  const form = tagged('form',null,'grid');
  const original = prior?.payload || initial;
  const options = companyOptions(false);
  if (!options.length) return editor('Registrar observação',tagged('p','Cadastre uma empresa ativa para começar.'));
  field(form,'company_id','Empresa',piece?.company_id || initial.company_id,{choices:options,required:true});
  field(form,'source','Fonte',piece?.source || initial.source,{choices:sourceOptions(),required:true});
  field(form,'url','URL original',original.url,{type:'url',required:true});
  field(form,'external_id','ID externo',original.external_id);
  field(form,'observed_at','Observada em (horário de Brasília)',localInput(Date.now()),{type:'datetime-local',required:true});
  field(form,'text','Texto ou descrição observada',original.text,{required:true,long:true,wide:true});
  field(form,'evidence_url','Link de evidência',original.evidence_url,{type:'url'});
  field(form,'destination','Destino observado',original.destination,{type:'url'});
  const advanced = tagged('details',null,'full');
  const content = group('grid secondary');
  taxonomyFields(content,piece?.details || initial);
  content.append(tagged('p','Transcreva trechos curtos como aparecem na peça. Preencha a comprovação de distribuição orgânica apenas se houver evidência e adicione o link acima.','full muted'));
  for (const [key,label] of Object.entries(observationLabels)) field(content,key,label,key === 'organic_basis' ? null : original[key],{list:key === 'search_query' ? 'searches' : undefined});
  for (const [key,label] of [['views','Visualizações'],['likes','Curtidas'],['comments','Comentários']]) {
    field(content,key,label + ' (somente se disponível e permitido)',null,{type:'number'});
  }
  const suggestions = tagged('datalist');
  suggestions.id = 'searches';
  for (const query of config.searches) { const option = tagged('option'); option.value = query; suggestions.append(option); }
  content.append(suggestions);
  advanced.append(tagged('summary','Serviço, região e análise da mensagem'),content);
  form.append(advanced);
  const allowed = field(form,'export_allowed','Permitir exportação dos campos de relatório e link público',prior?.export_allowed,{type:'checkbox',wide:true});
  const feedback = editor(piece ? 'Nova observação da peça' : 'Registrar observação',form);
  const sourceInput = form.elements.source;
  const kindInput = form.elements.kind;
  const organic = form.elements.organic_basis;
  function syncOrganic() {
    organic.disabled = kindInput.value !== 'publicação';
    organic.closest('label').hidden = organic.disabled;
  }
  kindInput.addEventListener('change', syncOrganic);
  syncOrganic();
  function syncAdvanced() { if (sourceInput.value === 'busca') advanced.open = true; }
  sourceInput.addEventListener('change', syncAdvanced);
  syncAdvanced();
  submit(form,'Salvar observação',async data => {
    // Resolve the historical offset for São Paulo, including pre-2019 daylight saving.
    const wallTime = data.observed_at;
    const guess = Date.parse(wallTime + 'Z');
    const matched = [2,3].map(offset => new Date(guess + offset * 3600000)).filter(time => localInput(time) === wallTime);
    if (matched.length !== 1) throw new Error('Horário local inexistente ou ambíguo. Escolha outro horário de observação.');
    data.observed_at = matched[0].toISOString();
    data.export_allowed = allowed.checked;
    data.needs_review = data.needs_review === 'on';
    const result = await request('/pieces',{method:'POST',json:data});
    await refresh();
    return showPiece(result.piece_id);
  },feedback);
}

function renderPieces(records, style = 'cards') {
  if (!records.length) return panel(tagged('p','Nenhuma peça observada neste recorte.','muted'));
  if (style === 'list') {
    const table = tagged('table');
    table.append(tableHead(['Empresa','Tipo','Observada em','Oferta','CTA','Evidência']));
    const tbody = tagged('tbody');
    for (const row of records) {
      const tr = tagged('tr');
      tr.append(tagged('td',row.company),tagged('td',row.details.kind),tagged('td',when(row.observed_at)),
        tagged('td',row.payload.offer || unavailable),tagged('td',row.payload.cta || unavailable),
        groupCell(button('Abrir',() => showPiece(row.piece_id))));
      tbody.append(tr);
    }
    table.append(tbody);
    return panel(group('table-wrap',table));
  }
  return group('grid', ...records.map(row => panel(
    group('row between',tagged('h3',row.company),tagged('span',row.details.kind,'pill')),
    tagged('small',`${sourceName(row.source)} · ${when(row.observed_at)}`),
    tagged('p',row.payload.text.slice(0,190) + (row.payload.text.length > 190 ? '…' : ''),'secondary'),
    pairs([['Serviço',row.details.service],['Região',[row.details.city,row.details.state].filter(Boolean).join(' · ') || null],
      ['Oferta',row.payload.offer],['CTA',row.payload.cta]]),
    group('row',button('Ver peça',()=>showPiece(row.piece_id)),link('Fonte original',row.payload.url),
      ...(row.page_changed ? [tagged('span','Página alterada','pill')] : []))
  )));
}

async function library(page = 0) {
  const data = await request('/pieces?' + qs({...ui.filter,page}));
  const heading = panel(group('row between',tagged('h2',ui.filter.review ? 'Fila de revisão' : 'Biblioteca de conteúdos e anúncios'),
    group('row',button('Importar CSV',csvEditor),button('Registrar observação',() => editObservation(null,null,ui.filter),true))),
    tagged('p',`${sampleSize(data)} · ${calendar(data.filter.start)} a ${calendar(data.filter.end)}`,'muted'),
    group('row',button(ui.listStyle === 'cards' ? 'Mostrar lista' : 'Mostrar cartões',() => {
      ui.listStyle = ui.listStyle === 'cards' ? 'list' : 'cards';
      return library(page);
    }), ...(ui.filter.review ? [button('Sair da revisão',() => { delete ui.filter.review; return library(); })] : [])));
  const pagination = group('row',
    ...(page > 0 ? [button('Página anterior',() => library(page-1))] : []),
    ...(data.pieces > (page+1)*30 ? [button('Próxima página',() => library(page+1))] : []));
  view.replaceChildren(heading,filterPanel(data.filter,filter => {
    ui.filter = { ...filter,review:ui.filter.review };
    return library();
  }),renderPieces(data.records,ui.listStyle),pagination);
}

function evidencePanel(row) {
  const data = row.payload;
  const block = panel(tagged('h3',when(row.observed_at)),tagged('small',row.id),
    pairs([['Observação',data.text],['ID da plataforma',data.external_id],
      ['Visualizações na coleta',data.metrics?.views],['Curtidas na coleta',data.metrics?.likes],['Comentários na coleta',data.metrics?.comments],
      ...Object.entries(observationLabels).map(([key,label]) => [label,data[key]]),
      ['Fonte original',link('Abrir fonte',data.url)],['Destino',data.destination && link('Abrir destino público',data.destination)],
      ['Evidência externa',data.evidence_url && link('Abrir evidência',data.evidence_url)]]));
  return block;
}

async function showEvidence(id) {
  const row = await request('/observations/' + id);
  editor('Evidência · ' + row.company,evidencePanel(row),button('Abrir peça e histórico',() => showPiece(row.piece_id)));
}

async function showAudit(id) {
  const rows = await request('/audit/' + id);
  editor('Histórico de alterações',...rows.map(row => tagged('p',`${when(row.occurred_at)} · ${row.operation} · ${row.actor_id || 'sem usuário associado'}`)),
    ...(rows.length ? [] : [tagged('p','Sem alterações registradas.')]));
}

async function showPiece(id, before) {
  const piece = await request('/pieces/' + id + (before ? '?before=' + before : ''));
  if (piece.merged_into) return showPiece(piece.merged_into);
  const notes = panel(pairs([
    ['ID da peça',piece.id],['Canal',sourceName(piece.source)],['Serviço',piece.details.service],
    ['Região',[piece.details.city,piece.details.state].filter(Boolean).join(' · ') || null],['Primeira observação disponível',when(piece.first_seen)],
    ['Última observação disponível',when(piece.last_seen)],['Publicação informada',calendar(piece.details.published_on)]
  ]));
  const buttons = group('row',button('Nova observação',()=>editObservation(piece,piece.observations[0]),true),
    button('Editar classificação',()=>editTaxonomy(piece)),button('Mesclar duplicata',()=>mergePiece(piece)),
    button('Histórico de alterações',()=>showAudit(id)));
  const blocks = piece.observations.map(row => {
    const block = evidencePanel(row);
    const files = group('row');
    for (const [i,file] of row.captures.entries()) files.append(button('Baixar captura ' + (i+1),
      () => request('/captures/' + file,{download:'aqualife-radar-evidencia.jpg'})));
    const file = tagged('input');file.type = 'file';file.accept = 'image/jpeg,image/png,image/webp';
    file.setAttribute('aria-label','Imagem de evidência autorizada');
    const rights = tagged('input'); rights.type = 'checkbox';
    const label = tagged('label',null,'check');label.append(rights,'Tenho autorização para guardar esta captura');
    const controls = group('stack secondary', files, file, label, group('row',button('Anexar captura',async () => {
      if (!rights.checked || !file.files[0]) throw new Error('Selecione uma captura e confirme a autorização.');
      const form = new FormData();
      form.append('capture',file.files[0]);
      await request('/observations/' + row.id + '/captures',{method:'POST',form,attested:true});
      await showPiece(id,before);
    }), button('Criar oportunidade', () => editAction(null, { row, piece })),
    ...(config.can_grant ? [button('Excluir evidência', async () => {
      if (!window.confirm('Excluir esta observação e suas capturas?')) return;
      await request('/observations/' + row.id,{method:'DELETE'});
      await refresh();
      await showPiece(id);
    })] : [])));
    if (row.changed && piece.details.kind === 'página comercial') block.append(tagged('span','Mudança em relação à observação anterior','pill'));
    block.append(controls);
    return block;
  });
  if (!blocks.length) blocks.push(tagged('p','Sem observações ativas.'));
  const navigation = group('row',
    ...(before ? [button('Voltar às mais recentes',()=>showPiece(id))] : []),
    ...(piece.next ? [button('Observações anteriores',()=>showPiece(id,piece.next))] : []));
  editor(piece.company + ' · ' + piece.details.kind,notes,buttons,...blocks,navigation);
}

function editTaxonomy(piece) {
  const form = tagged('form',null,'grid');
  taxonomyFields(form,piece.details);
  const feedback = editor('Editar classificação',form);
  submit(form,'Salvar classificação',async data => {
    data.needs_review = data.needs_review === 'on';
    await request('/pieces/' + piece.id,{method:'PUT',json:data});
    await refresh();
    await showPiece(piece.id);
  },feedback);
}

function mergePiece(piece) {
  const form = tagged('form',null,'grid');
  field(form,'target_id','ID da peça que receberá as observações',null,{required:true,wide:true});
  const error = editor('Mesclar duplicata',tagged('p','O histórico desta peça será movido para a peça de destino.'),form);
  submit(form,'Confirmar mesclagem',async data => {
    if (!window.confirm('Confirmar mesclagem das peças?')) return;
    const result = await request('/pieces/' + piece.id + '/merge',{method:'POST',json:data});
    await refresh();
    await showPiece(result.id);
  },error);
}

function csvEditor() {
  const file = tagged('input');
  file.type = 'file';file.accept = '.csv,text/csv';
  file.setAttribute('aria-label','Arquivo CSV UTF-8');
  const output = group('stack');
  const ids = tagged('details');
  ids.append(tagged('summary','IDs de empresas para o CSV'),
    pairs(companyOptions(false).map(([id,label]) => [label,id])));
  const instructions = tagged('p','Use IDs de empresas cadastradas, vírgulas como separador e horários ISO 8601 com fuso, como 2026-12-10T09:00:00-03:00. IDs de fontes estão em Fontes e revisão.');
  let revision = 0;
  file.addEventListener('change',() => { revision++; output.replaceChildren(); });
  async function show(content, commit) {
    const result = await request('/csv',{method:'POST',json:{content,commit}});
    const table = tagged('table');table.append(tableHead(['Linha','Resultado','Detalhe']));
    const body = tagged('tbody');
    for (const row of result.rows) {
      const tr = tagged('tr');tr.append(tagged('td',row.line),tagged('td',row.status),tagged('td',row.error || ''));body.append(tr);
    }
    table.append(body);
    output.replaceChildren(tagged('h3',commit ? 'Resultado da importação' : 'Prévia sem gravação'),group('table-wrap',table));
    if (!commit && result.rows.some(row => !['erro','duplicado'].includes(row.status))) {
      output.append(button('Importar linhas válidas',() => show(content,true),true));
    }
  }
  editor('Importar observações',instructions,ids,button('Baixar modelo CSV',()=>request('/csv/template',{download:'radar-modelo.csv'})),
    file,button('Validar e mostrar prévia',async () => {
      if (!file.files[0] || file.files[0].size > 500000) throw new Error('Selecione um CSV de até 500 KB.');
      const current = revision;
      const content = await file.files[0].text();
      if (revision === current) await show(content,false);
    },true),output);
}

async function compare() {
  const form = tagged('form',null,'grid');
  field(form,'service','Serviço compartilhado',ui.filter.service,{choices:config.services,required:true});
  field(form,'state','Estado compartilhado',ui.filter.state,{choices:stateOptions,required:true});
  field(form,'city','Município compartilhado',ui.filter.city);
  field(form,'offer','Oferta contém',ui.filter.offer);
  field(form,'cta','CTA contém',ui.filter.cta);
  field(form,'source','Fonte compartilhada',ui.filter.source,{choices:sourceOptions(),empty:'Todas'});
  const groups = group('full grid');
  const defaultPeriod = await request('/pieces?' + qs(ui.filter));
  function add() {
    if (groups.children.length === 4) return;
    const index = groups.children.length;
    const group = document.createElement('fieldset');
    group.className = 'panel stack';
    group.append(tagged('legend','Grupo ' + (index+1)));
    field(group,'company_id','Empresa',null,{choices:companyOptions(),empty:'Todas'});
    field(group,'start','De',defaultPeriod.filter.start,{type:'date',required:true});
    field(group,'end','Até',defaultPeriod.filter.end,{type:'date',required:true});
    groups.append(group);
  }
  add();add();
  form.append(groups,group('full row',button('Adicionar grupo',add),button('Remover último grupo',()=>{
    if (groups.children.length > 2) groups.lastElementChild.remove();
  })));
  const output = group('stack');
  submit(form,'Comparar',async data => {
    const {company_id,start,end,...common} = data;
    const selection = [...groups.children].map(block => Object.fromEntries([...block.querySelectorAll('[name]')].map(control=>[control.name,control.value])));
    const result = await request('/compare',{method:'POST',json:{groups:selection,filter:common}});
    const items = result.groups.map(({filter,data},index) => panel(
      tagged('h3',`Grupo ${index+1} · ${companies.find(item=>item.id === filter.company_id)?.name || 'Todas as empresas'}`),
      tagged('p',`${calendar(filter.start)} a ${calendar(filter.end)} · ${sampleSize(data)}`),
      pairs([['Anúncios',String(data.ads)],['Ofertas',String(data.offers)],['Mudanças de página',String(data.page_changes)],
        ['Cobertura',Object.entries(data.coverage).map(([id,count])=>sourceName(id) + ' (' + count + ')').join(', ') || 'Sem registros']]),
      renderPieces(data.records,'list')));
    output.replaceChildren(tagged('p',result.limitations,'muted'),...items);
  });
  view.replaceChildren(panel(tagged('h2','Comparador'),tagged('p','Selecione empresas ou períodos com a mesma duração. Todos os grupos usam o mesmo serviço, região e filtros.','muted'),form),output);
}

const placements = [
  ['publicacao','Publicações em perfis'],
  ['organico','Orgânico confirmado'],
  ['anuncio','Anúncios identificados'],
  ['pagina','Páginas comerciais']
];

async function creative() {
  const form = tagged('form',null,'grid');
  const result = group('stack');
  const filters = ui.creativeFilter;
  field(form,'start','De',filters.start,{type:'date'});
  field(form,'end','Até',filters.end,{type:'date'});
  field(form,'state','Estado',filters.state,{choices:stateOptions,empty:'Todos'});
  field(form,'service','Serviço',filters.service,{choices:config.services,empty:'Todos'});
  field(form,'company_id','Empresa para comparar',filters.company_id,{
    choices:companies.filter(row => row.details.relationship !== 'aqualife').map(row => [row.id,row.name]),
    empty:'Todas'
  });
  field(form,'source','Fonte',filters.source,{choices:sourceOptions(),empty:'Todas'});
  field(form,'placement','Distribuição',filters.placement || 'publicacao',{choices:placements,required:true});
  field(form,'expression','Buscar expressão',filters.expression);
  const render = async (selection) => {
    const data = await request('/creative-language?' + qs(selection));
    ui.creativeFilter = {...data.filter, placement:data.placement};
    form.elements.start.value = data.filter.start;
    form.elements.end.value = data.filter.end;
    result.replaceChildren(renderCreative(data));
  };
  submit(form,'Comparar expressões',render);
  const ownCount = companies.filter(row => row.details.relationship === 'aqualife' && row.status !== 'arquivado').length;
  const header = panel(tagged('h2','Linguagem criativa'),tagged('p',
    'Compare chamadas e CTAs literais da Aqualife e do mercado. A busca encontra trechos dentro das frases registradas.','muted'));
  if (!ownCount) header.append(group('row',
    tagged('p','Cadastre um perfil próprio da Aqualife para preencher esse lado da comparação.'),
    button('Cadastrar perfil próprio',async () => {
      ui.company = null;
      await refresh('companies');
      companyEditor({name:'Aqualife Aquarismo',details:{relationship:'aqualife'}});
    })));
  view.replaceChildren(header,panel(form),result);
  await render({...filters,placement:filters.placement || 'publicacao'});
}

function renderCreative(data) {
  const sample = panel(tagged('h3','Cobertura por tipo de distribuição'),
    tagged('p',`${calendar(data.filter.start)} a ${calendar(data.filter.end)} · Uma observação recente por peça no período.`,'muted'));
  const coverage = tagged('table');
  coverage.append(tableHead(['Distribuição','Aqualife','Mercado']));
  const coverageRows = tagged('tbody');
  for (const [key,label] of placements) {
    const row = tagged('tr');
    const name = tagged('th',label);
    name.scope = 'row';
    row.append(name);
    for (const side of ['aqualife','mercado']) {
      const item = data.coverage.find(row => row.relationship === side && row.placement === key);
      row.append(tagged('td', item ? `${item.transcribed} de ${item.pieces} com transcrição` : 'Sem registros'));
    }
    coverageRows.append(row);
  }
  coverage.append(coverageRows);
  sample.append(group('table-wrap',coverage),tagged('p',
    'Em publicações de perfis, a veiculação é desconhecida. A categoria de orgânico confirmado exige evidência. Contagens refletem a amostra registrada.','muted'));

  const findings = panel(tagged('h3',placements.find(([id]) => id === data.placement)[1]));
  if (!data.expressions.length) {
    findings.append(tagged('p','Nenhuma chamada ou CTA literal encontrado neste recorte.'));
    return group('stack',sample,findings);
  }
  const table = tagged('table');
  table.append(tableHead(['Expressão observada','Aqualife','Mercado']));
  const rows = tagged('tbody');
  for (const item of data.expressions) {
    const row = tagged('tr');
    row.append(groupCell(group('stack',tagged('strong',item.label),tagged('small',item.field === 'cta' ? 'CTA' : 'Chamada'))));
    for (const [side,count] of [['aqualife',item.own_count],['mercado',item.market_count]]) {
      const examples = item.evidence.filter(evidence => evidence.relationship === side);
      row.append(groupCell(group('stack',tagged('span',count ? (count === 1 ? '1 peça' : `${count} peças`) : 'Sem ocorrência registrada'),
        ...examples.map(evidence => group('row',button(evidence.company,()=>showEvidence(evidence.id)),
          link('Fonte original',evidence.url))))));
    }
    rows.append(row);
  }
  table.append(rows);
  findings.append(group('table-wrap',table),tagged('p',
    `Exibindo ${data.expressions.length} de ${data.expression_count} expressões. Maiúsculas, pontuação e espaços são normalizados. As evidências preservam a grafia original.`,'muted'));
  return group('stack',sample,findings);
}

const actionLabels = {
  audience:'Perfil do cliente',problem:'Problema',hypothesis:'Hipótese comercial',rationale:'Justificativa da prioridade',
  message:'Oferta ou mensagem proposta',hook:'Gancho',format:'Formato',cta:'CTA',material:'Material real necessário',
  owner:'Responsável',effort:'Esforço',budget:'Orçamento opcional',indicator:'Indicador próprio',
  result:'Resultado próprio observado',result_source:'Origem dos dados próprios',attribution:'Regra de atribuição',deduplication:'Deduplicação'
};
function editAction(item, seed) {
  const form = tagged('form',null,'grid');
  const d = item?.details || {
    service:seed?.piece.details.service,state:seed?.piece.details.state,city:seed?.piece.details.city,
    audience:seed?.piece.details.audience,problem:seed?.row.payload.problem,
    hypothesis:'Explicar o acompanhamento técnico pode aumentar os pedidos de orçamento qualificados.',
    message:'Mostrar como uma visita de manutenção gera orientações e um histórico consultável no Aqualife Care.',
    material:'Preparar um registro autorizado de visita e uma demonstração técnica sem dados de clientes.',
    indicator:'Pedidos de orçamento qualificados'
  };
  field(form,'title','Título',d.title,{required:true,wide:true});
  field(form,'status','Etapa',item?.status || 'descoberta',{choices:config.stages,required:true});
  field(form,'priority','Prioridade',d.priority,{choices:priorities,required:true});
  field(form,'service','Serviço',d.service,{choices:config.services,required:true});
  field(form,'state','Estado',d.state,{choices:stateOptions,required:true});
  field(form,'city','Município',d.city);
  field(form,'due_on','Prazo',d.due_on,{type:'date'});
  const ids = item?.evidence_ids || (seed ? [seed.row.id] : []);
  field(form,'evidence','IDs de observações, separados por vírgula',ids.join(', '),{required:true,wide:true});
  form.append(group('full row',...ids.map((id,i) => button('Abrir evidência ' + (i+1),async () => {
    const evidence = await request('/observations/' + id);
    const prior = form.querySelector('.brief-evidence');
    if (prior) prior.remove();
    const rendered = group('full brief-evidence',evidencePanel(evidence));
    form.insertBefore(rendered,form.lastElementChild);
  }))));
  for (const [key,label] of Object.entries(actionLabels)) field(form,key,label,d[key],{required:['hypothesis','rationale'].includes(key),
    long:['hypothesis','rationale','message','material','result'].includes(key)});
  field(form,'destination','Página de destino',d.destination,{type:'url'});
  field(form,'funnel','Etapa medida do funil',d.funnel,{choices:['Contato','Lead qualificado','Orçamento','Contrato']});
  const feedback = editor(item ? 'Editar oportunidade ou experimento' : 'Nova oportunidade',form);
  submit(form,'Salvar oportunidade',async payload => {
    payload.evidence_ids = payload.evidence.split(',').map(id => id.trim()).filter(Boolean);
    delete payload.evidence;
    await request('/actions' + (item ? '/' + item.id : ''),{method:item ? 'PUT' : 'POST',json:payload});
    if (ui.section === 'actions') await actions();
    dialog.close();
    message('Oportunidade salva.');
  },feedback);
}

async function actions(page = 0) {
  const rows = await request('/actions?' + qs({page}));
  const heading = panel(group('row between',tagged('h2','Oportunidades e experimentos'),button('Novo briefing',() => editAction(),true)));
  const grid = group('grid',...rows.map(item => panel(
    group('row between',tagged('h3',item.details.title),tagged('span',item.details.priority,'pill')),
    pairs([['Etapa',item.status],['Serviço',item.details.service],['Estado',item.details.state],
      ['Responsável',item.details.owner],['Indicador',item.details.indicator],['Evidências ativas',String(item.evidence_ids.length)]]),
    button('Abrir briefing',()=>editAction(item)))));
  if (!rows.length) grid.append(panel(tagged('p','Nenhuma oportunidade registrada.','muted')));
  view.replaceChildren(heading,grid,group('row',
    ...(page ? [button('Anterior',()=>actions(page-1))] : []),
    ...(rows.length === 30 ? [button('Próxima',()=>actions(page+1))] : [])));
}

async function reports() {
  const [data, analysis, weeks] = await Promise.all([request('/pieces?' + qs(ui.filter)),request('/analysis?' + qs(ui.filter)),request('/weeks')]);
  function includePeriod(days) {
    const end = new Date();
    const current = new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo'}).format(end);
    const subtract = count => new Date(Date.parse(current) - 86400000*count).toISOString().slice(0,10);
    ui.filter = { ...ui.filter,start:subtract(days),end:subtract(1) };
    return reports();
  }
  view.replaceChildren(panel(tagged('h2','Relatórios'),tagged('p','Exporte a amostra do período. Os arquivos incluem somente observações com permissão de exportação.','muted'),
    group('row',button('Últimos 7 dias completos',()=>includePeriod(7)),button('Últimos 30 dias completos',()=>includePeriod(30)),
      button('Comparar períodos',()=>refresh('compare'))),
    group('row secondary',...['pdf','csv'].map(format=>button('Exportar ' + format.toUpperCase(),
      ()=>request('/report/' + format + '?' + qs(data.filter),{download:'aqualife-radar.'+format}),true)))),
    filterPanel(data.filter,filter=>{ui.filter=filter;return reports();}),stats(data),renderFindings(analysis),
    ...(weeks.length ? [panel(tagged('h3','Semanas preparadas pela rotina'),group('row',...weeks.map(week=>
      button(calendar(week.start) + ' a ' + calendar(week.end),()=>{ui.filter={...ui.filter,...week};return reports();}))))] : []));
}

async function sourcesView() {
  config = await request('/config');
  const heading = panel(group('row between',tagged('h2','Fontes e revisão'),button('Abrir fila de revisão',()=>{
    ui.filter = {...ui.filter,review:'true'};
    return refresh('library');
  },true)),tagged('p','Cobertura baseada em consultas manuais. Consulte a fonte para verificar disponibilidade e permissões.','muted'));
  const grid = group('grid',...config.sources.map(source => {
    const node = panel(group('row between',tagged('h3',source.name),tagged('span',source.mode,'pill')),
      tagged('p',source.notes),pairs([['ID para CSV',source.id],['Retenção',source.retention_days ? source.retention_days + ' dias' : 'Prazo não definido']]));
    if (source.link) node.append(link('Abrir fonte',source.link));
    if (source.id === 'busca') {
      const row = group('row secondary');
      for (const query of config.searches) row.append(button(query,() => editObservation(null,null,{source:'busca',search_query:query})));
      node.append(row);
    }
    if (config.can_grant) node.append(group('row secondary',button('Configurar fonte',() => {
      const form = tagged('form',null,'grid');
      field(form,'retention_days','Retenção em dias',source.retention_days,{type:'number'});
      field(form,'paused','Pausar novas observações',source.mode === 'pausado',{type:'checkbox'});
      const feedback = editor(source.name,tagged('p','A redução do prazo também vence observações e capturas antigas. Confirme os direitos de armazenamento desta fonte.'),form);
      submit(form,'Salvar fonte',async payload => {
        const keep = payload.retention_days === '' ? null : Number(payload.retention_days);
        if (keep !== null && (source.retention_days === null || keep < source.retention_days) &&
            !window.confirm('Aplicar o prazo também às observações existentes?')) return;
        await request('/sources/' + source.id,{method:'PUT',json:{retention_days:keep,paused:payload.paused === 'on'}});
        dialog.close();
        await sourcesView();
      },feedback);
    })));
    return node;
  }));
  const job = await request('/jobs');
  const schedule = panel(tagged('h3','Rotina do servidor'),pairs([['Resumo semanal','Segunda-feira às 8h, horário de Brasília'],
    ['Estado',job.enabled ? (job.last?.failures >= 2 ? 'Falha persistente' : job.last?.failures ? 'Falha temporária' : 'Habilitada') : 'Pausada'],
    ['Última execução',when(job.last?.last_attempt)],['Último sucesso',when(job.last?.last_success)],
    ['Custos','Sem API paga ou IA. Capturas ocupam espaço no PostgreSQL.']]));
  const access = panel(tagged('h3','Acesso ao Radar'));
  if (config.can_grant) {
    const people = await request('/access');
    access.append(tagged('p','Gestores da sua organização precisam de autorização para entrar no Radar.','muted'));
    for (const person of people) access.append(group('row secondary',tagged('span',person.name),
      button(person.granted ? 'Revogar' : 'Autorizar',async () => {
        await request('/access/' + person.id,{method:'PUT',json:{granted:!person.granted}});
        await sourcesView();
      })));
    if (!people.length) access.append(tagged('p','Nenhum gestor ativo disponível.'));
  } else access.append(tagged('p','Seu acesso foi concedido por um administrador.'));
  view.replaceChildren(heading,grid,schedule,access);
}

async function start() {
  if (!token) {
    document.querySelector('main').setAttribute('aria-busy','false');
    view.replaceChildren(panel(tagged('p','Entre com uma conta autorizada para abrir o observatório.'),link('Entrar','/entrar.html?equipe=1')));
    return;
  }
  config = await request('/config');
  await reloadCompanies();
  for (const [id,title] of Object.entries(sections)) {
    const tab = button(title,() => refresh(id));
    tab.dataset.section = id;
    nav.append(tab);
  }
  nav.hidden = false;
  await refresh();
}
start().catch(error => {
  document.querySelector('main').setAttribute('aria-busy','false');
  message(error.message,true);
});
