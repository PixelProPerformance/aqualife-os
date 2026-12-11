import { createHash } from 'node:crypto';

export const services = [
  'Manutenção de aquário de água doce', 'Manutenção de aquário marinho',
  'Manutenção de lago ornamental ou de carpas', 'Recuperação de lagos',
  'Construção de lagos e filtragem', 'Projetos de grandes aquários', 'Piscinas naturais'
];
export const classifications = ['Concorrente direto', 'Concorrente indireto', 'Referência editorial', 'Possível parceiro'];
export const kinds = ['publicação', 'anúncio identificado', 'página comercial', 'desconhecido'];
export const formats = ['vídeo', 'imagem', 'carrossel', 'texto', 'página'];
export const stages = ['descoberta', 'revisão', 'aprovado', 'em execução', 'concluído', 'descartado'];
export const candidates = [
  {
    name: 'Kraken Aquarismo', url: 'https://www.instagram.com/krakenaquarismo/',
    reference: 'https://www.krakenaquarismo.com.br/', reference_label: 'Site da Kraken',
    notes: 'O site lista o perfil informado, Rio de Janeiro, projetos de aquários e lagos e serviço de manutenção. Confirme os municípios atendidos.'
  },
  {
    name: 'Ecotop', reference: 'https://ecotopag.com.br/', reference_label: 'Ecotop Aquarium Gallery',
    notes: 'O site informa lojas na Barra da Tijuca e na Tijuca, no RJ, e consultoria em montagem, projetos e manutenção. Confirme cobertura e execução recorrente.'
  },
  {
    name: 'Aquarismo sem Mistério', reference: 'https://linktr.ee/AquarismoSemMisterioOficial', reference_label: 'Canais e produtos oficiais',
    notes: 'Os canais oferecem conteúdo e cursos de aquarismo. Avalie como referência editorial. Oferta comercial local de manutenção pendente.'
  },
  {
    name: 'Gênesis Ecossistemas', reference: 'https://genesisecossistemas.com/manutencao/', reference_label: 'Serviços da Gênesis',
    notes: 'A empresa apresenta construção e manutenção de lagos e piscinas naturais e endereço em Holambra, SP. Confirme o atendimento no recorte comercial.'
  },
  {
    name: 'Life Ecossistemas', reference: 'https://www.youtube.com/channel/UCbvyidWz_LbgVHcE4MnA-ug', reference_label: 'Canal da Life Ecossistemas',
    notes: 'O canal identifica uma empresa capixaba de lagos e piscinas biológicas. Atendimento em RJ ou SP ainda pendente.'
  },
  { name: 'Mundosub' }
];
export const searches = [
  'Manutenção de aquário RJ', 'Manutenção de aquário São Paulo', 'Manutenção de lago de carpas',
  'Construção de lago ornamental', 'Projeto de aquário grande', 'Manutenção de aquário empresarial'
];
export const sources = {
  instagram: ['Instagram', 'manual', 'https://www.instagram.com/', 'Links e observações públicas. Business Discovery exige autorização e conta elegível.'],
  facebook: ['Facebook', 'manual', 'https://www.facebook.com/', 'Links e observações públicas.'],
  meta_ads: ['Biblioteca de Anúncios da Meta', 'cobertura parcial', 'https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=BR', 'Consulta manual de anúncios brasileiros visíveis.'],
  google_ads: ['Google Ads Transparency Center', 'cobertura parcial', 'https://adstransparency.google.com/?region=BR', 'Consulta manual de anunciante, criativo e destino visível.'],
  site: ['Sites comerciais', 'manual', null, 'Registros de páginas públicas escolhidas e comparação de versões.'],
  busca: ['Busca e presença local', 'manual', 'https://www.google.com.br/', 'Registre consulta, localização, data e contexto. Maps por referência.']
};

export function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function text(value, label, max = 200, required = false) {
  if (value == null || value === '') {
    if (required) fail(`Informe ${label}.`);
    return null;
  }
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail(`Valor inválido para ${label}.`);
  const result = value.trim();
  if (!result && required) fail(`Informe ${label}.`);
  return result || null;
}

export function choice(value, options, label, required = false) {
  const result = text(value, label, 160, required);
  if (result !== null && !options.includes(result)) fail(`Valor inválido para ${label}.`);
  return result;
}

export function uuid(value) {
  if (typeof value !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)) fail('Identificador inválido.');
  return value.toLowerCase();
}

export function date(value, label, required = false) {
  const result = text(value, label, 10, required);
  if (result === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result) || !Number.isFinite(Date.parse(result)) ||
      new Date(result).toISOString().slice(0, 10) !== result || result < '1900-01-01' || result > '2200-01-01') {
    fail(`Data inválida para ${label}.`);
  }
  return result;
}

export function instant(value) {
  const result = text(value, 'horário da coleta', 40, true);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(result)) fail('Informe o horário da coleta com fuso.');
  date(result.slice(0, 10), 'coleta', true);
  const ms = Date.parse(result);
  if (!Number.isFinite(ms) || ms > Date.now() + 300000) fail('Horário da coleta inválido ou futuro.');
  return new Date(ms).toISOString();
}

