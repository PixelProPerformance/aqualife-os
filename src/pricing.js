/**
 * AQUALIFE OS — MOTOR DE PREÇO (servidor)
 * ================================================================
 * Porta fiel da lógica de preço do site (pricing v2.0), para que o
 * valor da cobrança seja SEMPRE recalculado no servidor — nunca
 * confiamos no valor enviado pelo navegador (segurança).
 * ================================================================
 */

export const REG = {
  PT: { nome: "Portugal",        moeda: "EUR", sim: "€",  pais: "PT" },
  RJ: { nome: "Rio de Janeiro",  moeda: "BRL", sim: "R$", pais: "BR" },
  SP: { nome: "São Paulo",       moeda: "BRL", sim: "R$", pais: "BR" },
};
const SC = "sob_consulta";

export function rotear(cp, cidade) {
  const d = (cp || "").replace(/\D/g, "");
  if (d.length === 7) return "PT";
  if (d.length === 8) {
    const p = parseInt(d.slice(0, 5), 10);
    if (p >= 20000 && p <= 28999) return "RJ";
    if (p >= 1000  && p <= 19999) return "SP";
    return "outro";
  }
  const c = (cidade || "").toLowerCase();
  if (/lisboa|porto|cascais|sintra|aveiro|ovar|braga|faro|coimbra/.test(c)) return "PT";
  if (/rio de janeiro|niter|b[úu]zios|petr[oó]polis/.test(c)) return "RJ";
  if (/s[ãa]o paulo|campinas|santos|guarulhos|osasco/.test(c)) return "SP";
  return "outro";
}

const PRECOS = {
  BR: {
    freshwater: [[200, 270], [600, 480], [1000, 540], [null, SC]],
    marine:     [[200, 330], [600, 620], [1000, 720], [null, SC]],
    pond:       [[2000, 450], [4000, 650], [10000, 800], [null, SC]],
  },
  PT: {
    freshwater: [[200, 45], [600, 65], [1000, 100], [null, SC]],
    marine:     [[200, 70], [600, 100], [1000, 150], [null, SC]],
    pond:       [[2000, 120], [4000, 180], [10000, 270], [null, SC]],
  },
};
export const TNOME = { freshwater: "Água doce", marine: "Marinho", pond: "Lago" };
export const PLANOS = {
  avulsa:       { nome: "Avulsa",                vm: 1, m: 0,  visitas: 1, desc: 0,   parcelas: 1, frequencia: "avulsa" },
  mensal:       { nome: "Mensal · 1x/mês",       vm: 1, m: 1,  visitas: 1, desc: .05, recorrente: true, frequencia: "mensal" },
  mensal_2x:    { nome: "Mensal · 2x/mês",       vm: 2, m: 1,  visitas: 2, desc: .07, recorrente: true, frequencia: "quinzenal" },
  semanal:      { nome: "Mensal · 1x/semana",    vm: 4, m: 1,  visitas: 4, desc: 0,   recorrente: true, frequencia: "semanal" },
  trimestral:   { nome: "Pacote 3 meses",        vm: 1, m: 3,  visitas: 3,  desc: .12, desc_antecipado: .05, antecipado: true, parcelas: 1, frequencia: "mensal" },
  semestral:    { nome: "Pacote 6 meses",        vm: 1, m: 6,  visitas: 6,  desc: .18, desc_antecipado: .10, antecipado: true, parcelas: 1, frequencia: "mensal" },
  anual:        { nome: "Pacote 12 meses",       vm: 1, m: 12, visitas: 12, desc: .25, desc_antecipado: .20, antecipado: true, parcelas: 1, frequencia: "mensal" },
  quinzenal_trimestral: { nome: "Pacote 3 meses · 2x/mês",  vm: 2, m: 3,  visitas: 6,  desc: .12, desc_antecipado: .05, antecipado: true, parcelas: 1, frequencia: "quinzenal" },
  quinzenal_semestral:  { nome: "Pacote 6 meses · 2x/mês",  vm: 2, m: 6,  visitas: 12, desc: .18, desc_antecipado: .10, antecipado: true, parcelas: 1, frequencia: "quinzenal" },
  quinzenal_anual:      { nome: "Pacote 12 meses · 2x/mês", vm: 2, m: 12, visitas: 24, desc: .25, desc_antecipado: .20, antecipado: true, parcelas: 1, frequencia: "quinzenal" },
  semanal_trimestral:   { nome: "Pacote 3 meses · semanal",  vm: 4, m: 3,  visitas: 13, desc: .12, desc_antecipado: .05, antecipado: true, parcelas: 1, frequencia: "semanal" },
  semanal_semestral:    { nome: "Pacote 6 meses · semanal",  vm: 4, m: 6,  visitas: 26, desc: .18, desc_antecipado: .10, antecipado: true, parcelas: 1, frequencia: "semanal" },
  semanal_anual:        { nome: "Pacote 12 meses · semanal", vm: 4, m: 12, visitas: 52, desc: .25, desc_antecipado: .20, antecipado: true, parcelas: 1, frequencia: "semanal" },
};
export const PACOTES_ANTECIPADOS = Object.freeze(["trimestral", "semestral", "anual",
  "quinzenal_trimestral", "quinzenal_semestral", "quinzenal_anual",
  "semanal_trimestral", "semanal_semestral", "semanal_anual"]);
