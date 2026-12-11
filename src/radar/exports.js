import PDFDocument from 'pdfkit';
import { parse } from 'csv-parse/sync';
import { fail } from './inputs.js';

export const headers = [
  'company_id','source','url','external_id','observed_at','text','kind','format','service','state','city',
  'published_on','audience','stage','hook','problem','benefit','offer','price','promotion','proof','cta',
  'destination','evidence_url','theme','project_location','source_region','search_query','search_context',
  'export_allowed','needs_review','views','likes','comments','creative_call','creative_cta','organic_basis'
];

export function readCsv(content) {
  if (typeof content !== 'string' || content.length > 500000) fail('Envie CSV UTF-8 de até 500 mil caracteres.');
  let rows;
  try {
    rows = parse(content, {
      bom: true, skip_empty_lines: true, relax_column_count: true, max_record_size: 16000, info: true
    });
  } catch (error) {
    fail(`CSV inválido na linha ${error.lines ?? '?'}.`);
  }
  const first = rows.shift()?.record || [];
  if (first.some(key => !headers.includes(key)) || new Set(first).size !== first.length ||
      !headers.slice(0, 6).filter(key => key !== 'external_id').every(key => first.includes(key))) fail('Cabeçalhos inválidos. Use o modelo.');
  if (!rows.length || rows.length > 250) fail('Informe de 1 a 250 registros por arquivo.');
  return rows.map(({record, info}) => ({
    line: info.lines, input: Object.fromEntries(first.map((key, index) => [key, record[index]])),
    invalid: record.length !== first.length
  }));
}

function safeCell(value) {
  let content = String(value ?? '');
  if (/^[\s\uFEFF]*[=+\-@]/u.test(content) || /^[\t\r\n]/.test(content)) content = "'" + content;
  return '"' + content.replaceAll('"','""') + '"';
}

export function csv(rows) {
  return '\uFEFF' + rows.map(row => row.map(safeCell).join(',')).join('\r\n') + '\r\n';
}

export const reportLimit = 1000;
export const unavailable = 'Não disponível';

const reportTime = new Intl.DateTimeFormat('pt-BR', { timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'short' });
const reportDate = value => value.split('-').reverse().join('/');

export function reportRows(data, filter, limits) {
  const description = 'Cobertura manual e parcial. Apenas registros marcados para exportação. Anúncios identificados e ofertas registrados na amostra.';
  const context = [
    ['Período da observação', reportDate(filter.start), reportDate(filter.end), 'America/Sao_Paulo'],
    ['Cobertura', description],
    ['Amostra exportável', data.pieces, 'peças', data.captures, 'observações', data.ads, 'anúncios', data.offers, 'ofertas', data.page_changes, 'mudanças de página'],
    ['Fontes', ...Object.entries(data.coverage).map(([key,value]) => `${key} (${value})`)],
    ['Limitações', limits],
    ['Próxima ação', data.records.length ? 'Revisar as ofertas e CTAs com suas fontes e registrar um teste próprio.' : 'Registrar e revisar evidências para este recorte.']
  ];
  const items = data.records.map(row => [
    row.company, row.source, reportTime.format(new Date(row.observed_at)), row.details.service, row.details.state, row.details.city,
    row.details.kind, row.payload.offer, row.payload.cta, row.observation_id, row.payload.url
  ].map(value => value ?? unavailable));
  return { context, items };
}

export function sendPdf(res, report) {
  const doc = new PDFDocument({ size: 'A4', margin: 46, info: { Title: 'Aqualife Radar | Relatório' } });
  res.type('application/pdf').attachment('aqualife-radar.pdf');
  doc.pipe(res);
  doc.fillColor('#102944').fontSize(23).text('Aqualife Radar');
  doc.moveDown(0.5).fontSize(11);
  for (const row of report.context) doc.text(row.join(' · ')).moveDown(0.4);
  for (const [company, source, observedOn, service, state, city, kind, offer, cta, id, url] of report.items) {
    if (doc.y > 650) doc.addPage();
    doc.moveDown().fillColor('#102944').font('Helvetica-Bold').text(`${company} | ${kind}`);
    doc.font('Helvetica').fillColor('#344964').fontSize(10).text(`${source} · ${observedOn} · ${service} · ${city}, ${state}`);
    doc.text(`Oferta: ${offer} | CTA: ${cta}`).text(`Observação: ${id}`);
    doc.fillColor('#0038FF').text(url, { link: url, underline: true });
  }
  doc.end();
}