export function url(value, label, required = false) {
  const result = text(value, label, 1800, required);
  if (!result) return null;
  let parsed;
  try { parsed = new URL(result); } catch { fail(`URL inválida para ${label}.`); }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) || /^\d+(?:\.\d+)+$/.test(host) ||
      /\.(?:localhost|local|internal|home|lan|test|invalid|example|onion)$/.test(host)) {
    fail(`Use uma URL pública HTTP ou HTTPS para ${label}.`);
  }
  return parsed.href;
}

function canonical(value) {
  const parsed = new URL(value);
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(utm_.+|fbclid|gclid|igsh|igshid)$/i.test(key)) parsed.searchParams.delete(key);
  }
  parsed.searchParams.sort();
  return parsed.href;
}

export const hash = value => createHash('sha256').update(value).digest('hex');

export function fields(input, schema) {
  return Object.fromEntries(Object.entries(schema).map(([key, max]) => [key, text(input[key], key, max)]));
}

export function company(input) {
  const status = choice(input.status || 'pendente', ['pendente','validado','arquivado'], 'status', true);
  const verified_on = date(input.verified_on, 'última verificação');
  const evidence_url = url(input.evidence_url, 'evidência da empresa');
  if (status === 'validado' && (!verified_on || !evidence_url)) fail('A validação precisa de data e link de evidência.');
  if (!Array.isArray(input.scopes ?? []) || (input.scopes?.length ?? 0) > 30) fail('Informe até 30 classificações.');
  const scopes = (input.scopes || []).map(scope => ({
    classification: choice(scope?.classification, classifications, 'classificação', true),
    service: choice(scope.service, services, 'serviço', true),
    state: choice(scope.state, ['RJ','SP'], 'estado', true),
    city: text(scope.city, 'município'),
    evidence_url: url(scope.evidence_url, 'evidência de atendimento')
  }));
  const relationship = choice(input.relationship, ['mercado','aqualife'], 'vínculo com a Aqualife');
  return { name: text(input.name, 'nome', 160, true), status, details: {
    ...fields(input, { aliases: 400, category: 120, address: 300, declared_area: 400, owner: 100 }),
    ...(relationship ? { relationship } : {}),
    priority: choice(input.priority, ['alta','média','baixa'], 'prioridade'), site: url(input.site, 'site'),
    verified_on, evidence_url, scopes
  } };
}

export function taxonomy(input) {
  return {
    kind: choice(input.kind || 'desconhecido', kinds, 'tipo', true),
    format: choice(input.format, formats, 'formato'),
    service: choice(input.service, services, 'serviço'),
    state: choice(input.state, ['RJ', 'SP'], 'estado'),
    city: text(input.city, 'município', 120),
    published_on: date(input.published_on, 'publicação'),
    ...fields(input, { audience: 160, stage: 150 }),
    needs_review: input.needs_review === true || input.needs_review === 'true'
  };
}

function publicMetric(value, label) {
  if (value == null || value === '') return null;
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) fail(`Valor inválido para ${label}.`);
  return number;
}

export function observation(input) {
  const piece = taxonomy(input);
  const companyId = uuid(input.company_id);
  const source = choice(input.source, Object.keys(sources), 'fonte', true);
  const original = url(input.url, 'URL original', true);
  const external = text(input.external_id, 'ID externo', 200);
  const observedAt = instant(input.observed_at);
  const payload = {
    url: original, external_id: external,
    text: text(input.text, 'observação', 5000, true),
    destination: url(input.destination, 'destino'),
    evidence_url: url(input.evidence_url, 'link de evidência'),
    metrics: Object.fromEntries(['views','likes','comments'].map(key => [key,publicMetric(input[key],key)])),
    ...fields(input, {
      hook: 500, problem: 250, benefit: 400, offer: 500, price: 120, promotion: 300,
      proof: 500, cta: 250, theme: 160, project_location: 200, source_region: 200,
      search_query: 300, search_context: 500
    })
  };
  for (const [key,label,max] of [
    ['creative_call','chamada literal',250], ['creative_cta','CTA literal',160],
    ['organic_basis','evidência de distribuição orgânica',500]
  ]) {
    const value = text(input[key],label,max);
    if (value) payload[key] = value;
  }
  if (payload.organic_basis && (piece.kind !== 'publicação' || !payload.evidence_url)) {
    fail('Para confirmar distribuição orgânica, registre uma publicação e vincule o link da evidência.');
  }
  if (source === 'busca' && (!payload.search_query || !payload.search_context || !piece.state || !piece.city)) {
    fail('Para registrar uma busca, informe consulta, contexto, estado e município.');
  }
  const exportAllowed = input.export_allowed === true || input.export_allowed === 'true';
  const keys = [`url:${companyId}:${source}:${hash(canonical(original))}`];
  if (external) keys.unshift(`id:${companyId}:${source}:${hash(external)}`);
  return { companyId, source, original, piece, observedAt, payload, exportAllowed, keys,
    fingerprint: hash(JSON.stringify([observedAt, { ...payload, url:canonical(original), external_id:null }, exportAllowed])) };
}