const PGTOS = {
  BR: {
    pix:              { nome: "PIX",                   aj: -.05, tag: "mais barato" },
    transferencia:    { nome: "Transferência / boleto", aj: -.03 },
    cartao:           { nome: "Cartão à vista",         aj: 0 },
    cartao_parcelado: { nome: "Cartão parcelado (2-6×)", aj: .05 },
  },
  PT: {
    mbway:         { nome: "MB Way",               aj: -.05, tag: "mais barato" },
    debito_direto: { nome: "Débito direto",        aj: -.04 },
    transferencia: { nome: "Transferência bancária", aj: -.03 },
    cartao:        { nome: "Cartão de crédito",    aj: 0 },
  },
};

function faixa(pais, wt, vol) {
  const t = PRECOS[pais][wt]; let ant = 0;
  for (const [lim, pr] of t) {
    if (lim === null) return [SC, `acima de ${ant} L`];
    if (vol <= lim) return [pr, ant === 0 ? `até ${lim} L` : `${ant}–${lim} L`];
    ant = lim;
  }
  return [SC, "acima da tabela"];
}

/** Calcula o orçamento. Retorna objeto com valores em unidade monetária (não centavos). */
export function orcar(cp, cidade, wt, vol, plano, pgto) {
  const r = rotear(cp, cidade);
  if (!(r in REG)) return { atende: false, regiao: r };
  const info = REG[r], pais = info.pais;
  const p = PLANOS[plano] || PLANOS.avulsa;
  if (!pgto || !(pgto in PGTOS[pais]) || (p.antecipado && pais === "BR" && !["pix","cartao"].includes(pgto)))
    pgto = pais === "BR" ? "pix" : "mbway";
  const pg = PGTOS[pais][pgto];
  const [base, frot] = faixa(pais, wt, vol);

  if (base === SC) return {
    atende: true, sob_consulta: true, regiao: r, regiao_nome: info.nome,
    pais, moeda: info.moeda, sim: info.sim, faixa: frot,
    aviso: `${TNOME[wt]} ${frot}, projeto sob medida.`,
  };

  let acc = base;
  if (p.desc > 0) acc += -acc * p.desc;
  // Desconto adicional de 5/10/20% só para pacotes integralmente antecipados.
  // Aplicado sequencialmente, preservando os descontos de compromisso existentes.
  if (p.antecipado) acc += -acc * p.desc_antecipado;
  if (pg.aj !== 0) acc += acc * pg.aj;
  const visita = Math.round(acc * 100) / 100;
  const visitas = p.visitas || (p.m ? p.vm * p.m : 1);

  return {
    atende: true, sob_consulta: false, regiao: r, regiao_nome: info.nome,
    pais, moeda: info.moeda, sim: info.sim, faixa: frot,
    plano, plano_nome: p.nome, vm: p.vm, meses: p.m,
    frequencia: p.frequencia, total_visitas: visitas,
    antecipado: Boolean(p.antecipado), desconto_antecipado_pct: Math.round((p.desc_antecipado || 0) * 100),
    recorrente: Boolean(p.recorrente),
    parcelas: p.parcelas || 1,
    pagamento: pgto, pagamento_nome: pg.nome,
    valor_visita: visita,
    valor_mensal: p.recorrente ? Math.round(visita * p.vm * 100) / 100 : 0,
    valor_total: Math.round(visita * visitas * 100) / 100,
  };
}
