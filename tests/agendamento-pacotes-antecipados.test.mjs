import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { PLANOS, orcar } from '../src/pricing.js';

const html=readFileSync(new URL('../public/site.html',import.meta.url),'utf8');
const server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
const start=html.indexOf('const REG={',html.indexOf('MOTOR DE PREÇO'));
const end=html.indexOf('/* ── RENDER QUOTE',start);
assert.ok(start>0&&end>start,'Preço do frontend encontrado');
const browserPricing=vm.runInNewContext(html.slice(start,end)+'\n({orcar,PLANOS,FREQUENCIAS})',{}, {timeout:1500});

test('o orçamento frontend corresponde exatamente ao backend em todos os planos e métodos BR',()=>{
  for(const plano of Object.keys(PLANOS))for(const pg of ['pix','cartao','transferencia','cartao_parcelado']){
    const a=orcar('22041001','Rio de Janeiro','freshwater',200,plano,pg);
    const b=browserPricing.orcar('22041001','Rio de Janeiro','freshwater',200,plano,pg);
    assert.equal(b.valor_total,a.valor_total,plano+'/'+pg+' total');
    assert.equal(b.valor_visita,a.valor_visita,plano+'/'+pg+' visita');
    assert.equal(b.total_visitas,a.total_visitas,plano+'/'+pg+' quantidade');
    assert.equal(b.pagamento,a.pagamento,plano+'/'+pg+' pagamento');
  }
});
test('pacotes fixos recebem desconto adicional de 5%, 10%, 20% e não são recorrentes',()=>{
  const durations=[['trimestral',3,.05],['semestral',6,.10],['anual',12,.20]];
  for(const [key,meses,extra] of durations){
    const p=PLANOS[key],q=orcar('22041001','','freshwater',200,key,'cartao');
    assert.equal(p.m,meses);
    assert.equal(p.desc_antecipado,extra);
    assert.equal(q.antecipado,true);
    assert.equal(q.recorrente,false);
    assert.equal(q.parcelas,1);
    assert.equal(q.valor_mensal,0);
    const esperado=Math.round(Math.round(270*(1-p.desc)*(1-extra)*100)/100*p.visitas*100)/100;
    assert.equal(q.valor_total,esperado);
  }
});
test('frequência semanal inclui 4 visitas por ciclo mensal e 13/26/52 por pacote',()=>{
 const q1=orcar('22041001','','freshwater',200,'semanal','pix');
 assert.equal(q1.total_visitas,4);
 assert.equal(q1.recorrente,true);
 for(const [key,n] of [['semanal_trimestral',13],['semanal_semestral',26],['semanal_anual',52]]){
  const q=orcar('22041001','','marine',200,key,'cartao');
  assert.equal(q.total_visitas,n);
  assert.equal(q.frequencia,'semanal');
  assert.equal(q.antecipado,true);
  assert.equal(q.parcelas,1);
 }
});
test('frequência 2x/mês admite pacotes de 3/6/12 meses',()=>{
 for(const [key,n] of [['quinzenal_trimestral',6],['quinzenal_semestral',12],['quinzenal_anual',24]]){
  const q=orcar('22041001','','freshwater',200,key,'pix');
  assert.equal(q.total_visitas,n);
  assert.equal(q.antecipado,true);
 }
 assert.equal(browserPricing.FREQUENCIAS.semanal.planos.length,4);
});
test('pacote integral não pode selecionar cartão parcelado nem receber desconto PIX por cartão',()=>{
 const pix=orcar('22041001','','freshwater',200,'trimestral','pix');
 const forced=orcar('22041001','','freshwater',200,'trimestral','cartao_parcelado');
 assert.equal(forced.pagamento,'pix');
 assert.ok(pix.valor_total < orcar('22041001','','freshwater',200,'trimestral','cartao').valor_total);
 assert.match(server,/if \(planoInfo.antecipado && !\["pix","cartao"\].includes\(forma_pagamento\)\)/);
 assert.match(server,/parcelasMax: planoInfo.antecipado \? 1/);
 assert.match(server,/apenasPix: Boolean\(planoInfo.antecipado && forma_pagamento === "pix"\)/);
});
test('formulário exige termo de serviço e checkout não usa valor do cliente',()=>{
 assert.match(html,/id="aceiteTermoAgenda"/);
 assert.match(html,/aceite_termo: true/);
 assert.match(server,/const q = orcarPreco\(/);
 assert.match(server,/Math.round\(\(planoInfo.recorrente \? q.valor_mensal : q.valor_total\) \* 100\)/);
});
test('JavaScript inline do agendamento compila',()=>{
 const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
 const booking=scripts.find(x=>x[1].includes('const FREQUENCIAS='));
 assert.ok(booking,'Script da calculadora presente');
 assert.doesNotThrow(()=>new vm.Script(booking[1]));
});
