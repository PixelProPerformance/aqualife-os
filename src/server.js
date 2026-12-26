/**
 * AQUALIFE OS — SERVIDOR RAILWAY
 * ================================================================
 * Versão Railway: sem Supabase, sem RLS. Segurança feita via
 * middleware + queries com filtro por organization_id.
 * A REGRA DE OURO se mantém: o motor DECIDE, a IA só escreve.
 * ================================================================
 */

import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { testarConexao, query, withTransaction } from "./db.js";
import { hashSenha, verificarSenha, gerarToken, exigeLogin, exigeAdmin,
         solicitarRecuperacaoSenha, redefinirSenha, revogarToken, verificarToken } from "./auth.js";
import { getConfig, setConfig, criarPreference, criarPreapproval,
         getPagamento, getPreapproval } from "./mp.js";
import { enviarEmail, emailRecuperacaoSenha, emailConfirmacaoPagamento,
         emailBoasVindasFundador, emailTeste } from "./email.js";
import { orcar as orcarPreco, TNOME as PRICING_TNOME, PLANOS as PRICING_PLANOS } from "./pricing.js";
import { enviarPurchaseCAPI } from "./capi.js";
import { diagnosticar, RULESET_VERSION, FAIXAS } from "./motor/engine.mjs";
import { coletarEventos, visaoGeral, funil, secoes, alertas, contextoInsights, paisDosHeaders } from "./analytics_api.js";
import { TERMO_VERSAO, TERMO_ATUALIZADO, TERMO_TITULO, TERMO_HTML } from "./termo.js";
import { registrarLoja, LOJA_SCHEMA } from "./loja.js";
import { registrarOnboarding } from "./marketplace/onboarding.js";
import { registrarCatalogo } from "./marketplace/catalog.js";
import { registrarCarrinho } from "./marketplace/cart.js";
import { registrarServicos, SERVICOS_SCHEMA } from "./servicos.js";
import { registrarRadar } from "./radar/index.js";
import { startRadarJobs } from "./radar/jobs.js";
import { registrarManutencoesManuais } from "./manutencoes-manuais.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Rede de segurança GLOBAL ──────────────────────────────────
// Impede que UM erro não tratado em qualquer rota derrube o servidor inteiro.
// Sem isto, um endpoint com falha (ex.: coluna faltando) mata o processo, o
// Railway reinicia, e o app fica indisponível — o que aparece pro usuário como
// "loop de login". Aqui apenas registamos e seguimos vivos.
process.on("unhandledRejection", (motivo) => {
  console.error("[unhandledRejection]", motivo && motivo.message ? motivo.message : motivo);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err && err.message ? err.message : err);
});

const app = express();
app.set("trust proxy", 1); // atrás do proxy do Railway → req.ip correto

// ── Cabeçalhos de segurança (clickjacking, sniffing, etc.) ──
app.use((req, res, next) => {
  res.setHeader("X-Frame-Options", "SAMEORIGIN");            // anti-clickjacking
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  res.setHeader("X-XSS-Protection", "0");
  if (req.headers["x-forwarded-proto"] === "https")
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  next();
});

// ── Rate limiter simples em memória (por IP+chave) ──
const _rlStore = new Map();
function rateLimit(chave, max, janelaMs) {
  const agora = Date.now();
  const e = _rlStore.get(chave);
  if (!e || agora > e.reset) { _rlStore.set(chave, { count: 1, reset: agora + janelaMs }); return true; }
  if (e.count >= max) return false;
  e.count++; return true;
}
// limpeza periódica para não vazar memória
setInterval(() => { const t = Date.now(); for (const [k, v] of _rlStore) if (t > v.reset) _rlStore.delete(k); }, 10 * 60 * 1000).unref?.();
function ipDe(req) { return (req.headers["x-forwarded-for"]?.split(",")[0]?.trim()) || req.ip || "?"; }
// Purga periódica de tokens revogados já expirados (a cada 6h)
setInterval(() => { query("DELETE FROM revoked_token WHERE expires_at < NOW()").catch(() => {}); }, 6 * 3600 * 1000).unref?.();

const IA_KEY = process.env.ANTHROPIC_API_KEY?.trim();
import multer from "multer";
import { mkdirSync, readFile } from "fs";
import crypto from "crypto";

// Verifica a assinatura (x-signature) do webhook do Mercado Pago.
// Retorna true se válida OU se não houver segredo configurado (fail-open p/ não quebrar
// ambientes ainda sem segredo). Com segredo configurado, rejeita chamadas forjadas.
function verificarAssinaturaMP(req, secret, dataId) {
  if (!secret) return true; // sem segredo → não dá para verificar
  try {
    const sig = req.headers["x-signature"] || "";
    const reqId = req.headers["x-request-id"] || "";
    const partes = Object.fromEntries(
      sig.split(",").map(p => p.split("=").map(s => s.trim()))
    );
    const ts = partes.ts, v1 = partes.v1;
    if (!ts || !v1) return false;
    const manifest = `id:${dataId};request-id:${reqId};ts:${ts};`;
    const esperado = crypto.createHmac("sha256", secret).update(manifest).digest("hex");
    const a = Buffer.from(esperado, "hex"), b = Buffer.from(v1, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

// Pasta de uploads (criada automaticamente)
const UPLOADS_DIR = "./public/uploads";
mkdirSync(UPLOADS_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = file.originalname.split(".").pop();
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024, files: 10 }, // 10MB, 10 fotos
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Apenas imagens são permitidas"));
  },
});

// Upload de PDF (materiais de aula do Academy) — até 25MB, um arquivo
const uploadPdf = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = file.mimetype === "application/pdf" ||
               file.originalname.toLowerCase().endsWith(".pdf");
    cb(ok ? null : new Error("Apenas arquivos PDF são permitidos"), ok);
  },
});
// Wrapper que transforma erros do multer (tipo/tamanho) em 400 amigável
function receberPdf(campo) {
  return (req, res, next) => uploadPdf.single(campo)(req, res, (err) => {
    if (err) return res.status(400).json({ erro: err.message || "falha no upload do PDF" });
    next();
  });
}



// CORS — permitir domínio próprio (com e sem www) e Railway
app.use((req, res, next) => {
  const allowed = [
    "https://aqualifeaquarismo.com",
    "https://www.aqualifeaquarismo.com",
    "https://app.aqualifeaquarismo.com",
    "http://aqualifeaquarismo.com",
    "http://www.aqualifeaquarismo.com",
    "https://aqualife-os-production.up.railway.app",
  ];
  const origin = req.headers.origin;
  if (!origin || allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "2mb" }));

// ── Injeta o widget da Aqualife IA em TODAS as páginas .html servidas ──
// (assim não é preciso editar cada arquivo; o widget só aparece para logados)
const _PUBLIC_DIR = path.join(__dirname, "../public");
app.get(/\.html$/i, (req, res, next) => {
  const fp = path.normalize(path.join(_PUBLIC_DIR, decodeURIComponent(req.path)));
  if (!fp.startsWith(_PUBLIC_DIR)) return next();
  readFile(fp, "utf8", (err, html) => {
    if (err) return next();
    let out = html;
    if (!html.includes("/js/ia-widget.js")) {
      const tag = '<script src="/js/ia-widget.js" defer></script>';
      out = html.includes("</body>") ? html.replace("</body>", tag + "\n</body>") : html + tag;
    }
    res.set("Cache-Control", "no-cache");
    res.type("html").send(out);
  });
});

app.use(express.static(path.join(__dirname, "../public")));



// ============================================================
// ENCICLOPÉDIA — ESPÉCIES (público, sem login)
// ============================================================
// Dados embutidos directamente — sem dependência de ficheiros externos
// Gerado automaticamente — 286 espécies, 38 incompatibilidades
const _ESPECIES  = [{"id":"neon-cardinal","categoria":"agua-doce","nome_comum":"Neon-cardinal","nome_cientifico":"Paracheirodon axelrodi","temp_min":23.0,"temp_max":27.0,"ph_min":4.5,"ph_max":6.8,"gh_min":1.0,"gh_max":6.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":10.0,"erros_comuns":"Manter em água alcalina, cardume pequeno (<8), iluminação intensa, aclimatação rápida","sinais_estresse":"Perda da coloração azul/vermelha, isolamento, respiração acelerada, permanência no fundo","notas":null,"foto_url":"/images/especies/Neon-cardinal.png","slug":"neon-cardinal"},{"id":"neon-tetra","categoria":"agua-doce","nome_comum":"Neon-tetra","nome_cientifico":"Paracheirodon innesi","temp_min":21.0,"temp_max":27.0,"ph_min":5.0,"ph_max":7.0,"gh_min":1.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":10.0,"erros_comuns":"Temperatura acima de 27°C por longos períodos, pH elevado, introdução em aquário recém-montado","sinais_estresse":"Cores apagadas, natação errática, emagrecimento, suscetibilidade à Doença do Neon","notas":null,"foto_url":"/images/especies/Neon-tetra.jfif","slug":"neon-tetra"},{"id":"neon-verde","categoria":"agua-doce","nome_comum":"Neon-verde","nome_cientifico":"Paracheirodon simulans","temp_min":24.0,"temp_max":28.0,"ph_min":4.0,"ph_max":6.5,"gh_min":1.0,"gh_max":4.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":3.5,"temperamento":"pacifico","cardume_min":10.0,"erros_comuns":"Correnteza forte, iluminação intensa, poucos esconderijos","sinais_estresse":"Cardume disperso, perda do brilho verde, apatia","notas":null,"foto_url":"","slug":"neon-verde"},{"id":"tetra-negro","categoria":"agua-doce","nome_comum":"Tetra-negro","nome_cientifico":"Gymnocorymbus ternetzi","temp_min":22.0,"temp_max":28.0,"ph_min":5.8,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cardume pequeno, mistura com peixes de nadadeiras longas, superlotação","sinais_estresse":"Mordidas entre indivíduos, nadadeiras fechadas, perseguições constantes","notas":null,"foto_url":"/images/especies/Tetra-negro.jfif","slug":"tetra-negro"},{"id":"tetra-limao","categoria":"agua-doce","nome_comum":"Tetra-limao","nome_cientifico":"Hyphessobrycon pulchripinnis","temp_min":23.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água muito dura, ausência de vegetação, poucos indivíduos","sinais_estresse":"Amarelecimento reduzido, timidez excessiva, permanência escondido","notas":null,"foto_url":"/images/especies/Tetra-limao.jpg","slug":"tetra-limao"},{"id":"tetra-rummy-nose","categoria":"agua-doce","nome_comum":"Tetra-rummy-nose","nome_cientifico":"Hemigrammus rhodostomus","temp_min":24.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":8.0,"erros_comuns":"Oscilações de parâmetros, aquário recém-ciclado, nitrato elevado","sinais_estresse":"Cabeça perde a coloração vermelha, cardume desorganizado, respiração rápida","notas":null,"foto_url":"","slug":"tetra-rummy-nose"},{"id":"tetra-serpae","categoria":"agua-doce","nome_comum":"Tetra-serpae","nome_cientifico":"Hyphessobrycon eques","temp_min":23.0,"temp_max":27.0,"ph_min":5.0,"ph_max":7.5,"gh_min":2.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":4.0,"temperamento":"semi_agressivo","cardume_min":6.0,"erros_comuns":"Cardume pequeno, convivência com peixes lentos, falta de espaço","sinais_estresse":"Mordidas em nadadeiras, agressividade elevada, perseguições frequentes","notas":null,"foto_url":"","slug":"tetra-serpae"},{"id":"tetra-diamante","categoria":"agua-doce","nome_comum":"Tetra-diamante","nome_cientifico":"Moenkhausia pittieri","temp_min":24.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água muito clara, ausência de plantas, alimentação pobre","sinais_estresse":"Escamas sem brilho, coloração opaca, comportamento retraído","notas":null,"foto_url":"","slug":"tetra-diamante"},{"id":"tetra-imperador","categoria":"agua-doce","nome_comum":"Tetra-imperador","nome_cientifico":"Nematobrycon palmeri","temp_min":23.0,"temp_max":27.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Excesso de machos, pouco espaço territorial, iluminação intensa","sinais_estresse":"Disputas constantes, perda do brilho ocular, nadadeiras fechadas","notas":null,"foto_url":"/images/especies/Tetra-imperador.png","slug":"tetra-imperador"},{"id":"tetra-congo","categoria":"agua-doce","nome_comum":"Tetra-congo","nome_cientifico":"Phenacogrammus interruptus","temp_min":23.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":8.5,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário pequeno, pouca oxigenação, água dura em excesso","sinais_estresse":"Cores desbotadas, cauda retraída, dificuldade para nadar","notas":null,"foto_url":"","slug":"tetra-congo"},{"id":"tetra-bandeira","categoria":"agua-doce","nome_comum":"Tetra-bandeira","nome_cientifico":"Hyphessobrycon columbianus","temp_min":22.0,"temp_max":27.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cardume reduzido, alimentação insuficiente, mistura com espécies muito pequenas","sinais_estresse":"Beliscões, perseguições, comportamento hiperativo","notas":null,"foto_url":"","slug":"tetra-bandeira"},{"id":"tetra-pinguim","categoria":"agua-doce","nome_comum":"Tetra-pinguim","nome_cientifico":"Thayeria boehlkei","temp_min":22.0,"temp_max":28.0,"ph_min":5.8,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário curto, poucos indivíduos, correnteza muito fraca","sinais_estresse":"Cardume desorganizado, perda da inclinação característica ao nadar","notas":null,"foto_url":"/images/especies/Tetra-pinguim.png","slug":"tetra-pinguim"},{"id":"tetra-fantasma-negro","categoria":"agua-doce","nome_comum":"Tetra-fantasma-negro","nome_cientifico":"Hyphessobrycon megalopterus","temp_min":22.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":4.5,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Poucos esconderijos, excesso de machos, água alcalina","sinais_estresse":"Nadadeiras fechadas, coloração escura excessiva, isolamento","notas":null,"foto_url":"/images/especies/Tetra-fantasma-negro.png","slug":"tetra-fantasma-negro"},{"id":"tetra-fantasma-vermelho","categoria":"agua-doce","nome_comum":"Tetra-fantasma-vermelho","nome_cientifico":"Hyphessobrycon sweglesi","temp_min":22.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água dura, iluminação intensa, aquário pouco plantado","sinais_estresse":"Vermelho desbotado, perda do apetite, comportamento tímido","notas":null,"foto_url":"","slug":"tetra-fantasma-vermelho"},{"id":"tetra-glowlight","categoria":"agua-doce","nome_comum":"Tetra-glowlight","nome_cientifico":"Hemigrammus erythrozonus","temp_min":24.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":2.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água alcalina, iluminação intensa, cardume pequeno","sinais_estresse":"Faixa laranja apagada, permanência escondido, pouca atividade","notas":null,"foto_url":"/images/especies/Tetra-glowlight.png","slug":"tetra-glowlight"},{"id":"tetra-cabeca-e-cauda","categoria":"agua-doce","nome_comum":"Tetra-cabeca-e-cauda","nome_cientifico":"Hemigrammus ocellifer","temp_min":22.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":4.5,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Qualidade da água inadequada, poucos indivíduos, superpopulação","sinais_estresse":"Mancha caudal menos evidente, perda do brilho, natação irregular","notas":null,"foto_url":"","slug":"tetra-cabeca-e-cauda"},{"id":"tetra-cardeal-verde","categoria":"agua-doce","nome_comum":"Tetra-cardeal-verde","nome_cientifico":"Hemigrammus hyanuary","temp_min":23.0,"temp_max":27.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":8.0,"erros_comuns":"Temperaturas baixas (<24°C), água alcalina, iluminação intensa","sinais_estresse":"Faixa verde pouco brilhante, cardume disperso, apatia","notas":null,"foto_url":"","slug":"tetra-cardeal-verde"},{"id":"peixe-machado","categoria":"agua-doce","nome_comum":"Peixe-machado","nome_cientifico":"Carnegiella strigata","temp_min":24.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário sem tampa, correnteza forte, cardume pequeno, pouca vegetação flutuante","sinais_estresse":"Saltos frequentes, permanência imóvel na superfície, perda de apetite","notas":null,"foto_url":"","slug":"peixe-machado"},{"id":"peixe-lapis","categoria":"agua-doce","nome_comum":"Peixe-lapis","nome_cientifico":"Nannostomus beckfordi","temp_min":24.0,"temp_max":28.0,"ph_min":5.0,"ph_max":7.0,"gh_min":1.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água alcalina, iluminação intensa, poucos esconderijos","sinais_estresse":"Coloração apagada, isolamento, pouca atividade","notas":null,"foto_url":"/images/especies/Peixe-lapis.jpg","slug":"peixe-lapis"},{"id":"tetra-vampiro","categoria":"agua-doce","nome_comum":"Tetra-vampiro","nome_cientifico":"Hydrolycus scomberoides","temp_min":23.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.0,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":1000.0,"tamanho_adulto":45.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação inadequada, pouca oxigenação","sinais_estresse":"Colisões contra o vidro, respiração acelerada, perda de apetite","notas":null,"foto_url":"","slug":"tetra-vampiro"},{"id":"piranha-vermelha","categoria":"agua-doce","nome_comum":"Piranha-vermelha","nome_cientifico":"Pygocentrus nattereri","temp_min":24.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":30.0,"temperamento":"agressivo","cardume_min":4.0,"erros_comuns":"Grupo pequeno, alimentação insuficiente, espaço reduzido","sinais_estresse":"Mordidas entre indivíduos, comportamento extremamente agressivo, coloração escura","notas":null,"foto_url":"/images/especies/Piranha-vermelha.png","slug":"piranha-vermelha"},{"id":"ramirezi","categoria":"agua-doce","nome_comum":"Ramirezi","nome_cientifico":"Mikrogeophagus ramirezi","temp_min":25.0,"temp_max":30.0,"ph_min":5.0,"ph_max":7.0,"gh_min":1.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Temperatura baixa, nitrato elevado, aquário recém-ciclado","sinais_estresse":"Escurecimento do corpo, nadadeiras fechadas, apatia, perda de apetite","notas":null,"foto_url":"/images/especies/Ramirezi.png","slug":"ramirezi"},{"id":"ramirezi-boliviano","categoria":"agua-doce","nome_comum":"Ramirezi-boliviano","nome_cientifico":"Mikrogeophagus altispinosus","temp_min":23.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Água muito dura, falta de esconderijos","sinais_estresse":"Coloração apagada, isolamento, pouca interação","notas":null,"foto_url":"","slug":"ramirezi-boliviano"},{"id":"apistogramma-cacatuoides","categoria":"agua-doce","nome_comum":"Apistogramma-cacatuoides","nome_cientifico":"Apistogramma cacatuoides","temp_min":24.0,"temp_max":29.0,"ph_min":5.5,"ph_max":7.5,"gh_min":2.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Ausência de cavernas, excesso de machos, aquário pequeno","sinais_estresse":"Disputas territoriais, nadadeiras fechadas, fêmeas escondidas","notas":null,"foto_url":"/images/especies/Apistogramma-cacatuoides.jpg","slug":"apistogramma-cacatuoides"},{"id":"apistogramma-agassizii","categoria":"agua-doce","nome_comum":"Apistogramma-agassizii","nome_cientifico":"Apistogramma agassizii","temp_min":24.0,"temp_max":29.0,"ph_min":5.0,"ph_max":6.5,"gh_min":1.0,"gh_max":6.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Água alcalina, poucos refúgios, iluminação intensa","sinais_estresse":"Estresse territorial, perda das cores, pouca alimentação","notas":null,"foto_url":"/images/especies/Apistogramma-agassizii.jpg","slug":"apistogramma-agassizii"},{"id":"apistogramma-borellii","categoria":"agua-doce","nome_comum":"Apistogramma-borellii","nome_cientifico":"Apistogramma borellii","temp_min":22.0,"temp_max":27.0,"ph_min":5.5,"ph_max":7.5,"gh_min":2.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Temperatura elevada por longos períodos, pouca vegetação","sinais_estresse":"Falta de reprodução, apatia, isolamento","notas":null,"foto_url":"","slug":"apistogramma-borellii"},{"id":"acara-disco","categoria":"agua-doce","nome_comum":"Acara-disco","nome_cientifico":"Symphysodon aequifasciatus","temp_min":27.0,"temp_max":30.0,"ph_min":5.5,"ph_max":7.0,"gh_min":1.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":20.0,"temperamento":"pacifico","cardume_min":5.0,"erros_comuns":"Oscilação de temperatura, água velha, alimentação inadequada","sinais_estresse":"Corpo escurecido, fezes brancas, isolamento, respiração rápida","notas":null,"foto_url":"/images/especies/Acara-disco.png","slug":"acara-disco"},{"id":"acara-bandeira","categoria":"agua-doce","nome_comum":"Acara-bandeira","nome_cientifico":"Pterophyllum scalare","temp_min":24.0,"temp_max":29.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":15.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário baixo, mistura com peixes mordedores, poucos esconderijos","sinais_estresse":"Nadadeiras fechadas, agressividade excessiva, isolamento","notas":null,"foto_url":"/images/especies/Acara-bandeira.png","slug":"acara-bandeira"},{"id":"acara-bandeira-altum","categoria":"agua-doce","nome_comum":"Acara-bandeira-altum","nome_cientifico":"Pterophyllum altum","temp_min":27.0,"temp_max":31.0,"ph_min":4.5,"ph_max":6.0,"gh_min":1.0,"gh_max":5.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":18.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Água alcalina, aquário baixo, parâmetros instáveis","sinais_estresse":"Estresse respiratório, perda da postura elegante, coloração opaca","notas":null,"foto_url":"/images/especies/Acara-bandeira-altum.jpg","slug":"acara-bandeira-altum"},{"id":"kribensis","categoria":"agua-doce","nome_comum":"Kribensis","nome_cientifico":"Pelvicachromis pulcher","temp_min":24.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"semi_agressivo","cardume_min":2.0,"erros_comuns":"Poucos esconderijos, excesso de casais","sinais_estresse":"Disputas territoriais, escavações excessivas, perseguições","notas":null,"foto_url":"/images/especies/Kribensis.jpg","slug":"kribensis"},{"id":"oscar","categoria":"agua-doce","nome_comum":"Oscar","nome_cientifico":"Astronotus ocellatus","temp_min":23.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":35.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, filtragem insuficiente, superalimentação","sinais_estresse":"Buracos na cabeça (HLLE), perda de apetite, agressividade","notas":null,"foto_url":"/images/especies/Oscar.png","slug":"oscar"},{"id":"acara-azul","categoria":"agua-doce","nome_comum":"Acara-azul","nome_cientifico":"Andinoacara pulcher","temp_min":22.0,"temp_max":28.0,"ph_min":6.5,"ph_max":8.0,"gh_min":6.0,"gh_max":18.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":15.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Espaço reduzido, mistura com peixes pequenos","sinais_estresse":"Territorialismo intenso, perseguições, escavação constante","notas":null,"foto_url":"/images/especies/Acara-azul.jpg","slug":"acara-azul"},{"id":"jack-dempsey","categoria":"agua-doce","nome_comum":"Jack-dempsey","nome_cientifico":"Rocio octofasciata","temp_min":22.0,"temp_max":28.0,"ph_min":6.5,"ph_max":8.0,"gh_min":6.0,"gh_max":18.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":20.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Pouco espaço, esconderijos insuficientes","sinais_estresse":"Escurecimento, agressividade elevada, recusa alimentar","notas":null,"foto_url":"/images/especies/Jack-dempsey.png","slug":"jack-dempsey"},{"id":"ciclideo-joia","categoria":"agua-doce","nome_comum":"Ciclideo-joia","nome_cientifico":"Hemichromis bimaculatus","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.8,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":12.0,"temperamento":"agressivo","cardume_min":2.0,"erros_comuns":"Aquário comunitário, poucos territórios","sinais_estresse":"Ataques constantes, coloração muito escura, estresse dos companheiros","notas":null,"foto_url":"/images/especies/Ciclideo-joia.png","slug":"ciclideo-joia"},{"id":"severum","categoria":"agua-doce","nome_comum":"Severum","nome_cientifico":"Heros severus","temp_min":23.0,"temp_max":29.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":250.0,"tamanho_adulto":20.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Alimentação pobre em vegetais, aquário pequeno","sinais_estresse":"Escurecimento, perda de apetite, comportamento retraído","notas":null,"foto_url":"/images/especies/Severum.png","slug":"severum"},{"id":"bocca-de-fogo","categoria":"agua-doce","nome_comum":"Bocca-de-fogo","nome_cientifico":"Thorichthys meeki","temp_min":23.0,"temp_max":28.0,"ph_min":6.5,"ph_max":8.0,"gh_min":8.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":15.0,"temperamento":"semi_agressivo","cardume_min":2.0,"erros_comuns":"Falta de território, substrato inadequado","sinais_estresse":"Exibição exagerada das brânquias, perseguições, estresse territorial","notas":null,"foto_url":"/images/especies/Bocca-de-fogo.png","slug":"bocca-de-fogo"},{"id":"coridora-bronze","categoria":"agua-doce","nome_comum":"Coridora-bronze","nome_cientifico":"Corydoras aeneus","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.8,"gh_min":4.0,"gh_max":16.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cascalho grosso, manutenção isolada","sinais_estresse":"Barbilhões desgastados, pouca atividade, respiração frequente na superfície","notas":null,"foto_url":"/images/especies/Coridora-bronze.png","slug":"coridora-bronze"},{"id":"coridora-panda","categoria":"agua-doce","nome_comum":"Coridora-panda","nome_cientifico":"Corydoras panda","temp_min":20.0,"temp_max":25.0,"ph_min":6.0,"ph_max":7.4,"gh_min":2.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Temperatura alta (>27°C), fundo abrasivo","sinais_estresse":"Perda dos barbilhões, letargia, emagrecimento","notas":null,"foto_url":"/images/especies/Coridora-panda.png","slug":"coridora-panda"},{"id":"coridora-julii","categoria":"agua-doce","nome_comum":"Coridora-julii","nome_cientifico":"Corydoras julii","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário sujo, substrato inadequado","sinais_estresse":"Barbilhões lesionados, pouca alimentação","notas":null,"foto_url":"/images/especies/Coridora-julii.png","slug":"coridora-julii"},{"id":"coridora-sterbai","categoria":"agua-doce","nome_comum":"Coridora-sterbai","nome_cientifico":"Corydoras sterbai","temp_min":24.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.6,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Pouca oxigenação, nitrato elevado","sinais_estresse":"Respiração rápida, permanência na superfície","notas":null,"foto_url":"/images/especies/Coridora-sterbai.png","slug":"coridora-sterbai"},{"id":"coridora-pigmeu","categoria":"agua-doce","nome_comum":"Coridora-pigmeu","nome_cientifico":"Corydoras pygmaeus","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":2.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":3.0,"temperamento":"pacifico","cardume_min":10.0,"erros_comuns":"Grupo pequeno, peixes grandes como companheiros","sinais_estresse":"Timidez extrema, cardume disperso","notas":null,"foto_url":"/images/especies/Coridora-pigmeu.png","slug":"coridora-pigmeu"},{"id":"coridora-leopardo","categoria":"agua-doce","nome_comum":"Coridora-leopardo","nome_cientifico":"Corydoras trilineatus","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cascalho cortante, pouca circulação","sinais_estresse":"Lesões nos barbilhões, pouca atividade","notas":null,"foto_url":"/images/especies/Coridora-leopardo.png","slug":"coridora-leopardo"},{"id":"cascudo-otocinclus","categoria":"agua-doce","nome_comum":"Cascudo-otocinclus","nome_cientifico":"Otocinclus affinis","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Introdução em aquário novo, falta de biofilme e algas","sinais_estresse":"Abdômen afundado, emagrecimento, mortalidade rápida","notas":null,"foto_url":"/images/especies/Coridora-sterbai.png","slug":"cascudo-otocinclus"},{"id":"cascudo-ancistrus","categoria":"agua-doce","nome_comum":"Cascudo-ancistrus","nome_cientifico":"Ancistrus cirrhosus","temp_min":22.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":12.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Pouca madeira, alimentação apenas com algas","sinais_estresse":"Abdômen fino, crescimento lento, perda de apetite","notas":null,"foto_url":"/images/especies/Cascudo-ancistrus.png","slug":"cascudo-ancistrus"},{"id":"cascudo-comum","categoria":"agua-doce","nome_comum":"Cascudo-comum","nome_cientifico":"Hypostomus plecostomus","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":45.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pequeno, filtragem insuficiente","sinais_estresse":"Crescimento deformado, letargia, baixa oxigenação","notas":null,"foto_url":"/images/especies/Cascudo-comum.png","slug":"cascudo-comum"},{"id":"cascudo-zebra","categoria":"agua-doce","nome_comum":"Cascudo-zebra","nome_cientifico":"Hypancistrus zebra","temp_min":26.0,"temp_max":30.0,"ph_min":6.0,"ph_max":7.0,"gh_min":2.0,"gh_max":8.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":9.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Temperatura baixa, pouca correnteza, oxigenação insuficiente","sinais_estresse":"Respiração acelerada, perda de apetite, permanência escondido","notas":null,"foto_url":"/images/especies/Cascudo-zebra.jpg","slug":"cascudo-zebra"},{"id":"limpa-vidro-siames","categoria":"agua-doce","nome_comum":"Limpa-vidro-siamês","nome_cientifico":"Crossocheilus oblongus","temp_min":23.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":15.0,"temperamento":"pacifico","cardume_min":4.0,"erros_comuns":"Aquário pequeno, falta de algas naturais, alimentação insuficiente, convivência com peixes agressivos","sinais_estresse":"Emagrecimento, perda de atividade, permanência escondido, disputas territoriais","notas":null,"foto_url":"/images/especies/Limpa-vidro-siamês.png","slug":"limpa-vidro-siames"},{"id":"barbo-sumatra","categoria":"agua-doce","nome_comum":"Barbo-sumatra","nome_cientifico":"Puntigrus tetrazona","temp_min":22.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":14.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":7.0,"temperamento":"semi_agressivo","cardume_min":6.0,"erros_comuns":"Cardume pequeno (<8), mistura com peixes de nadadeiras longas, superlotação","sinais_estresse":"Beliscões frequentes, perseguições, coloração apagada, agressividade elevada","notas":null,"foto_url":"/images/especies/Barbo-sumatrapng","slug":"barbo-sumatra"},{"id":"barbo-cereja","categoria":"agua-doce","nome_comum":"Barbo-cereja","nome_cientifico":"Puntius titteya","temp_min":23.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Pouca vegetação, poucos indivíduos, iluminação intensa","sinais_estresse":"Machos perdem o vermelho intenso, isolamento, pouca atividade","notas":null,"foto_url":"/images/especies/Barbo-cereja.png","slug":"barbo-cereja"},{"id":"barbo-rosaceo","categoria":"agua-doce","nome_comum":"Barbo-rosaceo","nome_cientifico":"Pethia conchonius","temp_min":18.0,"temp_max":24.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Temperatura muito elevada, aquário pequeno, grupo reduzido","sinais_estresse":"Coloração opaca, perseguições constantes, perda de apetite","notas":null,"foto_url":"","slug":"barbo-rosaceo"},{"id":"barbo-odessa","categoria":"agua-doce","nome_comum":"Barbo-odessa","nome_cientifico":"Pethia padamya","temp_min":22.0,"temp_max":26.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água de baixa qualidade, poucos exemplares, falta de espaço","sinais_estresse":"Faixa vermelha desbotada, estresse social, nadadeiras retraídas","notas":null,"foto_url":"","slug":"barbo-odessa"},{"id":"barbo-tico-tico","categoria":"agua-doce","nome_comum":"Barbo-tico-tico","nome_cientifico":"Barbodes semifasciolatus","temp_min":20.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cardume pequeno, alimentação pobre, pouca circulação","sinais_estresse":"Hiperatividade, perseguições, coloração menos intensa","notas":null,"foto_url":"","slug":"barbo-tico-tico"},{"id":"danio-zebra","categoria":"agua-doce","nome_comum":"Danio-zebra","nome_cientifico":"Danio rerio","temp_min":18.0,"temp_max":26.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":16.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário curto, correnteza insuficiente, grupo pequeno","sinais_estresse":"Natação errática, cardume desorganizado, perda de apetite","notas":null,"foto_url":"","slug":"danio-zebra"},{"id":"danio-perola","categoria":"agua-doce","nome_comum":"Danio-perola","nome_cientifico":"Danio albolineatus","temp_min":20.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Iluminação excessiva, poucos indivíduos","sinais_estresse":"Brilho reduzido, timidez, permanência nas laterais do aquário","notas":null,"foto_url":"","slug":"danio-perola"},{"id":"danio-leopardo","categoria":"agua-doce","nome_comum":"Danio-leopardo","nome_cientifico":"Danio frankei","temp_min":18.0,"temp_max":25.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário pequeno, água quente em excesso (>28°C)","sinais_estresse":"Hiperatividade seguida de apatia, perda da coloração","notas":null,"foto_url":"","slug":"danio-leopardo"},{"id":"rasbora-arlequim","categoria":"agua-doce","nome_comum":"Rasbora-arlequim","nome_cientifico":"Trigonostigma heteromorpha","temp_min":22.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":2.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":8.0,"erros_comuns":"Água alcalina, grupo pequeno, ausência de plantas","sinais_estresse":"Cardume disperso, perda da mancha triangular, timidez","notas":null,"foto_url":"","slug":"rasbora-arlequim"},{"id":"rasbora-galaxy","categoria":"agua-doce","nome_comum":"Rasbora-galaxy","nome_cientifico":"Danio margaritatus","temp_min":20.0,"temp_max":26.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":2.0,"temperamento":"pacifico","cardume_min":8.0,"erros_comuns":"Aquário comunitário com peixes grandes, iluminação intensa, poucos esconderijos","sinais_estresse":"Machos perdem as cores, permanecem escondidos, redução da atividade","notas":null,"foto_url":"","slug":"rasbora-galaxy"},{"id":"rasbora-brigittae","categoria":"agua-doce","nome_comum":"Rasbora-brigittae","nome_cientifico":"Boraras brigittae","temp_min":24.0,"temp_max":28.0,"ph_min":4.5,"ph_max":6.5,"gh_min":1.0,"gh_max":6.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":2.0,"temperamento":"pacifico","cardume_min":10.0,"erros_comuns":"Correnteza forte, aquário pouco plantado, cardume pequeno","sinais_estresse":"Vermelho apagado, isolamento, dificuldade para competir por alimento","notas":null,"foto_url":"","slug":"rasbora-brigittae"},{"id":"rasbora-escada","categoria":"agua-doce","nome_comum":"Rasbora-escada","nome_cientifico":"Trigonostigma espei","temp_min":23.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":3.0,"temperamento":"pacifico","cardume_min":8.0,"erros_comuns":"Água dura, poucos indivíduos, iluminação intensa","sinais_estresse":"Cardume desorganizado, perda da coloração cobre, pouca movimentação","notas":null,"foto_url":"","slug":"rasbora-escada"},{"id":"betta","categoria":"agua-doce","nome_comum":"Betta","nome_cientifico":"Betta splendens","temp_min":24.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20.0,"tamanho_adulto":7.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Correnteza forte, convivência com peixes agressivos, temperatura baixa","sinais_estresse":"Nadadeiras fechadas, perda das cores, apatia, recusa alimentar","notas":null,"foto_url":"","slug":"betta"},{"id":"gurami-anao","categoria":"agua-doce","nome_comum":"Gurami-anao","nome_cientifico":"Trichogaster lalius","temp_min":24.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Água fria, excesso de machos, pouca vegetação","sinais_estresse":"Escurecimento, respiração acelerada, isolamento","notas":null,"foto_url":"","slug":"gurami-anao"},{"id":"gurami-perola","categoria":"agua-doce","nome_comum":"Gurami-perola","nome_cientifico":"Trichopodus leerii","temp_min":24.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":12.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Aquário sem plantas, iluminação intensa, poucos esconderijos, excesso de machos","sinais_estresse":"Pérolas menos evidentes, timidez, perda do apetite, respiração acelerada","notas":null,"foto_url":"","slug":"gurami-perola"},{"id":"gurami-azul","categoria":"agua-doce","nome_comum":"Gurami-azul","nome_cientifico":"Trichopodus trichopterus","temp_min":23.0,"temp_max":28.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":12.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, superlotação, excesso de machos, correnteza forte","sinais_estresse":"Territorialismo excessivo, perseguições, coloração escurecida, nadadeiras fechadas","notas":null,"foto_url":"","slug":"gurami-azul"},{"id":"gurami-beijador","categoria":"agua-doce","nome_comum":"Gurami-beijador","nome_cientifico":"Helostoma temminckii","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":25.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação pobre em vegetais, filtragem insuficiente","sinais_estresse":"\"Beijos\" agressivos constantes, emagrecimento, perda de atividade, isolamento","notas":null,"foto_url":"","slug":"gurami-beijador"},{"id":"colisa-mel","categoria":"agua-doce","nome_comum":"Colisa-mel","nome_cientifico":"Trichogaster chuna","temp_min":23.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Água alcalina, ausência de plantas flutuantes, correnteza intensa","sinais_estresse":"Machos perdem a coloração nupcial, pouca alimentação, permanência escondido","notas":null,"foto_url":"","slug":"colisa-mel"},{"id":"paraiso","categoria":"agua-doce","nome_comum":"Paraiso","nome_cientifico":"Macropodus opercularis","temp_min":16.0,"temp_max":26.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Convivência com machos da mesma espécie, aquário pequeno, temperatura elevada","sinais_estresse":"Disputas frequentes, nadadeiras danificadas, comportamento extremamente territorial","notas":null,"foto_url":"","slug":"paraiso"},{"id":"guppy","categoria":"agua-doce","nome_comum":"Guppy","nome_cientifico":"Poecilia reticulata","temp_min":22.0,"temp_max":28.0,"ph_min":6.8,"ph_max":7.8,"gh_min":8.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Superpopulação, reprodução descontrolada, pH ácido, má qualidade da água","sinais_estresse":"Cauda fechada, perda das cores, apatia, surgimento de doenças oportunistas","notas":null,"foto_url":"","slug":"guppy"},{"id":"platy","categoria":"agua-doce","nome_comum":"Platy","nome_cientifico":"Xiphophorus maculatus","temp_min":21.0,"temp_max":28.0,"ph_min":7.0,"ph_max":8.2,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Água mole e ácida, excesso de machos, alimentação inadequada","sinais_estresse":"Isolamento, perda do apetite, coloração opaca","notas":null,"foto_url":"","slug":"platy"},{"id":"espada","categoria":"agua-doce","nome_comum":"Espada","nome_cientifico":"Xiphophorus hellerii","temp_min":22.0,"temp_max":28.0,"ph_min":7.0,"ph_max":8.2,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":12.0,"temperamento":"semi_agressivo","cardume_min":3.0,"erros_comuns":"Aquário pequeno, excesso de machos, falta de espaço para natação","sinais_estresse":"Perseguições constantes, espadas danificadas, estresse social","notas":null,"foto_url":"","slug":"espada"},{"id":"molinesia","categoria":"agua-doce","nome_comum":"Molinesia","nome_cientifico":"Poecilia sphenops","temp_min":22.0,"temp_max":28.0,"ph_min":7.0,"ph_max":8.5,"gh_min":10.0,"gh_max":30.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Água ácida, ausência de minerais, alimentação pobre em vegetais","sinais_estresse":"Emagrecimento, fezes finas, letargia, perda da coloração","notas":null,"foto_url":"","slug":"molinesia"},{"id":"molinesia-vela","categoria":"agua-doce","nome_comum":"Molinesia-vela","nome_cientifico":"Poecilia latipinna","temp_min":22.0,"temp_max":28.0,"ph_min":7.5,"ph_max":8.5,"gh_min":12.0,"gh_max":30.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":12.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Aquário pequeno, água pouco mineralizada, baixa oxigenação","sinais_estresse":"Nadadeira dorsal retraída, pouca atividade, crescimento comprometido","notas":null,"foto_url":"","slug":"molinesia-vela"},{"id":"barrigudinho","categoria":"agua-doce","nome_comum":"Barrigudinho","nome_cientifico":"Poecilia vivipara","temp_min":20.0,"temp_max":30.0,"ph_min":7.0,"ph_max":8.5,"gh_min":8.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Água ácida, aquário sem vegetação, alimentação insuficiente","sinais_estresse":"Coloração apagada, baixa reprodução, pouca movimentação","notas":null,"foto_url":"","slug":"barrigudinho"},{"id":"killi-panchax","categoria":"agua-doce","nome_comum":"Killi-panchax","nome_cientifico":"Aplocheilus lineatus","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário sem tampa, convivência com peixes muito pequenos, correnteza intensa","sinais_estresse":"Saltos frequentes, isolamento, perda de apetite","notas":null,"foto_url":"","slug":"killi-panchax"},{"id":"killi-gardneri","categoria":"agua-doce","nome_comum":"Killi-gardneri","nome_cientifico":"Fundulopanchax gardneri","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":6.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Poucos esconderijos, excesso de machos, aquário aberto","sinais_estresse":"Disputas constantes, nadadeiras danificadas, perda da coloração","notas":null,"foto_url":"","slug":"killi-gardneri"},{"id":"peixe-lampada","categoria":"agua-doce","nome_comum":"Peixe-lampada","nome_cientifico":"Aplocheilus panchax","temp_min":20.0,"temp_max":28.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":7.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário destampado, alimentação inadequada, peixes pequenos como companheiros","sinais_estresse":"Saltos, agressividade, pouca atividade","notas":null,"foto_url":"","slug":"peixe-lampada"},{"id":"botia-palhaco","categoria":"agua-doce","nome_comum":"Botia-palhaco","nome_cientifico":"Chromobotia macracanthus","temp_min":24.0,"temp_max":30.0,"ph_min":6.0,"ph_max":7.5,"gh_min":5.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":30.0,"temperamento":"pacifico","cardume_min":5.0,"erros_comuns":"Grupo pequeno (<5), aquário pequeno, ausência de tocas","sinais_estresse":"Perda das cores, isolamento, respiração acelerada, permanência escondido","notas":null,"foto_url":"","slug":"botia-palhaco"},{"id":"botia-zebra","categoria":"agua-doce","nome_comum":"Botia-zebra","nome_cientifico":"Botia striata","temp_min":23.0,"temp_max":27.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":5.0,"erros_comuns":"Grupo pequeno (<5), ausência de esconderijos, substrato abrasivo","sinais_estresse":"Isolamento, respiração acelerada, perda das listras intensas","notas":null,"foto_url":"","slug":"botia-zebra"},{"id":"botia-kuhli","categoria":"agua-doce","nome_comum":"Botia-kuhli","nome_cientifico":"Pangio kuhlii","temp_min":24.0,"temp_max":30.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"pacifico","cardume_min":5.0,"erros_comuns":"Aquário sem areia fina, iluminação intensa, poucos refúgios","sinais_estresse":"Permanecer enterrado constantemente, emagrecimento, pouca atividade noturna","notas":null,"foto_url":"","slug":"botia-kuhli"},{"id":"ciclideo-zebra-malawi","categoria":"agua-doce","nome_comum":"Ciclideo-zebra-malawi","nome_cientifico":"Metriaclima estherae","temp_min":24.0,"temp_max":28.0,"ph_min":7.8,"ph_max":8.6,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":12.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Poucas rochas, mistura inadequada de Mbunas, aquário pequeno","sinais_estresse":"Territorialismo extremo, perseguições, coloração apagada","notas":null,"foto_url":"","slug":"ciclideo-zebra-malawi"},{"id":"ciclideo-yellow","categoria":"agua-doce","nome_comum":"Ciclideo-yellow","nome_cientifico":"Labidochromis caeruleus","temp_min":24.0,"temp_max":28.0,"ph_min":7.8,"ph_max":8.6,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":10.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Água ácida, poucas cavernas, excesso de machos","sinais_estresse":"Amarelo desbotado, isolamento, perda de apetite","notas":null,"foto_url":"","slug":"ciclideo-yellow"},{"id":"ciclideo-frontosa","categoria":"agua-doce","nome_comum":"Ciclideo-frontosa","nome_cientifico":"Cyphotilapia frontosa","temp_min":24.0,"temp_max":27.0,"ph_min":8.0,"ph_max":9.0,"gh_min":12.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":35.0,"temperamento":"semi_agressivo","cardume_min":5.0,"erros_comuns":"Aquário pequeno, iluminação intensa, temperatura elevada","sinais_estresse":"Permanência escondida, coloração escura, respiração acelerada","notas":null,"foto_url":"","slug":"ciclideo-frontosa"},{"id":"ciclideo-julidochromis","categoria":"agua-doce","nome_comum":"Ciclideo-julidochromis","nome_cientifico":"Julidochromis ornatus","temp_min":23.0,"temp_max":27.0,"ph_min":7.8,"ph_max":9.0,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":8.0,"temperamento":"territorial","cardume_min":2.0,"erros_comuns":"Falta de fendas rochosas, excesso de casais","sinais_estresse":"Disputas territoriais, perda das listras, isolamento","notas":null,"foto_url":"","slug":"ciclideo-julidochromis"},{"id":"ciclideo-concha","categoria":"agua-doce","nome_comum":"Ciclideo-concha","nome_cientifico":"Neolamprologus multifasciatus","temp_min":24.0,"temp_max":27.0,"ph_min":7.8,"ph_max":9.0,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":4.0,"temperamento":"territorial","cardume_min":4.0,"erros_comuns":"Poucas conchas, substrato inadequado, poucos indivíduos","sinais_estresse":"Escavação excessiva, permanência escondido nas conchas, pouca alimentação","notas":null,"foto_url":"","slug":"ciclideo-concha"},{"id":"ciclideo-pavao","categoria":"agua-doce","nome_comum":"Ciclideo-pavao","nome_cientifico":"Aulonocara stuartgranti","temp_min":24.0,"temp_max":28.0,"ph_min":7.8,"ph_max":8.6,"gh_min":10.0,"gh_max":25.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":13.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Mistura com Mbunas muito agressivos, poucas áreas abertas","sinais_estresse":"Machos perdem a coloração, isolamento, pouco apetite","notas":null,"foto_url":"","slug":"ciclideo-pavao"},{"id":"peixe-elefante","categoria":"agua-doce","nome_comum":"Peixe-elefante","nome_cientifico":"Gnathonemus petersii","temp_min":23.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":23.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário iluminado, substrato grosso, pouca oferta de alimento vivo","sinais_estresse":"Respiração acelerada, emagrecimento, esconder-se continuamente","notas":null,"foto_url":"","slug":"peixe-elefante"},{"id":"pacu","categoria":"agua-doce","nome_comum":"Pacu","nome_cientifico":"Piaractus mesopotamicus","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":1000.0,"tamanho_adulto":60.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação inadequada, baixa filtragem","sinais_estresse":"Colisões contra os vidros, crescimento deformado, apatia","notas":null,"foto_url":"","slug":"pacu"},{"id":"arowana-prata","categoria":"agua-doce","nome_comum":"Arowana-prata","nome_cientifico":"Osteoglossum bicirrhosum","temp_min":24.0,"temp_max":30.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":1500.0,"tamanho_adulto":90.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário sem tampa, pouco espaço para natação, alimentação monótona","sinais_estresse":"Saltos constantes, mandíbula deformada (\"drop eye\"), perda de apetite","notas":null,"foto_url":"","slug":"arowana-prata"},{"id":"peixe-faca-negro","categoria":"agua-doce","nome_comum":"Peixe-faca-negro","nome_cientifico":"Apteronotus albifrons","temp_min":23.0,"temp_max":28.0,"ph_min":6.0,"ph_max":null,"gh_min":4.0,"gh_max":12.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":50.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Poucos esconderijos, correnteza intensa, iluminação forte","sinais_estresse":"Permanecer escondido o dia todo, emagrecimento, respiração acelerada","notas":null,"foto_url":"","slug":"peixe-faca-negro"},{"id":"bicudo","categoria":"agua-doce","nome_comum":"Bicudo","nome_cientifico":"Boulengerella maculata","temp_min":24.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":500.0,"tamanho_adulto":35.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário curto, sustos frequentes, tampa inadequada","sinais_estresse":"Saltos, colisões, perda de apetite, respiração rápida","notas":null,"foto_url":"","slug":"bicudo"},{"id":"peixe-tigre","categoria":"agua-doce","nome_comum":"Peixe-tigre","nome_cientifico":"Datnioides microlepis","temp_min":24.0,"temp_max":28.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":600.0,"tamanho_adulto":40.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação insuficiente, companheiros inadequados","sinais_estresse":"Escurecimento das barras, isolamento, recusa alimentar","notas":null,"foto_url":"","slug":"peixe-tigre"},{"id":"poliptero","categoria":"agua-doce","nome_comum":"Poliptero","nome_cientifico":"Polypterus senegalus","temp_min":24.0,"temp_max":29.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":30.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário destampado, alimentação insuficiente, substrato inadequado","sinais_estresse":"Permanecer imóvel por longos períodos, emagrecimento, dificuldade respiratória","notas":null,"foto_url":"","slug":"poliptero"},{"id":"camarao-red-cherry","categoria":"agua-doce","nome_comum":"Camarao-red-cherry","nome_cientifico":"Neocaridina davidi","temp_min":18.0,"temp_max":28.0,"ph_min":6.5,"ph_max":8.0,"gh_min":6.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20.0,"tamanho_adulto":3.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cobre na água, peixes predadores, oscilações de pH/GH","sinais_estresse":"Mudança de coloração, mortalidade após muda, pouca reprodução","notas":null,"foto_url":"","slug":"camarao-red-cherry"},{"id":"camarao-amano","categoria":"agua-doce","nome_comum":"Camarao-amano","nome_cientifico":"Caridina multidentata","temp_min":20.0,"temp_max":27.0,"ph_min":6.5,"ph_max":7.8,"gh_min":6.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Falta de biofilme, cobre, baixa oxigenação","sinais_estresse":"Letargia, falhas na muda, perda de transparência","notas":null,"foto_url":"","slug":"camarao-amano"},{"id":"camarao-crystal-red","categoria":"agua-doce","nome_comum":"Camarao-crystal-red","nome_cientifico":"Caridina cantonensis","temp_min":20.0,"temp_max":25.0,"ph_min":5.8,"ph_max":6.8,"gh_min":1.0,"gh_max":4.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":3.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"GH/KH elevados, temperatura alta, mudanças bruscas","sinais_estresse":"Perda do branco intenso, mortalidade durante a ecdise, pouca atividade","notas":null,"foto_url":"","slug":"camarao-crystal-red"},{"id":"caramujo-neritina","categoria":"agua-doce","nome_comum":"Caramujo-neritina","nome_cientifico":"Neritina natalensis","temp_min":22.0,"temp_max":28.0,"ph_min":7.0,"ph_max":8.5,"gh_min":8.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20.0,"tamanho_adulto":2.5,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Água ácida, falta de cálcio, tampa aberta","sinais_estresse":"Casca desgastada, pouca movimentação, retração prolongada","notas":null,"foto_url":"","slug":"caramujo-neritina"},{"id":"caramujo-ampularia","categoria":"agua-doce","nome_comum":"Caramujo-ampularia","nome_cientifico":"Pomacea bridgesii","temp_min":20.0,"temp_max":28.0,"ph_min":7.0,"ph_max":8.0,"gh_min":8.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Água mole, deficiência de cálcio, cobre","sinais_estresse":"Casca corroída, retração constante, perda de apetite","notas":null,"foto_url":"","slug":"caramujo-ampularia"},{"id":"matinho","categoria":"agua-doce","nome_comum":"Matinho","nome_cientifico":"Hyphessobrycon anisitsi","temp_min":18.0,"temp_max":28.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":7.0,"temperamento":"semi_agressivo","cardume_min":6.0,"erros_comuns":"Cardume pequeno, mistura com peixes lentos","sinais_estresse":"Beliscões, perseguições, coloração opaca","notas":null,"foto_url":"","slug":"matinho"},{"id":"tanictis","categoria":"agua-doce","nome_comum":"Tanictis","nome_cientifico":"Tanichthys albonubes","temp_min":16.0,"temp_max":24.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":19.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":4.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Temperatura elevada (>26°C), poucos indivíduos","sinais_estresse":"Cardume disperso, perda das cores, letargia","notas":null,"foto_url":"","slug":"tanictis"},{"id":"peixe-arco-iris-boesemani","categoria":"agua-doce","nome_comum":"Peixe-arco-iris-boesemani","nome_cientifico":"Melanotaenia boesemani","temp_min":25.0,"temp_max":30.0,"ph_min":7.0,"ph_max":8.0,"gh_min":8.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":12.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Aquário pequeno, poucos indivíduos, pouca circulação","sinais_estresse":"Metade azul e laranja desbotadas, pouca atividade","notas":null,"foto_url":"","slug":"peixe-arco-iris-boesemani"},{"id":"peixe-arco-iris-neon","categoria":"agua-doce","nome_comum":"Peixe-arco-iris-neon","nome_cientifico":"Melanotaenia praecox","temp_min":23.0,"temp_max":28.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":15.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cardume reduzido, iluminação intensa sem plantas","sinais_estresse":"Azul metálico apagado, isolamento, timidez","notas":null,"foto_url":"","slug":"peixe-arco-iris-neon"},{"id":"peixe-arco-iris-madagascar","categoria":"agua-doce","nome_comum":"Peixe-arco-iris-madagascar","nome_cientifico":"Bedotia geayi","temp_min":22.0,"temp_max":26.0,"ph_min":7.0,"ph_max":8.0,"gh_min":8.0,"gh_max":20.0,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":9.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Água parada, grupo pequeno, aquário curto","sinais_estresse":"Perda do brilho, respiração acelerada, pouca atividade","notas":null,"foto_url":"","slug":"peixe-arco-iris-madagascar"},{"id":"palhaco-ocellaris","categoria":"marinho","nome_comum":"Palhaco-ocellaris","nome_cientifico":"Amphiprion ocellaris","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":2.0,"erros_comuns":"Introdução sem quarentena, ausência de refúgios, oscilações de salinidade, convivência com espécies agressivas","sinais_estresse":"Respiração acelerada, perda do apetite, coloração opaca, permanência em um canto","notas":null,"foto_url":"/images/especies/Palhaco-ocellaris.png","slug":"palhaco-ocellaris"},{"id":"palhaco-percula","categoria":"marinho","nome_comum":"Palhaco-percula","nome_cientifico":"Amphiprion percula","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":2.0,"erros_comuns":"Aquário recém-montado, temperatura instável, mudanças bruscas de salinidade","sinais_estresse":"Isolamento, escurecimento da coloração, pouca atividade","notas":null,"foto_url":"","slug":"palhaco-percula"},{"id":"palhaco-tomate","categoria":"marinho","nome_comum":"Palhaco-tomate","nome_cientifico":"Amphiprion frenatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":14.0,"temperamento":"agressivo","cardume_min":2.0,"erros_comuns":"Aquário pequeno, mistura com outros palhaços, poucos territórios","sinais_estresse":"Territorialismo excessivo, perseguições, mordidas constantes","notas":null,"foto_url":"/images/especies/Palhaco-tomate.png","slug":"palhaco-tomate"},{"id":"palhaco-clarkii","categoria":"marinho","nome_comum":"Palhaco-clarkii","nome_cientifico":"Amphiprion clarkii","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":15.0,"temperamento":"agressivo","cardume_min":2.0,"erros_comuns":"Introdução simultânea de vários casais, pouco espaço","sinais_estresse":"Agressividade elevada, perseguições, isolamento do indivíduo dominado","notas":null,"foto_url":"/images/especies/Palhaco-clarkii.png","slug":"palhaco-clarkii"},{"id":"palhaco-maroon","categoria":"marinho","nome_comum":"Palhaco-maroon","nome_cientifico":"Premnas biaculeatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":17.0,"temperamento":"agressivo","cardume_min":2.0,"erros_comuns":"Convivência com espécies dóceis, aquário pequeno","sinais_estresse":"Ataques frequentes, mordidas, defesa exagerada do território","notas":null,"foto_url":"/images/especies/Palhaco-maroon.png","slug":"palhaco-maroon"},{"id":"palhaco-skunk","categoria":"marinho","nome_comum":"Palhaco-skunk","nome_cientifico":"Amphiprion akallopisos","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":11.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Iluminação intensa, ausência de esconderijos","sinais_estresse":"Timidez, permanência escondido, perda de apetite","notas":null,"foto_url":"/images/especies/Palhaco-skunk.png","slug":"palhaco-skunk"},{"id":"palhaco-sebae","categoria":"marinho","nome_comum":"Palhaco-sebae","nome_cientifico":"Amphiprion sebae","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":14.0,"temperamento":"semi_agressivo","cardume_min":2.0,"erros_comuns":"Aquário imaturo, baixa qualidade da água","sinais_estresse":"Respiração rápida, perda das faixas escuras, letargia","notas":null,"foto_url":"/images/especies/Palhaco-sebae.png","slug":"palhaco-sebae"},{"id":"donzela-azul","categoria":"marinho","nome_comum":"Donzela-azul","nome_cientifico":"Chrysiptera cyanea","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, excesso de indivíduos, poucos esconderijos","sinais_estresse":"Territorialismo extremo, perseguições constantes, mordidas","notas":null,"foto_url":"/images/especies/Donzela-azul.png","slug":"donzela-azul"},{"id":"donzela-amarela","categoria":"marinho","nome_comum":"Donzela-amarela","nome_cientifico":"Chrysiptera parasema","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":7.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Introdução tardia no aquário, pouca estrutura rochosa","sinais_estresse":"Perda da coloração azul intensa, isolamento","notas":null,"foto_url":"/images/especies/Donzela-amarela.png","slug":"donzela-amarela"},{"id":"donzela-tres-listras","categoria":"marinho","nome_comum":"Donzela-tres-listras","nome_cientifico":"Dascyllus aruanus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":8.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Grupo reduzido, espaço limitado","sinais_estresse":"Ataques frequentes, dominância excessiva, estresse dos demais peixes","notas":null,"foto_url":"/images/especies/Donzela-tres-listras.png","slug":"donzela-tres-listras"},{"id":"donzela-domino","categoria":"marinho","nome_comum":"Donzela-domino","nome_cientifico":"Dascyllus trimaculatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":14.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, excesso de indivíduos","sinais_estresse":"Escurecimento da coloração, agressividade intensa","notas":null,"foto_url":"/images/especies/Donzela-domino.png","slug":"donzela-domino"},{"id":"donzela-verde","categoria":"marinho","nome_comum":"Donzela-verde","nome_cientifico":"Chromis viridis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":6.0,"erros_comuns":"Cardume pequeno, pouca alimentação, baixa circulação","sinais_estresse":"Cardume disperso, perda do verde metálico, isolamento","notas":null,"foto_url":"","slug":"donzela-verde"},{"id":"cirurgiao-patela","categoria":"marinho","nome_comum":"Cirurgiao-patela","nome_cientifico":"Paracanthurus hepatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":31.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pequeno, baixa oferta de algas, quarentena inadequada","sinais_estresse":"Manchas esbranquiçadas (íctio marinho), perda do azul intenso, respiração acelerada","notas":null,"foto_url":"/images/especies/Cirurgiao-patela.png","slug":"cirurgiao-patela"},{"id":"cirurgiao-amarelo","categoria":"marinho","nome_comum":"Cirurgiao-amarelo","nome_cientifico":"Zebrasoma flavescens","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":20.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Pouco espaço para natação, alimentação pobre em algas","sinais_estresse":"Amarelo desbotado, emagrecimento, agressividade","notas":null,"foto_url":"/images/especies/Cirurgiao-amarelo.png","slug":"cirurgiao-amarelo"},{"id":"cirurgiao-sailfin","categoria":"marinho","nome_comum":"Cirurgiao-sailfin","nome_cientifico":"Zebrasoma velifer","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":500.0,"tamanho_adulto":40.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário curto, poucos vegetais na dieta","sinais_estresse":"Nadadeiras retraídas, perda do apetite, pouca atividade","notas":null,"foto_url":"/images/especies/Cirurgiao-sailfin.png","slug":"cirurgiao-sailfin"},{"id":"cirurgiao-branco","categoria":"marinho","nome_comum":"Cirurgiao-branco","nome_cientifico":"Acanthurus leucosternon","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":500.0,"tamanho_adulto":23.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Introdução precoce, parâmetros instáveis, quarentena inadequada","sinais_estresse":"Forte suscetibilidade ao Cryptocaryon (íctio marinho), respiração rápida, perda das cores","notas":null,"foto_url":"","slug":"cirurgiao-branco"},{"id":"cirurgiao-chocolate","categoria":"marinho","nome_comum":"Cirurgiao-chocolate","nome_cientifico":"Acanthurus pyroferus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":25.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, pouca oferta de algas","sinais_estresse":"Coloração apagada, emagrecimento, comportamento territorial","notas":null,"foto_url":"/images/especies/Cirurgiao-chocolate.png","slug":"cirurgiao-chocolate"},{"id":"cirurgiao-naso","categoria":"marinho","nome_comum":"Cirurgiao-naso","nome_cientifico":"Naso lituratus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":600.0,"tamanho_adulto":45.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário insuficiente para seu porte, dieta inadequada","sinais_estresse":"Perda do apetite, emagrecimento, coloração opaca","notas":null,"foto_url":"/images/especies/Cirurgiao-naso.png","slug":"cirurgiao-naso"},{"id":"cirurgiao-kole","categoria":"marinho","nome_comum":"Cirurgiao-kole","nome_cientifico":"Ctenochaetus strigosus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":18.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Falta de biofilme, pouca rocha viva madura","sinais_estresse":"Emagrecimento, raspagem excessiva nas rochas, perda da atividade","notas":null,"foto_url":"","slug":"cirurgiao-kole"},{"id":"cirurgiao-powder-brown","categoria":"marinho","nome_comum":"Cirurgiao-powder-brown","nome_cientifico":"Acanthurus japonicus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":21.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Oscilações de temperatura, baixa oxigenação, estresse no transporte","sinais_estresse":"Respiração acelerada, íctio marinho, perda das cores","notas":null,"foto_url":"/images/especies/Cirurgiao-powder-brown.png","slug":"cirurgiao-powder-brown"},{"id":"anjo-coral","categoria":"marinho","nome_comum":"Anjo-coral","nome_cientifico":"Centropyge bispinosa","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":10.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, pouca rocha viva, alimentação limitada","sinais_estresse":"Mordiscar corais em excesso, perda da coloração, isolamento","notas":null,"foto_url":"/images/especies/Anjo-coral.png","slug":"anjo-coral"},{"id":"anjo-chama","categoria":"marinho","nome_comum":"Anjo-chama","nome_cientifico":"Centropyge loricula","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":10.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, pouca rocha viva, alimentação pouco variada","sinais_estresse":"Vermelho desbotado, mordiscar corais excessivamente, isolamento","notas":null,"foto_url":"/images/especies/Anjo-chama.png","slug":"anjo-chama"},{"id":"anjo-lemonpeel","categoria":"marinho","nome_comum":"Anjo-lemonpeel","nome_cientifico":"Centropyge flavissima","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":250.0,"tamanho_adulto":14.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Pouca oferta de algas e esponjas, aquário imaturo","sinais_estresse":"Amarelo apagado, perda de apetite, esconder-se constantemente","notas":null,"foto_url":"","slug":"anjo-lemonpeel"},{"id":"anjo-frances","categoria":"marinho","nome_comum":"Anjo-frances","nome_cientifico":"Pomacanthus paru","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":800.0,"tamanho_adulto":41.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, dieta pobre em esponjas, baixa filtragem","sinais_estresse":"Escurecimento da coloração, emagrecimento, pouca atividade","notas":null,"foto_url":"","slug":"anjo-frances"},{"id":"anjo-imperador","categoria":"marinho","nome_comum":"Anjo-imperador","nome_cientifico":"Pomacanthus imperator","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":1000.0,"tamanho_adulto":40.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Introdução em aquário recém-montado, espaço insuficiente","sinais_estresse":"Perda da coloração azul e amarela, recusa alimentar, respiração acelerada","notas":null,"foto_url":"/images/especies/Anjo-imperador.png","slug":"anjo-imperador"},{"id":"anjo-koran","categoria":"marinho","nome_comum":"Anjo-koran","nome_cientifico":"Pomacanthus semicirculatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":800.0,"tamanho_adulto":40.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno para adultos, alimentação inadequada","sinais_estresse":"Coloração opaca, crescimento comprometido, agressividade","notas":null,"foto_url":"/images/especies/Anjo-koran.png","slug":"anjo-koran"},{"id":"anjo-regal","categoria":"marinho","nome_comum":"Anjo-regal","nome_cientifico":"Pygoplites diacanthus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":600.0,"tamanho_adulto":25.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário imaturo, pouca rocha viva, dieta inadequada","sinais_estresse":"Recusa alimentar, emagrecimento rápido, isolamento","notas":null,"foto_url":"","slug":"anjo-regal"},{"id":"bodiao-limpador","categoria":"marinho","nome_comum":"Bodiao-limpador","nome_cientifico":"Labroides dimidiatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":11.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário sem peixes suficientes, tentativa de adaptação com dieta artificial","sinais_estresse":"Emagrecimento severo, pouca atividade, mortalidade precoce","notas":null,"foto_url":"/images/especies/Bodiao-limpador.png","slug":"bodiao-limpador"},{"id":"bodiao-seis-linhas","categoria":"marinho","nome_comum":"Bodiao-seis-linhas","nome_cientifico":"Pseudocheilinus hexataenia","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, excesso de peixes tímidos, poucos esconderijos","sinais_estresse":"Perseguições constantes, comportamento hiperterritorial","notas":null,"foto_url":"","slug":"bodiao-seis-linhas"},{"id":"bodiao-melanurus","categoria":"marinho","nome_comum":"Bodiao-melanurus","nome_cientifico":"Halichoeres melanurus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":12.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Substrato inadequado, ausência de areia fina, aquário destampado","sinais_estresse":"Permanecer escondido, dificuldade para enterrar-se, saltos","notas":null,"foto_url":"/images/especies/Bodiao-melanurus.png","slug":"bodiao-melanurus"},{"id":"bodiao-fada","categoria":"marinho","nome_comum":"Bodiao-fada","nome_cientifico":"Cirrhilabrus rubriventralis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário aberto, iluminação intensa, ausência de refúgios","sinais_estresse":"Saltos, perda da coloração, timidez extrema","notas":null,"foto_url":"","slug":"bodiao-fada"},{"id":"bodiao-verde","categoria":"marinho","nome_comum":"Bodiao-verde","nome_cientifico":"Halichoeres chloropterus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":19.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Falta de substrato arenoso, alimentação insuficiente","sinais_estresse":"Permanecer escondido, emagrecimento, perda do brilho","notas":null,"foto_url":"","slug":"bodiao-verde"},{"id":"gobi-mandarim","categoria":"marinho","nome_comum":"Gobi-mandarim","nome_cientifico":"Synchiropus splendidus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":7.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário jovem, ausência de copépodes, competição alimentar","sinais_estresse":"Abdômen afundado, emagrecimento progressivo, pouca atividade","notas":null,"foto_url":"/images/especies/Gobi-mandarim.png","slug":"gobi-mandarim"},{"id":"gobi-watchman-amarelo","categoria":"marinho","nome_comum":"Gobi-watchman-amarelo","nome_cientifico":"Cryptocentrus cinctus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Falta de areia, ausência de tocas, peixes agressivos","sinais_estresse":"Permanecer escondido, perda de apetite, respiração acelerada","notas":null,"foto_url":"/images/especies/Gobi-watchman-amarelo.png","slug":"gobi-watchman-amarelo"},{"id":"gobi-neon","categoria":"marinho","nome_comum":"Gobi-neon","nome_cientifico":"Elacatinus oceanops","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Poucos esconderijos, companheiros agressivos","sinais_estresse":"Isolamento, pouca atividade de limpeza, perda da coloração","notas":null,"foto_url":"","slug":"gobi-neon"},{"id":"gobi-firefish","categoria":"marinho","nome_comum":"Gobi-firefish","nome_cientifico":"Nemateleotris magnifica","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":9.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário sem tampa, poucos esconderijos, peixes agressivos","sinais_estresse":"Saltos, permanência escondido, perda do apetite","notas":null,"foto_url":"/images/especies/Gobi-firefish.png","slug":"gobi-firefish"},{"id":"gobi-diamante","categoria":"marinho","nome_comum":"Gobi-diamante","nome_cientifico":"Valenciennea puellaris","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":15.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Substrato muito grosso, falta de microfauna, aquário recém-montado","sinais_estresse":"Emagrecimento, deixar de peneirar a areia, pouca atividade","notas":null,"foto_url":"","slug":"gobi-diamante"},{"id":"blenio-lawnmower","categoria":"marinho","nome_comum":"Blenio-lawnmower","nome_cientifico":"Salarias fasciatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":14.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Poucas algas naturais, alimentação insuficiente","sinais_estresse":"Abdômen afundado, perda de peso, pouca atividade","notas":null,"foto_url":"","slug":"blenio-lawnmower"},{"id":"blenio-bicolor","categoria":"marinho","nome_comum":"Blenio-bicolor","nome_cientifico":"Ecsenius bicolor","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":10.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Falta de algas, poucas rochas, aquário pequeno","sinais_estresse":"Permanecer escondido, emagrecimento, perda da coloração","notas":null,"foto_url":"/images/especies/Blenio-bicolor.jpg","slug":"blenio-bicolor"},{"id":"cardinal-banggai","categoria":"marinho","nome_comum":"Cardinal-banggai","nome_cientifico":"Pterapogon kauderni","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Poucos esconderijos, grupo incompatível, baixa qualidade da água","sinais_estresse":"Permanecer imóvel, respiração acelerada, perda do apetite","notas":null,"foto_url":"/images/especies/Cardinal-banggai.png","slug":"cardinal-banggai"},{"id":"cardinal-pajama","categoria":"marinho","nome_comum":"Cardinal-pajama","nome_cientifico":"Sphaeramia nematoptera","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Iluminação intensa, ausência de refúgios","sinais_estresse":"Isolamento, pouca alimentação, coloração opaca","notas":null,"foto_url":"/images/especies/Cardinal-pajama.png","slug":"cardinal-pajama"},{"id":"gramma-royal","categoria":"marinho","nome_comum":"Gramma-royal","nome_cientifico":"Gramma loreto","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":8.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Poucas cavernas, convivência com peixes agressivos","sinais_estresse":"Permanecer escondido, perda da coloração roxa, recusa alimentar","notas":null,"foto_url":"/images/especies/Gramma-royal.png","slug":"gramma-royal"},{"id":"basslet-chalk","categoria":"marinho","nome_comum":"Basslet-chalk","nome_cientifico":"Serranus tortugarum","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Poucos esconderijos, aquário pequeno, companheiros agressivos","sinais_estresse":"Permanecer escondido, perda da coloração azul/amarela, recusa alimentar","notas":null,"foto_url":"","slug":"basslet-chalk"},{"id":"anthias-lyretail","categoria":"marinho","nome_comum":"Anthias-lyretail","nome_cientifico":"Pseudanthias squamipinnis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":15.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Alimentação insuficiente (menos de 2–3 vezes ao dia), poucos indivíduos, baixa circulação","sinais_estresse":"Abdômen afundado, coloração opaca, isolamento, respiração acelerada","notas":null,"foto_url":"","slug":"anthias-lyretail"},{"id":"borboleta-copperband","categoria":"marinho","nome_comum":"Borboleta-copperband","nome_cientifico":"Chelmon rostratus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":20.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário recém-montado, falta de alimento natural, competição alimentar","sinais_estresse":"Emagrecimento rápido, recusa alimentar, perda da atividade","notas":null,"foto_url":"/images/especies/Borboleta-copperband.png","slug":"borboleta-copperband"},{"id":"borboleta-raccoon","categoria":"marinho","nome_comum":"Borboleta-raccoon","nome_cientifico":"Chaetodon lunula","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":20.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pequeno, pouca rocha viva, alimentação limitada","sinais_estresse":"Coloração apagada, respiração acelerada, pouca movimentação","notas":null,"foto_url":"","slug":"borboleta-raccoon"},{"id":"borboleta-longnose","categoria":"marinho","nome_comum":"Borboleta-longnose","nome_cientifico":"Forcipiger flavissimus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":22.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário imaturo, dieta inadequada, poucos invertebrados naturais","sinais_estresse":"Abdômen retraído, perda do amarelo intenso, recusa alimentar","notas":null,"foto_url":"","slug":"borboleta-longnose"},{"id":"borboleta-quatro-olhos","categoria":"marinho","nome_comum":"Borboleta-quatro-olhos","nome_cientifico":"Chaetodon capistratus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":15.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Pouca oferta de alimento natural, aquário pequeno","sinais_estresse":"Emagrecimento, perda da falsa mancha ocular, apatia","notas":null,"foto_url":"","slug":"borboleta-quatro-olhos"},{"id":"peixe-gatilho-picasso","categoria":"marinho","nome_comum":"Peixe-gatilho-picasso","nome_cientifico":"Rhinecanthus aculeatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":30.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, convivência com peixes dóceis, alimentação insuficiente","sinais_estresse":"Territorialismo extremo, mordidas, escavação excessiva","notas":null,"foto_url":"","slug":"peixe-gatilho-picasso"},{"id":"peixe-gatilho-niger","categoria":"marinho","nome_comum":"Peixe-gatilho-niger","nome_cientifico":"Odonus niger","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":600.0,"tamanho_adulto":50.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Espaço insuficiente para natação, alimentação pobre","sinais_estresse":"Coloração escura, perda do apetite, comportamento agressivo","notas":null,"foto_url":"/images/especies/Peixe-gatilho-niger.png","slug":"peixe-gatilho-niger"},{"id":"baiacu-valentini","categoria":"marinho","nome_comum":"Baiacu-valentini","nome_cientifico":"Canthigaster valentini","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":11.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Alimentação sem alimentos duros, aquário pequeno","sinais_estresse":"Dentes excessivamente longos, emagrecimento, perda da atividade","notas":null,"foto_url":"/images/especies/Baiacu-valentini.png","slug":"baiacu-valentini"},{"id":"baiacu-porcupine","categoria":"marinho","nome_comum":"Baiacu-porcupine","nome_cientifico":"Diodon holocanthus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":600.0,"tamanho_adulto":50.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Dieta inadequada, aquário pequeno, baixa filtragem","sinais_estresse":"Dificuldade para alimentar-se, dentes crescidos, apatia","notas":null,"foto_url":"","slug":"baiacu-porcupine"},{"id":"peixe-caixa-amarelo","categoria":"marinho","nome_comum":"Peixe-caixa-amarelo","nome_cientifico":"Ostracion cubicus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":500.0,"tamanho_adulto":45.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Estresse intenso, captura inadequada, aquário pequeno","sinais_estresse":"Escurecimento da coloração, perda de apetite, permanência escondido","notas":null,"foto_url":"/images/especies/Peixe-caixa-amarelo.png","slug":"peixe-caixa-amarelo"},{"id":"peixe-leao","categoria":"marinho","nome_comum":"Peixe-leao","nome_cientifico":"Pterois volitans","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":38.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Alimentação exclusivamente com peixes vivos, aquário pequeno","sinais_estresse":"Recusa alimentar, emagrecimento, respiração acelerada","notas":null,"foto_url":"/images/especies/Peixe-leao.png","slug":"peixe-leao"},{"id":"peixe-leao-anao","categoria":"marinho","nome_comum":"Peixe-leao-anao","nome_cientifico":"Dendrochirus zebra","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":25.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Falta de esconderijos, iluminação intensa","sinais_estresse":"Permanecer imóvel constantemente, perda do apetite","notas":null,"foto_url":"","slug":"peixe-leao-anao"},{"id":"foxface","categoria":"marinho","nome_comum":"Foxface","nome_cientifico":"Siganus vulpinus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":24.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Pouca oferta de algas, aquário pequeno, estresse social","sinais_estresse":"Corpo escurecido ou com manchas marrons, espinhos dorsais constantemente erguidos, perda do apetite","notas":null,"foto_url":"/images/especies/Foxface.png","slug":"foxface"},{"id":"coelho-magnifico","categoria":"marinho","nome_comum":"Coelho-magnifico","nome_cientifico":"Siganus magnificus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":500.0,"tamanho_adulto":24.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Alimentação pobre em vegetais, baixa oxigenação","sinais_estresse":"Escurecimento da coloração, pouca atividade, emagrecimento","notas":null,"foto_url":"","slug":"coelho-magnifico"},{"id":"cavalo-marinho","categoria":"marinho","nome_comum":"Cavalo-marinho","nome_cientifico":"Hippocampus erectus","temp_min":22.0,"temp_max":26.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":15.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Correnteza intensa, competição alimentar, temperatura elevada","sinais_estresse":"Permanecer sem se fixar, emagrecimento, respiração acelerada","notas":null,"foto_url":"/images/especies/Cavalo-marinho.png","slug":"cavalo-marinho"},{"id":"cavalo-marinho-anao","categoria":"marinho","nome_comum":"Cavalo-marinho-anao","nome_cientifico":"Hippocampus zosterae","temp_min":22.0,"temp_max":26.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":2.5,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Aquário comunitário, falta de alimento vivo, fluxo intenso","sinais_estresse":"Perda de peso, pouca fixação em macroalgas, letargia","notas":null,"foto_url":"","slug":"cavalo-marinho-anao"},{"id":"hawkfish-longnose","categoria":"marinho","nome_comum":"Hawkfish-longnose","nome_cientifico":"Oxycirrhites typus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":13.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Poucos poleiros naturais, aquário pequeno","sinais_estresse":"Permanecer escondido, perda da coloração, pouca atividade","notas":null,"foto_url":"/images/especies/Hawkfish-longnose.png","slug":"hawkfish-longnose"},{"id":"dottyback-orchid","categoria":"marinho","nome_comum":"Dottyback-orchid","nome_cientifico":"Pseudochromis fridmani","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":7.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, poucos esconderijos","sinais_estresse":"Territorialismo excessivo, perseguições, isolamento","notas":null,"foto_url":"/images/especies/Dottyback-orchid.png","slug":"dottyback-orchid"},{"id":"dottyback-neon","categoria":"marinho","nome_comum":"Dottyback-neon","nome_cientifico":"Pseudochromis aldabraensis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":10.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Companheiros muito pacíficos, falta de refúgios","sinais_estresse":"Agressividade elevada, ataques frequentes, coloração escurecida","notas":null,"foto_url":"/images/especies/Dottyback-neon.png","slug":"dottyback-neon"},{"id":"moreia-fita","categoria":"marinho","nome_comum":"Moreia-fita","nome_cientifico":"Rhinomuraena quaesita","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":100.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário aberto, alimentação inadequada, aquário jovem","sinais_estresse":"Recusa alimentar, permanência escondida, emagrecimento","notas":null,"foto_url":"","slug":"moreia-fita"},{"id":"moreia-floco-de-neve","categoria":"marinho","nome_comum":"Moreia-floco-de-neve","nome_cientifico":"Echidna nebulosa","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":75.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário sem tampa, dieta inadequada, pouca filtragem","sinais_estresse":"Tentativas de fuga, pouca alimentação, respiração acelerada","notas":null,"foto_url":"/images/especies/Moreia-floco-de-neve.png","slug":"moreia-floco-de-neve"},{"id":"peixe-agulha","categoria":"marinho","nome_comum":"Peixe-agulha","nome_cientifico":"Doryrhamphus excisus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":7.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Falta de microfauna, correnteza intensa, competição alimentar","sinais_estresse":"Emagrecimento, pouca atividade, perda da coloração","notas":null,"foto_url":"","slug":"peixe-agulha"},{"id":"peixe-sapo","categoria":"marinho","nome_comum":"Peixe-sapo","nome_cientifico":"Antennarius maculatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120.0,"tamanho_adulto":10.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Alimentação excessiva, aquário comunitário, pouca estabilidade","sinais_estresse":"Abdômen excessivamente dilatado, apatia, dificuldade respiratória","notas":null,"foto_url":"","slug":"peixe-sapo"},{"id":"peixe-porco","categoria":"marinho","nome_comum":"Peixe-porco","nome_cientifico":"Balistoides conspicillum","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":800.0,"tamanho_adulto":50.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação insuficiente, companheiros frágeis","sinais_estresse":"Territorialismo extremo, mordidas constantes, agressividade elevada","notas":null,"foto_url":"","slug":"peixe-porco"},{"id":"camarao-limpador","categoria":"marinho","nome_comum":"Camarao-limpador","nome_cientifico":"Lysmata amboinensis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Uso de cobre, baixa concentração de iodo, peixes predadores","sinais_estresse":"Falhas na muda, perda de atividade, mortalidade após ecdise","notas":null,"foto_url":"/images/especies/Camarao-limpador.png","slug":"camarao-limpador"},{"id":"camarao-fogo","categoria":"marinho","nome_comum":"Camarao-fogo","nome_cientifico":"Lysmata debelius","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Iluminação intensa, falta de esconderijos, cobre","sinais_estresse":"Permanecer escondido constantemente, perda da coloração vermelha, falhas na muda","notas":null,"foto_url":"","slug":"camarao-fogo"},{"id":"camarao-pistola","categoria":"marinho","nome_comum":"Camarao-pistola","nome_cientifico":"Alpheus randalli","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Falta de substrato, ausência de goby simbiótico, peixes agressivos","sinais_estresse":"Permanecer escondido continuamente, pouca escavação, perda de atividade","notas":null,"foto_url":"","slug":"camarao-pistola"},{"id":"camarao-arlequim","categoria":"marinho","nome_comum":"Camarao-arlequim","nome_cientifico":"Hymenocera picta","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Falta de estrelas-do-mar como alimento, aquário jovem","sinais_estresse":"Emagrecimento, pouca movimentação, mortalidade por inanição","notas":null,"foto_url":"","slug":"camarao-arlequim"},{"id":"ermitao-patas-azuis","categoria":"marinho","nome_comum":"Ermitao-patas-azuis","nome_cientifico":"Clibanarius tricolor","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20.0,"tamanho_adulto":2.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Poucas conchas disponíveis, excesso de indivíduos","sinais_estresse":"Disputas por conchas, abandono da concha, pouca atividade","notas":null,"foto_url":"/images/especies/Ermitao-patas-azuis.jpg","slug":"ermitao-patas-azuis"},{"id":"ermitao-scarlet","categoria":"marinho","nome_comum":"Ermitao-scarlet","nome_cientifico":"Paguristes cadenati","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20.0,"tamanho_adulto":3.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Falta de conchas maiores, baixa oferta de algas","sinais_estresse":"Permanecer imóvel, perda de atividade, disputas constantes","notas":null,"foto_url":"","slug":"ermitao-scarlet"},{"id":"caramujo-turbo","categoria":"marinho","nome_comum":"Caramujo-turbo","nome_cientifico":"Turbo fluctuosus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário sem algas, quedas frequentes, cobre","sinais_estresse":"Permanecer virado, pouca locomoção, mortalidade","notas":null,"foto_url":"","slug":"caramujo-turbo"},{"id":"caramujo-trochus","categoria":"marinho","nome_comum":"Caramujo-trochus","nome_cientifico":"Trochus niloticus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40.0,"tamanho_adulto":7.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Deficiência de cálcio, pouca oferta de biofilme","sinais_estresse":"Casca desgastada, pouca atividade, retração prolongada","notas":null,"foto_url":"","slug":"caramujo-trochus"},{"id":"estrela-do-mar-linckia","categoria":"marinho","nome_comum":"Estrela-do-mar-linckia","nome_cientifico":"Linckia laevigata","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":30.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário imaturo, aclimatação rápida, pouca microfauna","sinais_estresse":"Braços necrosando, perda de tecido, pouca movimentação","notas":null,"foto_url":"/images/especies/Estrela-do-mar-linckia.png","slug":"estrela-do-mar-linckia"},{"id":"ourico-diadema","categoria":"marinho","nome_comum":"Ourico-diadema","nome_cientifico":"Diadema setosum","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":20.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Baixa alcalinidade, deficiência de cálcio, aquário pequeno","sinais_estresse":"Queda de espinhos, pouca movimentação, perda da coloração","notas":null,"foto_url":"","slug":"ourico-diadema"},{"id":"pepino-do-mar","categoria":"marinho","nome_comum":"Pepino-do-mar","nome_cientifico":"Holothuria edulis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":30.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário jovem, substrato pobre, manipulação excessiva","sinais_estresse":"Permanecer contraído, deixar de se alimentar, liberação de muco","notas":null,"foto_url":"/images/especies/Pepino-do-mar.png","slug":"pepino-do-mar"},{"id":"anemona-bolha","categoria":"marinho","nome_comum":"Anemona-bolha","nome_cientifico":"Entacmaea quadricolor","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":30.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Iluminação insuficiente, fluxo inadequado, parâmetros instáveis","sinais_estresse":"Deslocamento constante, boca aberta, retração dos tentáculos","notas":null,"foto_url":"/images/especies/Anemona-bolha.png","slug":"anemona-bolha"},{"id":"anemona-carpete","categoria":"marinho","nome_comum":"Anemona-carpete","nome_cientifico":"Stichodactyla haddoni","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":50.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Substrato inadequado, iluminação insuficiente","sinais_estresse":"Disco oral retraído, boca aberta, perda de aderência","notas":null,"foto_url":"","slug":"anemona-carpete"},{"id":"anemona-magnifica","categoria":"marinho","nome_comum":"Anemona-magnifica","nome_cientifico":"Heteractis magnifica","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":60.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário imaturo, iluminação fraca, pouca circulação","sinais_estresse":"Migração contínua, perda da expansão, coloração desbotada","notas":null,"foto_url":"","slug":"anemona-magnifica"},{"id":"polvo-anao","categoria":"marinho","nome_comum":"Polvo-anao","nome_cientifico":"Octopus joubini","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":10.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Aquário sem tampa, poucos esconderijos, companheiros inadequados","sinais_estresse":"Tentativas de fuga, perda do apetite, coloração escura constante","notas":null,"foto_url":"","slug":"polvo-anao"},{"id":"estrela-quebra-braco","categoria":"marinho","nome_comum":"Estrela-quebra-braco","nome_cientifico":"Ophiarachna incrassata","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":40.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Falta de alimento, aquário pequeno","sinais_estresse":"Permanecer escondida, perda de braços, pouca atividade","notas":null,"foto_url":"","slug":"estrela-quebra-braco"},{"id":"caranguejo-emerald","categoria":"marinho","nome_comum":"Caranguejo-emerald","nome_cientifico":"Mithraculus sculptus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Pouca oferta de algas, aquário pequeno","sinais_estresse":"Mordiscar corais, pouca atividade, emagrecimento","notas":null,"foto_url":"","slug":"caranguejo-emerald"},{"id":"caranguejo-porcelana","categoria":"marinho","nome_comum":"Caranguejo-porcelana","nome_cientifico":"Neopetrolisthes maculatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":3.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Correnteza insuficiente, ausência de anêmona hospedeira","sinais_estresse":"Permanecer escondido, pouca alimentação, perda de atividade","notas":null,"foto_url":"","slug":"caranguejo-porcelana"},{"id":"lagosta-arlequim","categoria":"marinho","nome_comum":"Lagosta-arlequim","nome_cientifico":"Panulirus versicolor","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":40.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, poucas cavernas, alimentação insuficiente","sinais_estresse":"Falhas na muda, agressividade, perda de apetite","notas":null,"foto_url":"","slug":"lagosta-arlequim"},{"id":"vieira-flame","categoria":"marinho","nome_comum":"Vieira-flame","nome_cientifico":"Ctenoides ales","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pobre em fitoplâncton, baixa circulação","sinais_estresse":"Fechamento prolongado da concha, pouca resposta ao estímulo","notas":null,"foto_url":"","slug":"vieira-flame"},{"id":"ostra-tridacna","categoria":"marinho","nome_comum":"Ostra-tridacna","nome_cientifico":"Tridacna maxima","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200.0,"tamanho_adulto":20.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Iluminação insuficiente, cálcio baixo, pouca estabilidade","sinais_estresse":"Manto retraído, perda de coloração, fechamento frequente","notas":null,"foto_url":"","slug":"ostra-tridacna"},{"id":"tridacna-derasa","categoria":"marinho","nome_comum":"Tridacna-derasa","nome_cientifico":"Tridacna derasa","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":40.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Oscilações de alcalinidade, baixa iluminação","sinais_estresse":"Manto pouco expandido, crescimento reduzido","notas":null,"foto_url":"/images/especies/Tridacna-derasa.jpg","slug":"tridacna-derasa"},{"id":"feather-duster","categoria":"marinho","nome_comum":"Feather-duster","nome_cientifico":"Sabellastarte spectabilis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":10.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Correnteza intensa, falta de alimento particulado","sinais_estresse":"Permanecer recolhido, perda da coroa filtradora","notas":null,"foto_url":"","slug":"feather-duster"},{"id":"peixe-esquilo","categoria":"marinho","nome_comum":"Peixe-esquilo","nome_cientifico":"Sargocentron diadema","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":17.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Iluminação intensa, poucos esconderijos","sinais_estresse":"Permanecer escondido durante todo o dia, perda da coloração","notas":null,"foto_url":"","slug":"peixe-esquilo"},{"id":"peixe-cardeal-listrado","categoria":"marinho","nome_comum":"Peixe-cardeal-listrado","nome_cientifico":"Apogon cyanosoma","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":8.0,"temperamento":"pacifico","cardume_min":3.0,"erros_comuns":"Poucos esconderijos, grupo incompatível","sinais_estresse":"Isolamento, pouca alimentação, respiração acelerada","notas":null,"foto_url":"","slug":"peixe-cardeal-listrado"},{"id":"peixe-donzela-talbot","categoria":"marinho","nome_comum":"Peixe-donzela-talbot","nome_cientifico":"Chrysiptera talboti","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":100.0,"tamanho_adulto":6.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pequeno, pouca estrutura rochosa","sinais_estresse":"Territorialismo excessivo, perda das cores","notas":null,"foto_url":"","slug":"peixe-donzela-talbot"},{"id":"peixe-sargento","categoria":"marinho","nome_comum":"Peixe-sargento","nome_cientifico":"Abudefduf saxatilis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300.0,"tamanho_adulto":15.0,"temperamento":"agressivo","cardume_min":1.0,"erros_comuns":"Espaço reduzido, superlotação","sinais_estresse":"Agressividade, perseguições constantes","notas":null,"foto_url":"/images/especies/Peixe-sargento.png","slug":"peixe-sargento"},{"id":"peixe-frade","categoria":"marinho","nome_comum":"Peixe-frade","nome_cientifico":"Holacanthus ciliaris","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":800.0,"tamanho_adulto":45.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, dieta pobre em esponjas","sinais_estresse":"Emagrecimento, perda das cores, pouca atividade","notas":null,"foto_url":"","slug":"peixe-frade"},{"id":"peixe-borboleta-bandeira","categoria":"marinho","nome_comum":"Peixe-borboleta-bandeira","nome_cientifico":"Heniochus acuminatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":25.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Aquário imaturo, alimentação insuficiente","sinais_estresse":"Abdômen retraído, perda da coloração, isolamento","notas":null,"foto_url":"","slug":"peixe-borboleta-bandeira"},{"id":"peixe-gobi-yasha","categoria":"marinho","nome_comum":"Peixe-gobi-yasha","nome_cientifico":"Stonogobiops yasha","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80.0,"tamanho_adulto":5.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Falta de camarão-pistola, poucos esconderijos","sinais_estresse":"Permanecer escondido, perda do apetite","notas":null,"foto_url":"","slug":"peixe-gobi-yasha"},{"id":"peixe-gobi-esponja","categoria":"marinho","nome_comum":"Peixe-gobi-esponja","nome_cientifico":"Gobiodon okinawae","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60.0,"tamanho_adulto":3.5,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Ausência de corais ramificados, peixes agressivos","sinais_estresse":"Isolamento, pouca atividade, coloração opaca","notas":null,"foto_url":"","slug":"peixe-gobi-esponja"},{"id":"peixe-vermelho-bigeye","categoria":"marinho","nome_comum":"Peixe-vermelho-bigeye","nome_cientifico":"Priacanthus hamrur","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":600.0,"tamanho_adulto":40.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Iluminação intensa, poucos refúgios","sinais_estresse":"Permanecer escondido, olhos opacos, pouca alimentação","notas":null,"foto_url":"","slug":"peixe-vermelho-bigeye"},{"id":"peixe-morcego","categoria":"marinho","nome_comum":"Peixe-morcego","nome_cientifico":"Platax orbicularis","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":1000.0,"tamanho_adulto":50.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação insuficiente","sinais_estresse":"Emagrecimento, coloração apagada, respiração acelerada","notas":null,"foto_url":"","slug":"peixe-morcego"},{"id":"peixe-lima","categoria":"marinho","nome_comum":"Peixe-lima","nome_cientifico":"Oxymonacanthus longirostris","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150.0,"tamanho_adulto":10.0,"temperamento":"pacifico","cardume_min":2.0,"erros_comuns":"Ausência de corais SPS, dieta inadequada","sinais_estresse":"Recusa alimentar, emagrecimento rápido","notas":null,"foto_url":"","slug":"peixe-lima"},{"id":"peixe-cofre","categoria":"marinho","nome_comum":"Peixe-cofre","nome_cientifico":"Lactoria cornuta","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":46.0,"temperamento":"pacifico","cardume_min":1.0,"erros_comuns":"Estresse intenso, captura inadequada, aquário pequeno","sinais_estresse":"Escurecimento, pouca atividade, perda do apetite","notas":null,"foto_url":"/images/especies/Peixe-cofre.png","slug":"peixe-cofre"},{"id":"peixe-pedra-sinuca","categoria":"marinho","nome_comum":"Peixe-pedra-sinuca","nome_cientifico":"Choerodon fasciatus","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400.0,"tamanho_adulto":25.0,"temperamento":"semi_agressivo","cardume_min":1.0,"erros_comuns":"Aquário pequeno, alimentação insuficiente","sinais_estresse":"Escurecimento, agressividade, emagrecimento","notas":null,"foto_url":"","slug":"peixe-pedra-sinuca"},{"id":"zoanthus","categoria":"coral","nome_comum":"Zoanthus","nome_cientifico":"Zoanthus sp.","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Atenção à presença de algas entre os pólipos. Evite manipular sem luvas devido à possível presença de palitoxina. Fluxo moderado e iluminação média favorecem boa expansão.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Zoanthus.png","slug":"zoanthus"},{"id":"palythoa","categoria":"coral","nome_comum":"Palythoa","nome_cientifico":"Palythoa sp.","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Produz grandes quantidades de palitoxina. Nunca cortar ou remover fora d'água. Crescimento rápido pode sufocar outros corais.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Palythoa.png","slug":"palythoa"},{"id":"coral-cogumelo","categoria":"coral","nome_comum":"Coral-cogumelo","nome_cientifico":"Discosoma sp.","tipo_coral":"mole","luz":"baixa","fluxo":"baixo","kh_min":7.0,"kh_max":11.0,"calcio_min":380.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"iniciante","notas":"Pode multiplicar-se rapidamente. Não gosta de iluminação muito intensa. Evite colocá-lo próximo de SPS.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"coral-cogumelo"},{"id":"ricordea-florida","categoria":"coral","nome_comum":"Ricordea-florida","nome_cientifico":"Ricordea florida","tipo_coral":"mole","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Fluxo suave a moderado. Evite iluminação muito forte nas primeiras semanas. Alimentação ocasional acelera o crescimento.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Ricordea-florida.png","slug":"ricordea-florida"},{"id":"ricordea-yuma","categoria":"coral","nome_comum":"Ricordea-yuma","nome_cientifico":"Ricordea yuma","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"avancado","notas":"Mais sensível que a Florida. Mudanças bruscas de iluminação frequentemente levam ao derretimento (\"melting\").","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"ricordea-yuma"},{"id":"coral-couro","categoria":"coral","nome_comum":"Coral-couro","nome_cientifico":"Sarcophyton sp.","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":7.0,"kh_max":11.0,"calcio_min":380.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"iniciante","notas":"Passa por períodos naturais de fechamento durante a troca da camada externa. Fluxo moderado ajuda na remoção da mucosa.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"coral-couro"},{"id":"coral-dedo","categoria":"coral","nome_comum":"Coral-dedo","nome_cientifico":"Sinularia sp.","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":7.0,"kh_max":11.0,"calcio_min":380.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"iniciante","notas":"Libera compostos químicos (guerra química). Utilizar carvão ativado ajuda em aquários mistos.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"coral-dedo"},{"id":"xenia-pulsante","categoria":"coral","nome_comum":"Xenia-pulsante","nome_cientifico":"Xenia sp.","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":7.0,"kh_max":10.0,"calcio_min":380.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"iniciante","notas":"Muito sensível a oscilações de alcalinidade e iodo. Pode crescer rapidamente e tornar-se invasiva.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Xenia-pulsante.png","slug":"xenia-pulsante"},{"id":"coral-estrela","categoria":"coral","nome_comum":"Coral-estrela","nome_cientifico":"Pachyclavularia violacea","tipo_coral":"mole","luz":"media","fluxo":"medio","kh_min":7.0,"kh_max":11.0,"calcio_min":380.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"iniciante","notas":"Crescimento extremamente rápido. Isolar em ilhas de rocha evita que cubra outros corais.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"coral-estrela"},{"id":"kenya-tree","categoria":"coral","nome_comum":"Kenya-tree","nome_cientifico":"Capnella sp.","tipo_coral":"mole","luz":"baixa","fluxo":"baixo","kh_min":7.0,"kh_max":11.0,"calcio_min":380.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"iniciante","notas":"Propaga-se facilmente por fragmentação natural. Remover mudas evita invasão do layout.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Kenya-tree.png","slug":"kenya-tree"},{"id":"coral-sol","categoria":"coral","nome_comum":"Coral-sol","nome_cientifico":"Tubastraea sp.","tipo_coral":"LPS-nao-foto","luz":"baixa","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1250.0,"magnesio_max":1350.0,"no3_max":15.0,"fosfato_max":0.15,"cuidado":"avancado","notas":"Não depende de luz, mas exige alimentação manual frequente (3–5 vezes por semana). Não indicado para iniciantes.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"coral-sol"},{"id":"euphyllia-martelo","categoria":"coral","nome_comum":"Euphyllia-martelo","nome_cientifico":"Euphyllia ancora","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":8.0,"fosfato_max":0.08,"cuidado":"intermediario","notas":"Tentáculos urticantes longos. Manter distância mínima de 15–20 cm de outros corais. Fluxo indireto.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Euphyllia-martelo.png","slug":"euphyllia-martelo"},{"id":"euphyllia-tocha","categoria":"coral","nome_comum":"Euphyllia-tocha","nome_cientifico":"Euphyllia glabrescens","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":8.0,"fosfato_max":0.08,"cuidado":"intermediario","notas":"Possui alguns dos tentáculos de ataque mais longos entre os LPS. Evite contato com SPS e outros LPS.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"euphyllia-tocha"},{"id":"euphyllia-frogspawn","categoria":"coral","nome_comum":"Euphyllia-frogspawn","nome_cientifico":"Euphyllia divisa","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":8.0,"fosfato_max":0.08,"cuidado":"intermediario","notas":"Pode conviver com outras Euphyllias da mesma linhagem. Fluxo excessivo causa retração dos pólipos.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"euphyllia-frogspawn"},{"id":"coral-cerebro","categoria":"coral","nome_comum":"Coral-cerebro","nome_cientifico":"Trachyphyllia geoffroyi","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Deve permanecer sobre areia, nunca apoiado em rochas afiadas. Alimentação noturna favorece crescimento.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Coral-cerebro.png","slug":"coral-cerebro"},{"id":"coral-cerebro-lobo","categoria":"coral","nome_comum":"Coral-cerebro-lobo","nome_cientifico":"Lobophyllia hemprichii","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Expande tentáculos alimentares à noite. Necessita espaço devido aos tentáculos urticantes.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"coral-cerebro-lobo"},{"id":"favia","categoria":"coral","nome_comum":"Favia","nome_cientifico":"Favia sp.","tipo_coral":"LPS","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Produz tentáculos varredores (\"sweeper tentacles\") que podem ultrapassar 10 cm durante a noite.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Favia.png","slug":"favia"},{"id":"acanthastrea","categoria":"coral","nome_comum":"Acanthastrea","nome_cientifico":"Acanthastrea lordhowensis","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Alimentação direcionada melhora muito o crescimento. Evitar iluminação excessiva.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Acanthastrea.png","slug":"acanthastrea"},{"id":"duncanopsammia","categoria":"coral","nome_comum":"Duncanopsammia","nome_cientifico":"Duncanopsammia axifuga","tipo_coral":"LPS","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Coral resistente e excelente para iniciantes. Aceita alimentação direta com facilidade.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"duncanopsammia"},{"id":"blastomussa","categoria":"coral","nome_comum":"Blastomussa","nome_cientifico":"Blastomussa wellsi","tipo_coral":"LPS","luz":"baixa","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Fluxo suave. Evite luz intensa. Muito sensível à sedimentação.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Blastomussa.png","slug":"blastomussa"},{"id":"fungia","categoria":"coral","nome_comum":"Fungia","nome_cientifico":"Fungia sp.","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Coral livre sobre areia. Nunca fixar na rocha. Pode mover-se lentamente em busca de melhor posição.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"fungia"},{"id":"plerogyra-bolha","categoria":"coral","nome_comum":"Plerogyra-bolha","nome_cientifico":"Plerogyra sinuosa","tipo_coral":"LPS","luz":"baixa","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"intermediario","notas":"Bolhas são extremamente delicadas. Fluxo forte pode romper os tecidos.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"plerogyra-bolha"},{"id":"catalaphyllia","categoria":"coral","nome_comum":"Catalaphyllia","nome_cientifico":"Catalaphyllia jardinei","tipo_coral":"LPS","luz":"media","fluxo":"baixo","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":8.0,"fosfato_max":0.08,"cuidado":"avancado","notas":"Muito sensível ao transporte. Deve permanecer sobre areia. Evitar contato com outros corais.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"catalaphyllia"},{"id":"goniopora","categoria":"coral","nome_comum":"Goniopora","nome_cientifico":"Goniopora sp.","tipo_coral":"LPS","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"avancado","notas":"Espécie exigente. Necessita nutrientes disponíveis, alimentação complementar e parâmetros extremamente estáveis.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Goniopora.png","slug":"goniopora"},{"id":"alveopora","categoria":"coral","nome_comum":"Alveopora","nome_cientifico":"Alveopora sp.","tipo_coral":"LPS","luz":"media","fluxo":"medio","kh_min":8.0,"kh_max":11.0,"calcio_min":400.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":10.0,"fosfato_max":0.1,"cuidado":"avancado","notas":"Mais resistente que Goniopora, porém também aprecia alimentação particulada e fluxo moderado.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Alveopora.png","slug":"alveopora"},{"id":"acropora","categoria":"coral","nome_comum":"Acropora","nome_cientifico":"Acropora sp.","tipo_coral":"SPS","luz":"alta","fluxo":"forte","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"especialista","notas":"Exige iluminação intensa, fluxo forte e parâmetros extremamente estáveis. Muito sensível à queda de alcalinidade e temperatura.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Gramma-royal.png","slug":"acropora"},{"id":"montipora-digitata","categoria":"coral","nome_comum":"Montipora-digitata","nome_cientifico":"Montipora digitata","tipo_coral":"SPS","luz":"alta","fluxo":"forte","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"avancado","notas":"SPS relativamente resistente. Crescimento rápido em sistemas estáveis. Atenção ao ataque de nudibrânquios.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Acropora.png","slug":"montipora-digitata"},{"id":"montipora-capricornis","categoria":"coral","nome_comum":"Montipora-capricornis","nome_cientifico":"Montipora capricornis","tipo_coral":"SPS","luz":"alta","fluxo":"medio","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"avancado","notas":"Crescimento em placas pode sombrear outros corais. Fluxo moderado a forte.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"montipora-capricornis"},{"id":"stylophora","categoria":"coral","nome_comum":"Stylophora","nome_cientifico":"Stylophora pistillata","tipo_coral":"SPS","luz":"alta","fluxo":"forte","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"avancado","notas":"Boa opção para iniciar em SPS. Necessita estabilidade de cálcio, magnésio e alcalinidade.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"stylophora"},{"id":"pocillopora","categoria":"coral","nome_comum":"Pocillopora","nome_cientifico":"Pocillopora damicornis","tipo_coral":"SPS","luz":"alta","fluxo":"forte","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"avancado","notas":"Pode liberar pequenas colônias espontaneamente (\"planulação\"). Atenção ao sombreamento.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"pocillopora"},{"id":"seriatopora","categoria":"coral","nome_comum":"Seriatopora","nome_cientifico":"Seriatopora hystrix","tipo_coral":"SPS","luz":"alta","fluxo":"forte","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"especialista","notas":"Muito sensível a oscilações de KH. Fluxo turbulento favorece crescimento uniforme.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"","slug":"seriatopora"},{"id":"porites","categoria":"coral","nome_comum":"Porites","nome_cientifico":"Porites sp.","tipo_coral":"SPS","luz":"alta","fluxo":"medio","kh_min":8.0,"kh_max":9.5,"calcio_min":420.0,"calcio_max":450.0,"magnesio_min":1300.0,"magnesio_max":1400.0,"no3_max":5.0,"fosfato_max":0.06,"cuidado":"especialista","notas":"Crescimento lento. Excelente indicador da estabilidade de longo prazo do aquário.","temp_min":24.0,"temp_max":27.0,"ph_min":8.1,"ph_max":8.4,"salinidade_min":1.023,"salinidade_max":1.026,"gh_min":null,"gh_max":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"foto_url":"/images/especies/Porites.png","slug":"porites"},{"id":"anubias-barteri","categoria":"planta","nome_comum":"Anubias-barteri","nome_cientifico":"Anubias barteri","posicao_planta":"meio","luz":"baixa","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Nunca enterrar o rizoma. Fixar em troncos ou rochas. Crescimento lento favorece o aparecimento de algas nas folhas.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"anubias-barteri"},{"id":"anubias-nana","categoria":"planta","nome_comum":"Anubias-nana","nome_cientifico":"Anubias barteri var. nana","posicao_planta":"frente","luz":"baixa","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Ideal para primeiro plano. Evitar iluminação excessiva para reduzir algas. Não enterrar o rizoma.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Anubias-nana.png","slug":"anubias-nana"},{"id":"anubias-coffeefolia","categoria":"planta","nome_comum":"Anubias-coffeefolia","nome_cientifico":"Anubias barteri var. coffeefolia","posicao_planta":"meio","luz":"baixa","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Crescimento lento. Aprecia boa circulação de água. Folhas enrugadas acumulam detritos facilmente.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"anubias-coffeefolia"},{"id":"java-fern","categoria":"planta","nome_comum":"Java-fern","nome_cientifico":"Microsorum pteropus","posicao_planta":"meio","luz":"baixa","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Fixar em troncos ou pedras. Rizoma nunca deve ser enterrado. Multiplica-se pelas folhas.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"java-fern"},{"id":"java-fern-windelov","categoria":"planta","nome_comum":"Java-fern-windelov","nome_cientifico":"Microsorum pteropus 'Windelov'","posicao_planta":"meio","luz":"baixa","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Mesmos cuidados da Java Fern comum. As pontas finas acumulam sujeira facilmente.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"java-fern-windelov"},{"id":"musgo-de-java","categoria":"planta","nome_comum":"Musgo-de-java","nome_cientifico":"Taxiphyllum barbieri","posicao_planta":"frente","luz":"baixa","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":5.5,"ph_max":8.0,"gh_min":3.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"aquario","notas":"Cresce rapidamente. Necessita podas frequentes para evitar acúmulo de matéria orgânica.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Musgo-de-java.png","slug":"musgo-de-java"},{"id":"musgo-christmas","categoria":"planta","nome_comum":"Musgo-christmas","nome_cientifico":"Vesicularia montagnei","posicao_planta":"frente","luz":"baixa","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Fluxo moderado favorece o formato triangular. Evitar excesso de sedimentos.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"musgo-christmas"},{"id":"bucephalandra","categoria":"planta","nome_comum":"Bucephalandra","nome_cientifico":"Bucephalandra sp.","posicao_planta":"frente","luz":"baixa","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"facil","ambiente":"aquario","notas":"Crescimento lento. Muito sensível a mudanças bruscas de iluminação e parâmetros. Não enterrar o rizoma.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Bucephalandra.png","slug":"bucephalandra"},{"id":"cryptocoryne-wendtii","categoria":"planta","nome_comum":"Cryptocoryne-wendtii","nome_cientifico":"Cryptocoryne wendtii","posicao_planta":"meio","luz":"baixa","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Pode sofrer \"Crypt Melt\" após mudanças no aquário. Normalmente rebrota se as raízes permanecerem saudáveis.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Cryptocoryne-wendtii.png","slug":"cryptocoryne-wendtii"},{"id":"cryptocoryne-parva","categoria":"planta","nome_comum":"Cryptocoryne-parva","nome_cientifico":"Cryptocoryne parva","posicao_planta":"frente","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"medio","ambiente":"aquario","notas":"Crescimento extremamente lento. Ideal para aquários estáveis.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"cryptocoryne-parva"},{"id":"cryptocoryne-balansae","categoria":"planta","nome_comum":"Cryptocoryne-balansae","nome_cientifico":"Cryptocoryne crispatula","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"dificuldade":"medio","ambiente":"aquario","notas":"Necessita substrato fértil. Folhas longas podem sombrear outras plantas.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"cryptocoryne-balansae"},{"id":"vallisneria-spiralis","categoria":"planta","nome_comum":"Vallisneria-spiralis","nome_cientifico":"Vallisneria spiralis","posicao_planta":"fundo","luz":"media","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":6.5,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"ambos","notas":"Propaga-se rapidamente por estolões. Evitar fertilização líquida rica em glutaraldeído.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Vallisneria-spiralis.png","slug":"vallisneria-spiralis"},{"id":"vallisneria-gigantea","categoria":"planta","nome_comum":"Vallisneria-gigantea","nome_cientifico":"Vallisneria americana","posicao_planta":"fundo","luz":"media","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":6.5,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"ambos","notas":"Crescimento muito rápido. Requer podas frequentes para evitar excesso de sombreamento.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Vallisneria-gigantea.png","slug":"vallisneria-gigantea"},{"id":"echinodorus-amazonicus","categoria":"planta","nome_comum":"Echinodorus-amazonicus","nome_cientifico":"Echinodorus amazonicus","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Planta de raiz forte. Necessita substrato nutritivo e pastilhas fertilizantes.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Echinodorus-amazonicus.png","slug":"echinodorus-amazonicus"},{"id":"echinodorus-bleheri","categoria":"planta","nome_comum":"Echinodorus-bleheri","nome_cientifico":"Echinodorus bleheri","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Grande consumidora de nutrientes. Remove rapidamente nitratos do aquário.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"echinodorus-bleheri"},{"id":"echinodorus-rubin","categoria":"planta","nome_comum":"Echinodorus-rubin","nome_cientifico":"Echinodorus 'Rubin'","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"medio","ambiente":"aquario","notas":"Para manter coloração avermelhada necessita iluminação intensa e micronutrientes adequados.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"echinodorus-rubin"},{"id":"elodea","categoria":"planta","nome_comum":"Elodea","nome_cientifico":"Egeria densa","posicao_planta":"fundo","luz":"media","co2":"nao","temp_min":15.0,"temp_max":26.0,"ph_min":6.5,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"ambos","notas":"Crescimento rápido. Excelente para absorção de nitratos. Podas frequentes são necessárias.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Elodea.png","slug":"elodea"},{"id":"cabomba","categoria":"planta","nome_comum":"Cabomba","nome_cientifico":"Cabomba caroliniana","posicao_planta":"fundo","luz":"alta","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Muito sensível à falta de CO₂ e iluminação fraca. Acumula algas facilmente.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"cabomba"},{"id":"hornwort","categoria":"planta","nome_comum":"Hornwort","nome_cientifico":"Ceratophyllum demersum","posicao_planta":"fundo","luz":"media","co2":"nao","temp_min":15.0,"temp_max":28.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"ambos","notas":"Não necessita substrato. Excelente para consumir nutrientes e combater algas.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"hornwort"},{"id":"ludwigia-repens","categoria":"planta","nome_comum":"Ludwigia-repens","nome_cientifico":"Ludwigia repens","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Quanto maior a luz, mais intensa a coloração vermelha. Poda frequente estimula brotações.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"ludwigia-repens"},{"id":"ludwigia-rubin","categoria":"planta","nome_comum":"Ludwigia-rubin","nome_cientifico":"Ludwigia palustris 'Rubin'","posicao_planta":"fundo","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Exige boa fertilização e CO₂ para manter coloração intensa.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"ludwigia-rubin"},{"id":"rotala-rotundifolia","categoria":"planta","nome_comum":"Rotala-rotundifolia","nome_cientifico":"Rotala rotundifolia","posicao_planta":"fundo","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.5,"gh_min":2.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Crescimento rápido. Poda constante gera moitas densas.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"rotala-rotundifolia"},{"id":"rotala-macrandra","categoria":"planta","nome_comum":"Rotala-macrandra","nome_cientifico":"Rotala macrandra","posicao_planta":"fundo","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"dificuldade":"dificil","ambiente":"aquario","notas":"Uma das plantas mais exigentes. Necessita CO₂, iluminação intensa e fertilização completa.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"rotala-macrandra"},{"id":"hygrophila-polysperma","categoria":"planta","nome_comum":"Hygrophila-polysperma","nome_cientifico":"Hygrophila polysperma","posicao_planta":"fundo","luz":"media","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.8,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Crescimento extremamente rápido. Excelente para aquários novos.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Hygrophila-polysperma.png","slug":"hygrophila-polysperma"},{"id":"hygrophila-difformis","categoria":"planta","nome_comum":"Hygrophila-difformis","nome_cientifico":"Hygrophila difformis","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Muito resistente. Excelente consumidora de nutrientes.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"hygrophila-difformis"},{"id":"hygrophila-corymbosa","categoria":"planta","nome_comum":"Hygrophila-corymbosa","nome_cientifico":"Hygrophila corymbosa","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Necessita podas frequentes devido ao crescimento vigoroso.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"hygrophila-corymbosa"},{"id":"bacopa-caroliniana","categoria":"planta","nome_comum":"Bacopa-caroliniana","nome_cientifico":"Bacopa caroliniana","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"aquario","notas":"Crescimento moderado. Folhas tornam-se avermelhadas sob iluminação intensa.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"/images/especies/Bacopa-caroliniana.png","slug":"bacopa-caroliniana"},{"id":"bacopa-monnieri","categoria":"planta","nome_comum":"Bacopa-monnieri","nome_cientifico":"Bacopa monnieri","posicao_planta":"meio","luz":"media","co2":"nao","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.8,"gh_min":4.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"ambos","notas":"Pouco exigente. Excelente para iniciantes.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"bacopa-monnieri"},{"id":"alternanthera-reineckii","categoria":"planta","nome_comum":"Alternanthera-reineckii","nome_cientifico":"Alternanthera reineckii","posicao_planta":"meio","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":28.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Necessita CO₂ e iluminação intensa para manter coloração vermelha intensa.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"alternanthera-reineckii"},{"id":"limnophila-sessiliflora","categoria":"planta","nome_comum":"Limnophila-sessiliflora","nome_cientifico":"Limnophila sessiliflora","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"facil","ambiente":"aquario","notas":"Crescimento muito rápido. Excelente para competir contra algas.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"limnophila-sessiliflora"},{"id":"hemianthus-callitrichoides","categoria":"planta","nome_comum":"Hemianthus-callitrichoides","nome_cientifico":"Hemianthus callitrichoides 'Cuba'","posicao_planta":"frente","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":26.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"dificuldade":"dificil","ambiente":"aquario","notas":"Exige CO₂, iluminação intensa e manutenção frequente. Sensível ao acúmulo de detritos.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"hemianthus-callitrichoides"},{"id":"glossostigma","categoria":"planta","nome_comum":"Glossostigma","nome_cientifico":"Glossostigma elatinoides","posicao_planta":"frente","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":26.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"dificuldade":"dificil","ambiente":"aquario","notas":"Precisa de muita luz e CO₂. Sem luz suficiente cresce para cima em vez de formar carpete.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"glossostigma"},{"id":"eleocharis-parvula","categoria":"planta","nome_comum":"Eleocharis-parvula","nome_cientifico":"Eleocharis parvula","posicao_planta":"frente","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Forma carpete lentamente. Requer podas ocasionais e boa circulação.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"eleocharis-parvula"},{"id":"eleocharis-acicularis","categoria":"planta","nome_comum":"Eleocharis-acicularis","nome_cientifico":"Eleocharis acicularis","posicao_planta":"frente","luz":"media","co2":"opcional","temp_min":20.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Necessita iluminação média a forte para formar gramado uniforme.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"eleocharis-acicularis"},{"id":"marsilea-hirsuta","categoria":"planta","nome_comum":"Marsilea-hirsuta","nome_cientifico":"Marsilea hirsuta","posicao_planta":"frente","luz":"media","co2":"opcional","temp_min":20.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Carpete resistente. Crescimento mais lento que HC Cuba.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"marsilea-hirsuta"},{"id":"micranthemum-monte-carlo","categoria":"planta","nome_comum":"Micranthemum-monte-carlo","nome_cientifico":"Micranthemum tweediei","posicao_planta":"frente","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":26.0,"ph_min":5.5,"ph_max":7.0,"gh_min":2.0,"gh_max":10.0,"dificuldade":"medio","ambiente":"aquario","notas":"Excelente planta para carpete. Menos exigente que HC Cuba.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"micranthemum-monte-carlo"},{"id":"staurogyne-repens","categoria":"planta","nome_comum":"Staurogyne-repens","nome_cientifico":"Staurogyne repens","posicao_planta":"frente","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Crescimento compacto. Necessita podas para manter formato baixo.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"staurogyne-repens"},{"id":"lilaeopsis","categoria":"planta","nome_comum":"Lilaeopsis","nome_cientifico":"Lilaeopsis brasiliensis","posicao_planta":"frente","luz":"media","co2":"opcional","temp_min":20.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Crescimento lento. Requer boa iluminação para formar tapete.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"lilaeopsis"},{"id":"sagittaria-subulata","categoria":"planta","nome_comum":"Sagittaria-subulata","nome_cientifico":"Sagittaria subulata","posicao_planta":"frente","luz":"media","co2":"nao","temp_min":20.0,"temp_max":26.0,"ph_min":6.5,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"ambos","notas":"Propaga-se rapidamente por estolões. Pode crescer muito em pouca luz.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"sagittaria-subulata"},{"id":"pogostemon-helferi","categoria":"planta","nome_comum":"Pogostemon-helferi","nome_cientifico":"Pogostemon helferi","posicao_planta":"frente","luz":"alta","co2":"sim","temp_min":22.0,"temp_max":27.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"dificil","ambiente":"aquario","notas":"Muito sensível a deficiência de potássio. Necessita boa circulação.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"pogostemon-helferi"},{"id":"riccia-fluitans","categoria":"planta","nome_comum":"Riccia-fluitans","nome_cientifico":"Riccia fluitans","posicao_planta":"frente","luz":"alta","co2":"sim","temp_min":20.0,"temp_max":26.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":12.0,"dificuldade":"medio","ambiente":"aquario","notas":"Quando fixada em pedras necessita podas constantes para evitar desprendimento.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"riccia-fluitans"},{"id":"salvinia","categoria":"planta","nome_comum":"Salvinia","nome_cientifico":"Salvinia auriculata","posicao_planta":"flutuante","luz":"media","co2":"nao","temp_min":20.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"ambos","notas":"Planta flutuante que reduz nitratos. Evitar movimentação intensa na superfície.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"salvinia"},{"id":"pistia","categoria":"planta","nome_comum":"Pistia","nome_cientifico":"Pistia stratiotes","posicao_planta":"flutuante","luz":"media","co2":"nao","temp_min":20.0,"temp_max":30.0,"ph_min":6.5,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"dificuldade":"facil","ambiente":"ambos","notas":"Necessita boa iluminação e baixa movimentação superficial. Raízes longas servem de abrigo para alevinos.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"pistia"},{"id":"aguape","categoria":"planta","nome_comum":"Aguape","nome_cientifico":"Eichhornia crassipes","posicao_planta":"flutuante","luz":"alta","co2":"nao","temp_min":18.0,"temp_max":30.0,"ph_min":6.0,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"lago","notas":"Crescimento extremamente rápido. Excelente para lagos. Necessita controle para evitar sombreamento excessivo.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"aguape"},{"id":"lentilha-dagua","categoria":"planta","nome_comum":"Lentilha-dagua","nome_cientifico":"Lemna minor","posicao_planta":"flutuante","luz":"media","co2":"nao","temp_min":15.0,"temp_max":30.0,"ph_min":6.0,"ph_max":8.0,"gh_min":4.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"ambos","notas":"Multiplica-se rapidamente. Pode bloquear completamente a luz do aquário ou lago.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"lentilha-dagua"},{"id":"nymphaea-lotus","categoria":"planta","nome_comum":"Nymphaea-lotus","nome_cientifico":"Nymphaea lotus","posicao_planta":"fundo","luz":"media","co2":"opcional","temp_min":22.0,"temp_max":28.0,"ph_min":6.0,"ph_max":7.5,"gh_min":3.0,"gh_max":15.0,"dificuldade":"medio","ambiente":"ambos","notas":"Pode emitir folhas flutuantes rapidamente. Podas controlam o sombreamento.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"nymphaea-lotus"},{"id":"vitoria-regia","categoria":"planta","nome_comum":"Vitoria-regia","nome_cientifico":"Victoria amazonica","posicao_planta":"flutuante","luz":"alta","co2":"nao","temp_min":24.0,"temp_max":32.0,"ph_min":6.0,"ph_max":7.5,"gh_min":4.0,"gh_max":15.0,"dificuldade":"dificil","ambiente":"lago","notas":"Exclusiva para lagos grandes. Necessita sol pleno e muito espaço.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"vitoria-regia"},{"id":"ninfeia","categoria":"planta","nome_comum":"Ninfeia","nome_cientifico":"Nymphaea sp.","posicao_planta":"fundo","luz":"alta","co2":"nao","temp_min":15.0,"temp_max":28.0,"ph_min":6.5,"ph_max":7.5,"gh_min":5.0,"gh_max":18.0,"dificuldade":"facil","ambiente":"lago","notas":"Excelente para lagos. Retirar folhas velhas reduz matéria orgânica.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"ninfeia"},{"id":"papiro","categoria":"planta","nome_comum":"Papiro","nome_cientifico":"Cyperus papyrus","posicao_planta":"marginal","luz":"alta","co2":"nao","temp_min":18.0,"temp_max":30.0,"ph_min":6.5,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"lago","notas":"Planta marginal. Não deve permanecer totalmente submersa. Excelente para filtragem biológica em lagos.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"papiro"},{"id":"elodea-densa-lago","categoria":"planta","nome_comum":"Elodea-densa-lago","nome_cientifico":"Egeria najas","posicao_planta":"fundo","luz":"media","co2":"nao","temp_min":15.0,"temp_max":26.0,"ph_min":6.5,"ph_max":8.0,"gh_min":5.0,"gh_max":20.0,"dificuldade":"facil","ambiente":"lago","notas":"Oxigenadora natural. Crescimento rápido. Excelente para lagos ornamentais.","kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"fluxo":null,"cuidado":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"foto_url":"","slug":"elodea-densa-lago"},
{"id":"tetra-ember","categoria":"agua-doce","nome_comum":"Tetra-foguinho","nome_cientifico":"Hyphessobrycon amandae","temp_min":23,"temp_max":28,"ph_min":5.5,"ph_max":7,"gh_min":1,"gh_max":8,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40,"tamanho_adulto":2,"temperamento":"pacifico","cardume_min":10,"erros_comuns":"Cardume pequeno, água muito dura","sinais_estresse":"Cor pálida, isolamento","notas":null,"foto_url":"/images/especies/tetra-ember.png","slug":"tetra-ember"},
{"id":"tetra-neon-negro","categoria":"agua-doce","nome_comum":"Tetra-neon-negro","nome_cientifico":"Hyphessobrycon herbertaxelrodi","temp_min":23,"temp_max":27,"ph_min":5.5,"ph_max":7.5,"gh_min":2,"gh_max":15,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60,"tamanho_adulto":4,"temperamento":"pacifico","cardume_min":8,"erros_comuns":"Cardume pequeno, água ácida demais","sinais_estresse":"Faixa apagada, apatia","notas":null,"foto_url":"/images/especies/tetra-neon-negro.png","slug":"tetra-neon-negro"},
{"id":"guppy-endler","categoria":"agua-doce","nome_comum":"Guppy-endler","nome_cientifico":"Poecilia wingei","temp_min":22,"temp_max":28,"ph_min":7,"ph_max":8.5,"gh_min":10,"gh_max":25,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40,"tamanho_adulto":3,"temperamento":"pacifico","cardume_min":4,"erros_comuns":"Água mole, cruzamento com guppy comum","sinais_estresse":"Nadadeiras coladas, letargia","notas":null,"foto_url":"/images/especies/guppy-endler.png","slug":"guppy-endler"},
{"id":"green-terror","categoria":"agua-doce","nome_comum":"Acara-green-terror","nome_cientifico":"Andinoacara rivulatus","temp_min":20,"temp_max":25,"ph_min":6.5,"ph_max":8,"gh_min":5,"gh_max":20,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":20,"temperamento":"agressivo","cardume_min":1,"erros_comuns":"Aquário pequeno, tankmates frágeis","sinais_estresse":"Escurecimento, escondido","notas":null,"foto_url":"/images/especies/green-terror.png","slug":"green-terror"},
{"id":"acara-do-congo","categoria":"agua-doce","nome_comum":"Acara-do-congo","nome_cientifico":"Amatitlania nigrofasciata","temp_min":21,"temp_max":29,"ph_min":6.5,"ph_max":8,"gh_min":6,"gh_max":20,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120,"tamanho_adulto":12,"temperamento":"agressivo","cardume_min":2,"erros_comuns":"Superlotação, misturar espécies tímidas","sinais_estresse":"Barbatanas rasgadas, estresse territorial","notas":null,"foto_url":"/images/especies/acara-do-congo.png","slug":"acara-do-congo"},
{"id":"ciclideo-blood-parrot","categoria":"agua-doce","nome_comum":"Ciclideo-papagaio","nome_cientifico":"Amphilophus (híbrido)","temp_min":24,"temp_max":28,"ph_min":6.5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":20,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Água fria, filtragem fraca","sinais_estresse":"Cor desbotada, boca fechada","notas":"Híbrido ornamental.","foto_url":"/images/especies/ciclideo-blood-parrot.png","slug":"ciclideo-blood-parrot"},
{"id":"baiacu-anao","categoria":"agua-doce","nome_comum":"Baiacu-anao","nome_cientifico":"Carinotetraodon travancoricus","temp_min":22,"temp_max":28,"ph_min":6.5,"ph_max":7.5,"gh_min":5,"gh_max":15,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40,"tamanho_adulto":2.5,"temperamento":"agressivo","cardume_min":1,"erros_comuns":"Conviver com peixes lentos, sem caramujos p/ desgaste do dente","sinais_estresse":"Barriga encovada, cor escura","notas":null,"foto_url":"/images/especies/baiacu-anao.png","slug":"baiacu-anao"},
{"id":"gurami-pigmeu","categoria":"agua-doce","nome_comum":"Gurami-faisca","nome_cientifico":"Trichopsis pumila","temp_min":22,"temp_max":28,"ph_min":6,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40,"tamanho_adulto":4,"temperamento":"pacifico","cardume_min":4,"erros_comuns":"Correnteza forte, tampa aberta (ar quente)","sinais_estresse":"Isolamento, recusa alimentar","notas":null,"foto_url":"/images/especies/gurami-pigmeu.png","slug":"gurami-pigmeu"},
{"id":"gurami-chocolate","categoria":"agua-doce","nome_comum":"Gurami-chocolate","nome_cientifico":"Sphaerichthys osphromenoides","temp_min":26,"temp_max":30,"ph_min":4,"ph_max":6.5,"gh_min":1,"gh_max":5,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80,"tamanho_adulto":5,"temperamento":"pacifico","cardume_min":6,"erros_comuns":"Água dura/alcalina, iniciante sem experiência","sinais_estresse":"Cor apagada, doenças frequentes","notas":null,"foto_url":"/images/especies/gurami-chocolate.jpg","slug":"gurami-chocolate"},
{"id":"labeo-frenatus","categoria":"agua-doce","nome_comum":"Labeo-frenatus","nome_cientifico":"Epalzeorhynchos frenatum","temp_min":22,"temp_max":28,"ph_min":6.5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":15,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Manter mais de um, aquário curto","sinais_estresse":"Perseguição, cor apagada","notas":null,"foto_url":"/images/especies/labeo-frenatus.png","slug":"labeo-frenatus"},
{"id":"labeo-bicolor","categoria":"agua-doce","nome_comum":"Labeo-bicolor","nome_cientifico":"Epalzeorhynchos bicolor","temp_min":22,"temp_max":27,"ph_min":6.5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":15,"temperamento":"agressivo","cardume_min":1,"erros_comuns":"Coespecíficos juntos, esconderijos insuficientes","sinais_estresse":"Agressão, cauda desbotada","notas":null,"foto_url":"/images/especies/labeo-bicolor.png","slug":"labeo-bicolor"},
{"id":"bala-shark","categoria":"agua-doce","nome_comum":"bala-shark","nome_cientifico":"Balantiocheilos melanopterus","temp_min":22,"temp_max":28,"ph_min":6,"ph_max":8,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400,"tamanho_adulto":30,"temperamento":"pacifico","cardume_min":5,"erros_comuns":"Aquário pequeno, tampa mal fechada (pula)","sinais_estresse":"Nado agitado, saltos","notas":null,"foto_url":"/images/especies/bala-shark.png","slug":"bala-shark"},
{"id":"cascudo-pepita-ouro-l18","categoria":"agua-doce","nome_comum":"Cascudo-pepita-ouro-L18","nome_cientifico":"Baryancistrus xanthellus","temp_min":18,"temp_max":26,"ph_min":5.5,"ph_max":7,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":25,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Decoração com poucas rochas, troncos e cavernas.","sinais_estresse":"Agitação","notas":null,"foto_url":"/images/especies/cascudo-pepita-ouro-l18.png","slug":"cascudo-pepita-ouro-l18"},
{"id":"barbo-denison","categoria":"agua-doce","nome_comum":"Barbo-denison","nome_cientifico":"Sahyadria denisonii","temp_min":18,"temp_max":25,"ph_min":6.5,"ph_max":7.8,"gh_min":5,"gh_max":25,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":250,"tamanho_adulto":15,"temperamento":"pacifico","cardume_min":6,"erros_comuns":"Água quente demais, cardume pequeno","sinais_estresse":"Cor pálida, apatia","notas":null,"foto_url":"/images/especies/barbo-denison.png","slug":"barbo-denison"},
{"id":"botia-yoyo","categoria":"agua-doce","nome_comum":"Botia-yoyo","nome_cientifico":"Botia almorhae","temp_min":24,"temp_max":30,"ph_min":6.5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":15,"temperamento":"pacifico","cardume_min":5,"erros_comuns":"Manter sozinho, fundo abrasivo","sinais_estresse":"Barbilhões gastos, escondido","notas":null,"foto_url":"/images/especies/botia-yoyo.png","slug":"botia-yoyo"},
{"id":"dojo","categoria":"agua-doce","nome_comum":"Dojô","nome_cientifico":"Misgurnus anguillicaudatus","temp_min":10,"temp_max":24,"ph_min":6.5,"ph_max":8,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150,"tamanho_adulto":20,"temperamento":"pacifico","cardume_min":3,"erros_comuns":"Água muito quente, sem substrato macio","sinais_estresse":"Inquietação, muco excessivo","notas":null,"foto_url":"/images/especies/dojo.png","slug":"dojo"},
{"id":"cascudo-clown","categoria":"agua-doce","nome_comum":"Cascudo-clown","nome_cientifico":"Panaqolus maccus","temp_min":23,"temp_max":28,"ph_min":6.5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":90,"tamanho_adulto":9,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Falta de madeira (dieta), superlotação","sinais_estresse":"Barriga encovada, apatia","notas":null,"foto_url":null,"slug":"cascudo-clown"},
{"id":"garra-panda","categoria":"agua-doce","nome_comum":"Garra-panda","nome_cientifico":"Garra flavatra","temp_min":22,"temp_max":28,"ph_min":6.5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80,"tamanho_adulto":7,"temperamento":"pacifico","cardume_min":5,"erros_comuns":"Pouca oxigenação/fluxo, grupo pequeno","sinais_estresse":"Cor apagada, respiração rápida","notas":null,"foto_url":"/images/especies/garra-panda.jpg","slug":"garra-panda"},
{"id":"peixe-corda","categoria":"agua-doce","nome_comum":"Peixe-corda","nome_cientifico":"Erpetoichthys calabaricus","temp_min":22,"temp_max":28,"ph_min":6,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":40,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Tampa aberta (foge), tankmates pequenos (predado)","sinais_estresse":"Fuga, recusa alimentar","notas":null,"foto_url":"/images/especies/peixe-corda.jpg","slug":"peixe-corda"},
{"id":"iriatherina-werneri","categoria":"agua-doce","nome_comum":"Iriatherina-werneri","nome_cientifico":"Iriatherina werneri","temp_min":22,"temp_max":30,"ph_min":5,"ph_max":7.5,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":60,"tamanho_adulto":4,"temperamento":"pacifico","cardume_min":8,"erros_comuns":"Companheiros rápidos (rouba comida), cardume pequeno","sinais_estresse":"Nadadeiras coladas, magreza","notas":null,"foto_url":"/images/especies/iriatherina-werneri.png","slug":"iriatherina-werneri"},
{"id":"caramujo-assassino","categoria":"agua-doce","nome_comum":"Caramujo-assassino","nome_cientifico":"Clea helena","temp_min":20,"temp_max":27,"ph_min":7,"ph_max":8,"gh_min":8,"gh_max":20,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20,"tamanho_adulto":2,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Manter com caramujos ornamentais (predados)","sinais_estresse":"Inatividade, concha danificada","notas":null,"foto_url":"/images/especies/caramujo-assassino.png","slug":"caramujo-assassino"},
{"id":"camarao-bambu","categoria":"agua-doce","nome_comum":"Camarao-bambu","nome_cientifico":"Atyopsis moluccensis","temp_min":23,"temp_max":28,"ph_min":6.5,"ph_max":7.5,"gh_min":6,"gh_max":15,"kh_min":null,"kh_max":null,"salinidade_min":null,"salinidade_max":null,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80,"tamanho_adulto":10,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Sem fluxo p/ filtrar partículas, cobre na água","sinais_estresse":"Filtragem manual do fundo, muda falha","notas":null,"foto_url":null,"slug":"camarao-bambu"},
{"id":"purple-tang","categoria":"marinho","nome_comum":"Purple-tang","nome_cientifico":"Zebrasoma xanthurum","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300,"tamanho_adulto":25,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Aquário pequeno, sem algas/vegetais","sinais_estresse":"Manchas HLLE, magreza","notas":null,"foto_url":"/images/especies/purple-tang.png","slug":"purple-tang"},
{"id":"anjo-bicolor","categoria":"marinho","nome_comum":"Anjo-bicolor","nome_cientifico":"Centropyge bicolor","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150,"tamanho_adulto":15,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Estresse na aclimatação, poucos refúgios","sinais_estresse":"Recusa alimentar, escondido","notas":null,"foto_url":"/images/especies/anjo-bicolor.png","slug":"anjo-bicolor"},
{"id":"anjo-potter","categoria":"marinho","nome_comum":"Anjo-potter","nome_cientifico":"Centropyge potteri","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150,"tamanho_adulto":10,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Iniciante (exigente), sem rocha madura","sinais_estresse":"Emagrecimento, apatia","notas":null,"foto_url":null,"slug":"anjo-potter"},
{"id":"blenio-midas","categoria":"marinho","nome_comum":"Blenio-midas","nome_cientifico":"Ecsenius midas","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":120,"tamanho_adulto":13,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Sem esconderijos altos, tankmates agressivos","sinais_estresse":"Escondido, cor desbotada","notas":null,"foto_url":"/images/especies/blenio-midas.png","slug":"blenio-midas"},
{"id":"blenio-tailspot","categoria":"marinho","nome_comum":"Blenio-tailspot","nome_cientifico":"Ecsenius stigmatura","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80,"tamanho_adulto":6,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Sem algas/rocha p/ pastar, competição","sinais_estresse":"Magreza, apatia","notas":null,"foto_url":"/images/especies/blenio-tailspot.png","slug":"blenio-tailspot"},
{"id":"camarao-bailarino","categoria":"marinho","nome_comum":"Camarao-bailarino","nome_cientifico":"Lysmata wurdemanni","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":40,"tamanho_adulto":5,"temperamento":"pacifico","cardume_min":2,"erros_comuns":"Confundir com espécies que comem corais, cobre","sinais_estresse":"Muda falha, inatividade","notas":null,"foto_url":"/images/especies/camarao-bailarino.png","slug":"camarao-bailarino"},
{"id":"camarao-stenopus","categoria":"marinho","nome_comum":"Camarao-stenopus","nome_cientifico":"Stenopus hispidus","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":80,"tamanho_adulto":8,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Manter em par não formado, tankmates pequenos","sinais_estresse":"Agressão, perda de garras","notas":null,"foto_url":"/images/especies/camarao-stenopus.png","slug":"camarao-stenopus"},
{"id":"camarao-sexy","categoria":"marinho","nome_comum":"Camarao-sexy","nome_cientifico":"Thor amboinensis","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":20,"tamanho_adulto":2,"temperamento":"pacifico","cardume_min":3,"erros_comuns":"Peixes que os predam, sem anêmona/coral hospedeiro","sinais_estresse":"Estresse, imobilidade","notas":null,"foto_url":"/images/especies/camarao-sexy.png","slug":"camarao-sexy"},
{"id":"baiacu-dogface","categoria":"marinho","nome_comum":"Baiacu-dogface","nome_cientifico":"Arothron nigropunctatus","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":400,"tamanho_adulto":30,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Reef (come inverts), dieta mole (dente cresce)","sinais_estresse":"Dente sobrecrescido, apatia","notas":null,"foto_url":"/images/especies/baiacu-dogface.png","slug":"baiacu-dogface"},
{"id":"anthias-dispar","categoria":"marinho","nome_comum":"Anthias-dispar","nome_cientifico":"Pseudanthias dispar","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":200,"tamanho_adulto":9,"temperamento":"pacifico","cardume_min":5,"erros_comuns":"Alimentar pouco (várias vezes/dia), macho único por grupo","sinais_estresse":"Magreza, cor apagada","notas":null,"foto_url":"/images/especies/anthias-dispar.png","slug":"anthias-dispar"},
{"id":"bodiao-coris-amarelo","categoria":"marinho","nome_comum":"Bodiao-coris-amarelo","nome_cientifico":"Halichoeres chrysus","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150,"tamanho_adulto":12,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Sem areia (dorme enterrado), tampa aberta","sinais_estresse":"Fuga, estresse","notas":null,"foto_url":"/images/especies/bodiao-coris-amarelo.png","slug":"bodiao-coris-amarelo"},
{"id":"bodiao-leopardo","categoria":"marinho","nome_comum":"Bodiao-leopardo","nome_cientifico":"Macropharyngodon meleagris","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":150,"tamanho_adulto":15,"temperamento":"pacifico","cardume_min":1,"erros_comuns":"Sem areia fina, aquário novo (sem copépodes)","sinais_estresse":"Magreza, recusa alimentar","notas":null,"foto_url":"/images/especies/bodiao-leopardo.png","slug":"bodiao-leopardo"},
{"id":"borboleta-auriga","categoria":"marinho","nome_comum":"Borboleta-auriga","nome_cientifico":"Chaetodon auriga","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":null,"kh_max":null,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":null,"calcio_max":null,"magnesio_min":null,"magnesio_max":null,"no3_max":null,"fosfato_max":null,"tipo_coral":null,"luz":null,"fluxo":null,"cuidado":null,"posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":300,"tamanho_adulto":20,"temperamento":"semi_agressivo","cardume_min":1,"erros_comuns":"Reef (belisca), sem quarentena","sinais_estresse":"Pontos brancos, magreza","notas":null,"foto_url":"/images/especies/borboleta-auriga.png","slug":"borboleta-auriga"},
{"id":"coral-caulastrea","categoria":"coral","nome_comum":"Coral-caulastrea","nome_cientifico":"Caulastrea furcata","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":8,"kh_max":11,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":400,"calcio_max":450,"magnesio_min":1300,"magnesio_max":1400,"no3_max":10,"fosfato_max":0.1,"tipo_coral":"LPS","luz":"media","fluxo":"baixo","cuidado":"iniciante","posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"notas":"Trumpet/candy cane. Cabeças ramificadas; expande à noite.","foto_url":"/images/especies/coral-caulastrea.png","slug":"coral-caulastrea"},
{"id":"coral-chalice","categoria":"coral","nome_comum":"Coral-chalice","nome_cientifico":"Echinophyllia aspera","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":8,"kh_max":11,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":400,"calcio_max":450,"magnesio_min":1300,"magnesio_max":1400,"no3_max":8,"fosfato_max":0.08,"tipo_coral":"LPS","luz":"baixa","fluxo":"baixo","cuidado":"intermediario","posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"notas":"Incrustante; luz baixa realça cores. Cuidado com queimadura.","foto_url":"/images/especies/coral-chalice.png","slug":"coral-chalice"},
{"id":"coral-hand-devil","categoria":"coral","nome_comum":"Coral-hand-devil","nome_cientifico":"Lobophytum sp.","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":8,"kh_max":11,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":380,"calcio_max":450,"magnesio_min":1300,"magnesio_max":1400,"no3_max":15,"fosfato_max":0.15,"tipo_coral":"mole","luz":"media","fluxo":"medio","cuidado":"iniciante","posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"notas":"Coral mole robusto; períodos de retração para trocar cutícula são normais.","foto_url":"/images/especies/coral-hand-devil.png","slug":"coral-hand-devil"},
{"id":"coral-cyphastrea","categoria":"coral","nome_comum":"Coral-cyphastrea","nome_cientifico":"Cyphastrea sp.","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":8,"kh_max":11,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":400,"calcio_max":450,"magnesio_min":1300,"magnesio_max":1400,"no3_max":5,"fosfato_max":0.05,"tipo_coral":"SPS","luz":"media","fluxo":"medio","cuidado":"intermediario","posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"notas":"Incrustante; tolera mais nutrientes que outros SPS.","foto_url":"/images/especies/coral-cyphastrea.png","slug":"coral-cyphastrea"},
{"id":"coral-micromussa","categoria":"coral","nome_comum":"Coral-micromussa","nome_cientifico":"Micromussa lordhowensis","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":8,"kh_max":11,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":400,"calcio_max":450,"magnesio_min":1300,"magnesio_max":1400,"no3_max":8,"fosfato_max":0.08,"tipo_coral":"LPS","luz":"baixa","fluxo":"baixo","cuidado":"intermediario","posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"notas":"Antes 'Acan lord'. Cores intensas sob luz baixa/média.","foto_url":"/images/especies/coral-micromussa.png","slug":"coral-micromussa"},
{"id":"coral-turbinaria-scroll","categoria":"coral","nome_comum":"Coral-turbinaria-scroll","nome_cientifico":"Turbinaria reniformis","temp_min":24,"temp_max":26,"ph_min":8.1,"ph_max":8.4,"gh_min":null,"gh_max":null,"kh_min":8,"kh_max":11,"salinidade_min":1.023,"salinidade_max":1.026,"calcio_min":400,"calcio_max":450,"magnesio_min":1300,"magnesio_max":1400,"no3_max":10,"fosfato_max":0.1,"tipo_coral":"LPS","luz":"media","fluxo":"medio","cuidado":"iniciante","posicao_planta":null,"co2":null,"dificuldade":null,"ambiente":null,"volume_min":null,"tamanho_adulto":null,"temperamento":null,"cardume_min":null,"erros_comuns":null,"sinais_estresse":null,"notas":"Coral copo/scroll amarelo; resistente e tolerante.","foto_url":"/images/especies/coral-turbinaria-scroll.png","slug":"coral-turbinaria-scroll"}
];
const _INCOMPATS = [{"especie_a":"Betta","especie_b":"Barbo-sumatra","gravidade":"critico","motivo":"O Barbo-sumatra belisca nadadeiras longas. O Betta, lento e de nadadeira ampla, é alvo fácil — acaba mutilado."},{"especie_a":"Neon-cardinal","especie_b":"Acara-bandeira","gravidade":"alerta","motivo":"O Acará-bandeira adulto come Neons. Convivem enquanto o bandeira é jovem — e um dia o cardume some."},{"especie_a":"Betta","especie_b":"Guppy","gravidade":"alerta","motivo":"O Betta ataca o Guppy macho, confundindo a cauda colorida com outro Betta."},{"especie_a":"Camarao-red-cherry","especie_b":"Acara-bandeira","gravidade":"alerta","motivo":"Qualquer ciclídeo médio come camarão. É alimento, não companheiro."},{"especie_a":"Kinguio","especie_b":"Acara-disco","gravidade":"critico","motivo":"Água fria x água quente. Um dos dois vive fora da faixa — os dois sofrem."},{"especie_a":"Cirurgiao-amarelo","especie_b":"Cirurgiao-amarelo","gravidade":"alerta","motivo":"Dois cirurgiões da mesma espécie brigam por território até um morrer, salvo em aquário muito grande."},{"especie_a":"Peixe-leao","especie_b":"Camarao-limpador","gravidade":"critico","motivo":"O peixe-leão come qualquer coisa que caiba na boca. O camarão cabe."},{"especie_a":"Anjo-imperador","especie_b":"Acropora","gravidade":"alerta","motivo":"Anjos grandes beliscam corais. Num reef, é questão de tempo."},{"especie_a":"Betta","especie_b":"Barbo-sumatra","gravidade":"critico","motivo":"O Barbo-sumatra belisca nadadeiras longas. O Betta acaba mutilado e sob estresse constante."},{"especie_a":"Betta","especie_b":"Acará-bandeira","gravidade":"alerta","motivo":"Ambos possuem nadadeiras longas e podem disputar território, resultando em agressões mútuas."},{"especie_a":"Betta","especie_b":"Gurami-azul","gravidade":"alerta","motivo":"São peixes territoriais e reconhecem um ao outro como rivais. As disputas são frequentes."},{"especie_a":"Neon-cardinal","especie_b":"Oscar","gravidade":"critico","motivo":"O Oscar enxerga o Neon apenas como alimento. Predação inevitável."},{"especie_a":"Neon-cardinal","especie_b":"Jack Dempsey","gravidade":"critico","motivo":"Grande diferença de porte. Os tetras são rapidamente predados."},{"especie_a":"Ramirezi","especie_b":"Ciclídeos Africanos (Mbunas)","gravidade":"critico","motivo":"Exigem parâmetros de água completamente diferentes (água ácida vs. alcalina). Além disso, os Mbunas intimidam e atacam os Ramirezis."},{"especie_a":"Acará-disco","especie_b":"Ciclídeo Yellow","gravidade":"critico","motivo":"Além da diferença de parâmetros, o Yellow é muito mais agressivo e competitivo."},{"especie_a":"Acará-disco","especie_b":"Oscar","gravidade":"critico","motivo":"O Oscar domina o ambiente e estressa constantemente os Discos."},{"especie_a":"Coridoras","especie_b":"Botia-palhaço","gravidade":"atencao","motivo":"Competem pelo mesmo espaço e alimento no fundo. Em aquários pequenos pode haver estresse."},{"especie_a":"Otocinclus","especie_b":"Oscar","gravidade":"alerta","motivo":"O Oscar pode atacar ou engolir os Otocinclus durante a noite."},{"especie_a":"Ancistrus","especie_b":"Acará-disco","gravidade":"atencao","motivo":"Em situações de fome, o Ancistrus pode aderir ao muco dos Discos, causando lesões."},{"especie_a":"Camarão Red Cherry","especie_b":"Barbo-sumatra","gravidade":"critico","motivo":"Os camarões tornam-se alimento rapidamente."},{"especie_a":"Camarão Amano","especie_b":"Oscar","gravidade":"critico","motivo":"Predação praticamente garantida."},{"especie_a":"Caramujo Neritina","especie_b":"Baiacu Valentini","gravidade":"critico","motivo":"Baiacus desgastam os dentes consumindo moluscos. A Neritina dificilmente sobrevive."},{"especie_a":"Ampulária","especie_b":"Botia-palhaço","gravidade":"critico","motivo":"Botias quebram facilmente a concha para consumir o molusco."},{"especie_a":"Camarão Crystal Red","especie_b":"Barbo-sumatra","gravidade":"critico","motivo":"Os camarões são caçados continuamente."},{"especie_a":"Acropora","especie_b":"Euphyllia Tocha","gravidade":"alerta","motivo":"Os tentáculos urticantes da Euphyllia queimam os tecidos da Acropora."},{"especie_a":"Favia","especie_b":"Zoanthus","gravidade":"atencao","motivo":"Durante a noite, os tentáculos varredores da Favia queimam os Zoanthus próximos."},{"especie_a":"Palythoa","especie_b":"Acropora","gravidade":"atencao","motivo":"Crescimento invasivo e competição química reduzem o crescimento da Acropora."},{"especie_a":"Sarcophyton","especie_b":"SPS (Acropora, Montipora, Stylophora)","gravidade":"alerta","motivo":"Liberação de compostos alelopáticos prejudica a expansão e crescimento dos SPS."},{"especie_a":"Xenia","especie_b":"Zoanthus","gravidade":"atencao","motivo":"A Xenia cresce rapidamente e pode cobrir completamente os Zoanthus."},{"especie_a":"Coral-estrela (GSP)","especie_b":"Montipora","gravidade":"atencao","motivo":"O GSP invade a base da Montipora e impede seu crescimento."},{"especie_a":"Peixe-palhaço Maroon","especie_b":"Firefish","gravidade":"alerta","motivo":"O Maroon é extremamente territorial e frequentemente mata Firefish em aquários pequenos."},{"especie_a":"Donzela Azul","especie_b":"Gobi Neon","gravidade":"alerta","motivo":"A Donzela domina o território e impede o Goby de se alimentar."},{"especie_a":"Cirurgião Branco","especie_b":"Cirurgião Amarelo","gravidade":"alerta","motivo":"Dois cirurgiões territoriais disputam espaço e alimento, especialmente em aquários menores que 600 L."},{"especie_a":"Foxface","especie_b":"Coral LPS pequeno (Acanthastrea, Blastomussa)","gravidade":"atencao","motivo":"Em deficiência alimentar, pode mordiscar pólipos de corais."},{"especie_a":"Camarão Limpador","especie_b":"Peixe-leão","gravidade":"critico","motivo":"O camarão torna-se presa do Peixe-leão."},{"especie_a":"Camarão Arlequim","especie_b":"Estrela-do-mar Linckia","gravidade":"critico","motivo":"O Camarão Arlequim alimenta-se exclusivamente de estrelas-do-mar, consumindo a Linckia."},{"especie_a":"Camarão Pistola","especie_b":"Camarão Red Cherry","gravidade":"atencao","motivo":"Em espaços reduzidos, o Pistola pode capturar pequenos camarões ornamentais."},{"especie_a":"Moreia Floco-de-Neve","especie_b":"Cardinal Banggai","gravidade":"critico","motivo":"Durante a noite, a Moreia pode capturar peixes pequenos que dormem próximos ao substrato."}];
console.log("[dados] " + _ESPECIES.length + " espécies | " + _INCOMPATS.length + " incompatibilidades");

// Caminhos de imagem atualizados do Aquabook (planilha 2026) — preenche apenas espécies que estavam sem foto.
const _FOTOS_ESPECIE = {
  "apistogramma-borellii": "/images/especies/apistogramma-borellii.jpg",
  "arowana-prata": "/images/especies/arowana-prata.jpg",
  "barbo-odessa": "/images/especies/barbo-odessa.jpg",
  "barbo-rosaceo": "/images/especies/barbo-rosaceo.jpg",
  "barbo-tico-tico": "/images/especies/barbo-tico-tico.jpg",
  "barrigudinho": "/images/especies/barrigudinho.jpg",
  "betta": "/images/especies/betta.jpg",
  "bicudo": "/images/especies/bicudo.jpg",
  "botia-kuhli": "/images/especies/botia-kuhli.jpg",
  "botia-palhaco": "/images/especies/botia-palhaco.jpg",
  "botia-zebra": "/images/especies/botia-zebra.jpg",
  "camarao-amano": "/images/especies/camarao-amano.jpg",
  "camarao-bambu": "/images/especies/camarao-bambu.jpg",
  "camarao-crystal-red": "/images/especies/camarao-crystal-red.jpg",
  "camarao-red-cherry": "/images/especies/camarao-red-cherry.jpg",
  "caramujo-ampularia": "/images/especies/caramujo-ampularia.jpg",
  "caramujo-neritina": "/images/especies/caramujo-neritina.jpg",
  "cascudo-clown": "/images/especies/cascudo-clown.jpg",
  "ciclideo-concha": "/images/especies/ciclideo-concha.jpg",
  "ciclideo-frontosa": "/images/especies/ciclideo-frontosa.jpg",
  "ciclideo-julidochromis": "/images/especies/ciclideo-julidochromis.jpg",
  "molinesia": "/images/especies/molinesia.jpg",
  "paraiso": "/images/especies/paraiso.jpg",
  "rasbora-arlequim": "/images/especies/rasbora-arlequim.jpg",
  "rasbora-brigittae": "/images/especies/rasbora-brigittae.jpg",
  "rasbora-escada": "/images/especies/rasbora-escada.jpg",
  "rasbora-galaxy": "/images/especies/rasbora-galaxy.jpg",
  "tanictis": "/images/especies/tanictis.jpg",
  "aguape": "/images/especies/aguape.jpg",
  "alternanthera-reineckii": "/images/especies/alternanthera-reineckii.jpg",
  "anubias-barteri": "/images/especies/anubias-barteri.jpg",
  "cabomba": "/images/especies/cabomba.jpg",
  "cryptocoryne-balansae": "/images/especies/cryptocoryne-balansae.jpg",
  "cryptocoryne-parva": "/images/especies/cryptocoryne-parva.jpg",
  "echinodorus-bleheri": "/images/especies/echinodorus-bleheri.jpg",
  "echinodorus-rubin": "/images/especies/echinodorus-rubin.jpg",
  "eleocharis-acicularis": "/images/especies/eleocharis-acicularis.jpg",
  "eleocharis-parvula": "/images/especies/eleocharis-parvula.jpg",
  "elodea-densa-lago": "/images/especies/elodea-densa-lago.jpg",
  "glossostigma": "/images/especies/glossostigma.jpg",
  "hemianthus-callitrichoides": "/images/especies/hemianthus-callitrichoides.jpg",
  "hornwort": "/images/especies/hornwort.jpg",
  "hygrophila-corymbosa": "/images/especies/hygrophila-corymbosa.jpg",
  "hygrophila-difformis": "/images/especies/hygrophila-difformis.jpg",
  "java-fern": "/images/especies/java-fern.jpg",
  "java-fern-windelov": "/images/especies/java-fern-windelov.jpg",
  "lentilha-dagua": "/images/especies/lentilha-dagua.jpg",
  "lilaeopsis": "/images/especies/lilaeopsis.jpg",
  "limnophila-sessiliflora": "/images/especies/limnophila-sessiliflora.jpg",
  "ludwigia-repens": "/images/especies/ludwigia-repens.jpg",
  "ludwigia-rubin": "/images/especies/ludwigia-rubin.jpg",
  "marsilea-hirsuta": "/images/especies/marsilea-hirsuta.jpg",
  "micranthemum-monte-carlo": "/images/especies/micranthemum-monte-carlo.jpg",
  "musgo-christmas": "/images/especies/musgo-christmas.jpg",
  "ninfeia": "/images/especies/ninfeia.jpg",
  "nymphaea-lotus": "/images/especies/nymphaea-lotus.jpg",
  "papiro": "/images/especies/papiro.jpg",
  "pistia": "/images/especies/pistia.jpg",
  "pogostemon-helferi": "/images/especies/pogostemon-helferi.jpg",
  "riccia-fluitans": "/images/especies/riccia-fluitans.jpg",
  "rotala-macrandra": "/images/especies/rotala-macrandra.jpg",
  "rotala-rotundifolia": "/images/especies/rotala-rotundifolia.jpg",
  "sagittaria-subulata": "/images/especies/sagittaria-subulata.jpg",
  "salvinia": "/images/especies/salvinia.jpg",
  "staurogyne-repens": "/images/especies/staurogyne-repens.jpg",
  "vitoria-regia": "/images/especies/vitoria-regia.jpg",
};
// Aplica no array em memória (fallback) apenas onde ainda estava sem foto.
let _fotosAplicadas = 0;
for (const e of _ESPECIES) {
  if (e && _FOTOS_ESPECIE[e.id] && !String(e.foto_url || "").trim()) { e.foto_url = _FOTOS_ESPECIE[e.id]; _fotosAplicadas++; }
}
console.log("[dados] fotos de espécies aplicadas no fallback: " + _fotosAplicadas);

// CORS — permitir domínio próprio (com e sem www) e Railway
app.use((req, res, next) => {
  const allowed = [
    "https://aqualifeaquarismo.com",
    "https://www.aqualifeaquarismo.com",
    "https://app.aqualifeaquarismo.com",
    "http://aqualifeaquarismo.com",
    "http://www.aqualifeaquarismo.com",
    "https://aqualife-os-production.up.railway.app",
  ];
  const origin = req.headers.origin;
  if (!origin || allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "../public")));

// ── Loja (e-commerce nativo) — catálogo: vitrine pública + gestão admin ──
const loja = registrarLoja({ app, query, withTransaction, exigeLogin, exigeAdmin, getConfig, setConfig,
  baseUrl: (process.env.APP_BASE_URL || "https://app.aqualifeaquarismo.com").replace(/\/$/, ""), enviarEmail });

// Pacotes e visitas manuais — rotas antes do fallback /api e wildcard.
registrarManutencoesManuais({app,query,withTransaction,exigeLogin,exigeAdmin});
registrarRadar({app,query,withTransaction,exigeLogin});

// ── Serviços (oportunidades de manutenção: técnico ↔ Aqualife) ──
const servicos = registrarServicos({ app, query, withTransaction, exigeLogin, exigeAdmin, enviarEmail,
  baseUrl: (process.env.APP_BASE_URL || "https://app.aqualifeaquarismo.com").replace(/\/$/, ""), upload, getConfig, setConfig });
// Lembrete de manutenção 1 dia antes — roda logo após subir e a cada 6h (idempotente via lembrete_enviado)
async function rodarLembretesServico() {
  try { if (servicos && servicos.enviarLembretes) { const r = await servicos.enviarLembretes(); if (r && r.enviados) console.log(`[servicos] lembretes enviados: ${r.enviados}`); } }
  catch (e) { console.warn("[servicos] lembretes falha:", e.message); }
  try { if (servicos && servicos.avisoFechamentoSemanal) { const r = await servicos.avisoFechamentoSemanal(); if (r && r.enviado) console.log("[servicos] aviso de fechamento semanal enviado"); } }
  catch (e) { console.warn("[servicos] aviso fechamento falha:", e.message); }
}
setTimeout(rodarLembretesServico, 90 * 1000).unref?.();
setInterval(rodarLembretesServico, 6 * 3600 * 1000).unref?.();

// Resumo mensal automático para influencers.
// Checa periodicamente e envia o resumo do mês anterior uma única vez (idempotente via log em banco).
// Auto-recuperável: se o servidor estiver fora do ar na virada do mês, envia assim que voltar.
async function rodarResumosMensais() {
  try { if (loja && loja.enviarResumosMensais) { const r = await loja.enviarResumosMensais({}); if (r && r.enviados) console.log(`[resumo-mensal] ${r.competencia}: ${r.enviados} enviado(s)`); } }
  catch (e) { console.warn("[resumo-mensal] falha:", e.message); }
}
setTimeout(rodarResumosMensais, 60 * 1000).unref?.();              // ~1 min após subir
setInterval(rodarResumosMensais, 6 * 3600 * 1000).unref?.();       // e a cada 6h


// ============================================================
// ENCICLOPÉDIA — ESPÉCIES (público, sem login)
// ============================================================
// Dados embutidos directamente — sem dependência de ficheiros externos

// ── Aquabook servido do banco (tabela `especie`), com fallback para o
//    array inline `_ESPECIES` caso a migração ainda não tenha sido rodada.
let _aquabookDbOk = null; // cache: true se as tabelas existem

async function _temTabelaAquabook() {
  if (_aquabookDbOk !== null) return _aquabookDbOk;
  try {
    await query("SELECT 1 FROM especie LIMIT 1");
    _aquabookDbOk = true;
  } catch {
    _aquabookDbOk = false;
  }
  return _aquabookDbOk;
}

// Busca incompatibilidades de uma espécie (por nome_comum) do banco ou do inline.
async function _incompatsDe(nome, usaDb) {
  const nomeL = (nome || "").toLowerCase();
  if (usaDb) {
    const r = await query(
      "SELECT especie_a, especie_b, gravidade, motivo FROM incompatibilidade WHERE lower(especie_a)=$1 OR lower(especie_b)=$1",
      [nomeL]
    );
    return r.rows;
  }
  return _INCOMPATS.filter(i =>
    i.especie_a?.toLowerCase() === nomeL || i.especie_b?.toLowerCase() === nomeL
  );
}

// Nunca cachear respostas de API — evita lista de aquários "presa" após
// criar/apagar (o navegador servia a resposta em cache até o F5).
app.use((req, res, next) => {
  if (req.path.startsWith("/api")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
  }
  next();
});

app.get("/api/especies", async (req, res) => {
  const { cat, q, limit } = req.query;
  // Padrão alto para não cortar o catálogo silenciosamente conforme novas
  // espécies são adicionadas (o admin lista todas; o catálogo precisa também).
  const lim = Math.min(parseInt(limit) || 5000, 10000);
  const projeta = e => ({
    id: e.id, categoria: e.categoria,
    nome_comum: e.nome_comum, nome_cientifico: e.nome_cientifico,
    temperamento: e.temperamento, volume_min: e.volume_min,
    tamanho_adulto: e.tamanho_adulto,
    temp_min: e.temp_min, temp_max: e.temp_max,
    ph_min: e.ph_min, ph_max: e.ph_max,
    dificuldade: e.dificuldade,
    foto_url: e.foto_url || "",
    slug: e.slug || e.id,
  });
  try {
    if (await _temTabelaAquabook()) {
      const params = [];
      let where = "WHERE ativo = true";
      if (cat) { params.push(cat); where += ` AND categoria = $${params.length}`; }
      if (q)   { params.push(`%${q.toLowerCase()}%`); where += ` AND (lower(nome_comum) LIKE $${params.length} OR lower(nome_cientifico) LIKE $${params.length})`; }
      params.push(lim);
      const r = await query(
        `SELECT dados FROM especie ${where} ORDER BY ordem NULLS LAST, nome_comum LIMIT $${params.length}`,
        params
      );
      return res.json(r.rows.map(row => projeta(row.dados)));
    }
  } catch (err) { console.error("[especies list]", err.message); }
  // fallback inline
  let lista = _ESPECIES;
  if (cat) lista = lista.filter(e => e.categoria === cat);
  if (q)   lista = lista.filter(e =>
    e.nome_comum?.toLowerCase().includes(q.toLowerCase()) ||
    e.nome_cientifico?.toLowerCase().includes(q.toLowerCase()));
  res.json(lista.slice(0, lim).map(projeta));
});

app.get("/api/especies/:id", async (req, res) => {
  try {
    if (await _temTabelaAquabook()) {
      const r = await query("SELECT dados FROM especie WHERE id=$1 AND ativo=true", [req.params.id]);
      if (!r.rows[0]) return res.status(404).json({ erro: "Espécie não encontrada." });
      const e = r.rows[0].dados;
      const incompatibilidades = await _incompatsDe(e.nome_comum, true);
      return res.json({ ...e, incompatibilidades });
    }
  } catch (err) { console.error("[especies id]", err.message); }
  const e = _ESPECIES.find(x => x.id === req.params.id);
  if (!e) return res.status(404).json({ erro: "Espécie não encontrada." });
  res.json({ ...e, incompatibilidades: await _incompatsDe(e.nome_comum, false) });
});

app.get("/api/especies/slug/:slug", async (req, res) => {
  try {
    if (await _temTabelaAquabook()) {
      const r = await query("SELECT dados FROM especie WHERE slug=$1 AND ativo=true", [req.params.slug]);
      if (!r.rows[0]) return res.status(404).json({ erro: "Espécie não encontrada." });
      const e = r.rows[0].dados;
      const incompatibilidades = await _incompatsDe(e.nome_comum, true);
      return res.json({ ...e, incompatibilidades });
    }
  } catch (err) { console.error("[especies slug]", err.message); }
  const e = _ESPECIES.find(x => x.slug === req.params.slug);
  if (!e) return res.status(404).json({ erro: "Espécie não encontrada." });
  res.json({ ...e, incompatibilidades: await _incompatsDe(e.nome_comum, false) });
});

// Monta o HTML de uma newsletter em destaque: 1 espécie do Aquabook + até 3 produtos + Instagram.
// Retorna {assunto, html} para o admin carregar no editor, revisar e enviar.
app.post("/api/admin/comunicacoes/montar-newsletter", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const BASE = (process.env.APP_BASE_URL || "https://app.aqualifeaquarismo.com").replace(/\/$/, "");
    const absURL = (u) => { u = String(u || ""); if (!u) return ""; return /^https?:\/\//i.test(u) ? u : (BASE + (u.startsWith("/") ? "" : "/") + u); };
    const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const titulo = String(b.titulo || "Novidades da Aqualife").slice(0, 160);
    const intro = String(b.intro || "").slice(0, 1000);
    // instagram: aceita ["url"] (antigo) ou [{url,titulo}] (novo)
    const instagram = (Array.isArray(b.instagram) ? b.instagram : [])
      .map((x) => (typeof x === "string" ? { url: x, titulo: "" } : { url: String(x && x.url || ""), titulo: String(x && x.titulo || "") }))
      .filter((x) => /^https?:\/\//i.test(x.url)).slice(0, 3);

    // Espécie em destaque
    let esp = null;
    const slug = String(b.especie_slug || "").trim();
    if (slug) {
      try {
        if (await _temTabelaAquabook()) { const r = await query("SELECT dados FROM especie WHERE slug=$1", [slug]); if (r.rows[0]) esp = r.rows[0].dados; }
      } catch {}
      if (!esp) esp = _ESPECIES.find((e) => e.slug === slug || e.id === slug) || null;
    }

    // Produtos (até 3)
    let prods = [];
    const ids = (Array.isArray(b.produto_ids) ? b.produto_ids : []).map((x) => String(x)).filter(Boolean).slice(0, 3);
    if (ids.length) {
      const r = await query(
        `SELECT p.id, p.nome, p.slug,
                (SELECT url FROM loja_imagem i WHERE i.produto_id=p.id ORDER BY i.capa DESC, i.ordem LIMIT 1) AS capa,
                (SELECT MIN(COALESCE(NULLIF(v.preco_promo_cents,0),v.preco_cents)) FROM loja_variacao v WHERE v.produto_id=p.id AND v.ativo=true) AS preco
         FROM loja_produto p WHERE p.id = ANY($1::uuid[])`, [ids]);
      const porId = {}; r.rows.forEach((x) => { porId[x.id] = x; });
      prods = ids.map((id) => porId[id]).filter(Boolean);
    }

    const brl = (c) => "R$ " + (Number(c || 0) / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const AGUA = "#0E5566", TINTA = "#12333F";

    const bloco = (inner) => `<tr><td style="padding:0 24px">${inner}</td></tr>`;
    let especieHtml = "";
    if (esp) {
      const foto = absURL(esp.foto_url);
      const linkEsp = `${BASE}/aquabook.html?especie=${encodeURIComponent(esp.slug || esp.id)}`;
      const meta = [esp.categoria, esp.temperamento, esp.volume_min ? ("mín. " + esp.volume_min + " L") : ""].filter(Boolean).join(" · ");
      especieHtml = bloco(`
        <div style="font-size:12px;letter-spacing:1px;color:${AGUA};font-weight:700;text-transform:uppercase;margin:6px 0 10px">🐠 Espécie em destaque</div>
        <a href="${linkEsp}" style="text-decoration:none;color:${TINTA}">
          ${foto ? `<img src="${foto}" alt="${esc(esp.nome_comum)}" width="552" style="width:100%;max-width:552px;border-radius:12px;display:block;margin-bottom:12px">` : ""}
          <div style="font-size:22px;font-weight:700;color:${TINTA}">${esc(esp.nome_comum || "")}</div>
          ${esp.nome_cientifico ? `<div style="font-style:italic;color:#5a7680;margin-top:2px">${esc(esp.nome_cientifico)}</div>` : ""}
          ${meta ? `<div style="font-size:13px;color:#5a7680;margin-top:6px">${esc(meta)}</div>` : ""}
        </a>
        <div style="margin-top:12px"><a href="${linkEsp}" style="display:inline-block;background:${AGUA};color:#fff;text-decoration:none;padding:10px 18px;border-radius:9px;font-weight:600;font-size:14px">Conhecer no Aquabook</a></div>`);
    }

    let produtosHtml = "";
    if (prods.length) {
      const cards = prods.map((p) => {
        const link = `${BASE}/produto.html?${p.slug ? "slug=" + encodeURIComponent(p.slug) : "id=" + p.id}`;
        const capa = absURL(p.capa);
        return `<td width="33.33%" valign="top" style="padding:6px">
          <a href="${link}" style="text-decoration:none;color:${TINTA};display:block;border:1px solid #e5edf0;border-radius:12px;overflow:hidden">
            ${capa ? `<img src="${capa}" alt="${esc(p.nome)}" width="176" style="width:100%;display:block;aspect-ratio:1/1;object-fit:cover">` : `<div style="height:120px;background:#f0f4f6"></div>`}
            <div style="padding:10px 12px">
              <div style="font-size:13px;font-weight:600;line-height:1.3;min-height:34px">${esc(p.nome || "")}</div>
              ${p.preco != null ? `<div style="font-size:15px;font-weight:700;color:${AGUA};margin-top:4px">${brl(p.preco)}</div>` : ""}
            </div>
          </a></td>`;
      }).join("");
      produtosHtml = bloco(`
        <div style="font-size:12px;letter-spacing:1px;color:${AGUA};font-weight:700;text-transform:uppercase;margin:26px 0 8px">🛒 Na nossa loja</div>
        <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr>${cards}</tr></table>
        <div style="margin-top:12px;text-align:center"><a href="${BASE}/loja.html" style="display:inline-block;background:#F97316;color:#fff;text-decoration:none;padding:11px 22px;border-radius:9px;font-weight:600;font-size:14px">Ver a loja completa</a></div>`);
    }

    let instaHtml = "";
    if (instagram.length) {
      const btns = instagram.map((u, i) => `<a href="${esc(u.url)}" style="display:inline-block;margin:4px;background:#fff;border:1px solid #e5edf0;color:${TINTA};text-decoration:none;padding:9px 16px;border-radius:9px;font-weight:600;font-size:13px">${esc(u.titulo || ("Publicação " + (i + 1)))} ↗</a>`).join("");
      instaHtml = bloco(`
        <div style="font-size:12px;letter-spacing:1px;color:${AGUA};font-weight:700;text-transform:uppercase;margin:26px 0 8px">📸 No nosso Instagram</div>
        <div style="text-align:center">${btns}</div>`);
    }

    const html = `<div style="background:#f4f7f8;padding:24px 0;font-family:Arial,Helvetica,sans-serif">
  <table width="600" cellpadding="0" cellspacing="0" align="center" style="max-width:600px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5edf0">
    <tr><td style="padding:22px 24px 6px;text-align:center">
      <img src="${BASE}/images/logo-azul.png" alt="Aqualife Aquarismo" height="40" style="height:40px">
    </td></tr>
    <tr><td style="padding:10px 24px 2px">
      <div style="font-size:22px;font-weight:700;color:${TINTA}">${esc(titulo)}</div>
      ${intro ? `<div style="font-size:15px;color:#3f5a63;line-height:1.6;margin-top:8px">${esc(intro).replace(/\n/g, "<br>")}</div>` : ""}
    </td></tr>
    ${especieHtml}
    ${produtosHtml}
    ${instaHtml}
    <tr><td style="padding:24px"><hr style="border:none;border-top:1px solid #e9eef0;margin:0 0 14px">
      <div style="font-size:12px;color:#9aa6ab;text-align:center">Aqualife Aquarismo — cuidando do equilíbrio, da saúde e da beleza do seu ecossistema aquático.<br>{{descadastro_bloco}}</div>
    </td></tr>
  </table>
</div>`.replace("{{descadastro_bloco}}", 'Não deseja mais receber? <a href="{{descadastro}}" style="color:#9aa6ab">Descadastrar</a>.');

    res.json({ ok: true, assunto: titulo, html });
  } catch (err) { console.error("[montar-newsletter]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

// Faixas de referência do motor (para o gráfico ao vivo no autodiagnóstico)
app.get("/api/motor/faixas", (req, res) => {
  const wt = req.query.water_type;
  if (wt && FAIXAS[wt]) return res.json(FAIXAS[wt]);
  res.json(FAIXAS);
});

app.get("/api/incompatibilidades", async (req, res) => {
  try {
    if (await _temTabelaAquabook()) {
      const r = await query("SELECT especie_a, especie_b, gravidade, motivo FROM incompatibilidade ORDER BY id");
      return res.json(r.rows);
    }
  } catch (err) { console.error("[incompatibilidades]", err.message); }
  res.json(_INCOMPATS);
});

// ============================================================
// AQUABOOK — GESTÃO (admin / gestor)
// ============================================================
const _CAMPOS_NUM = new Set([
  "temp_min","temp_max","ph_min","ph_max","gh_min","gh_max","kh_min","kh_max",
  "salinidade_min","salinidade_max","calcio_min","calcio_max","magnesio_min","magnesio_max",
  "no3_max","fosfato_max","volume_min","tamanho_adulto","cardume_min",
]);
const _CAMPOS_TXT = new Set([
  "categoria","nome_comum","nome_cientifico","tipo_coral","luz","fluxo","cuidado",
  "posicao_planta","co2","dificuldade","ambiente","temperamento","erros_comuns",
  "sinais_estresse","notas","foto_url","sugerido_por","slug",
]);

function _slugify(s) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

// Constrói um objeto de espécie limpo a partir do corpo enviado.
function _montarEspecie(body, id) {
  const e = { id };
  for (const k of _CAMPOS_TXT) {
    const v = body[k];
    e[k] = (v === undefined || v === null || String(v).trim() === "") ? null : String(v).trim();
  }
  for (const k of _CAMPOS_NUM) {
    const v = body[k];
    e[k] = (v === undefined || v === null || v === "") ? null : (isNaN(parseFloat(v)) ? null : parseFloat(v));
  }
  e.slug = body.slug ? _slugify(body.slug) : _slugify(body.nome_comum);
  return e;
}

// Lista completa para gestão
app.get("/api/admin/especies", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      "SELECT id, categoria, nome_comum, nome_cientifico, slug, sugerido_por, ativo FROM especie ORDER BY ordem NULLS LAST, nome_comum"
    );
    res.json(r.rows);
  } catch (err) {
    console.error("[admin especies list]", err.message);
    res.status(500).json({ erro: "Não foi possível listar. A migração do Aquabook já foi executada?" });
  }
});

// Sugestões do Aquabook — DEVEM vir antes de "/:id" senão o Express casa
// "sugestoes" como se fosse um id de espécie e devolve "Espécie não encontrada".
app.get("/api/admin/especies/sugestoes", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT s.*, COALESCE(u.name, s.autor_nome) as usuario_nome,
              (s.user_id IS NULL) as eh_visitante
       FROM especie_sugestao s
       LEFT JOIN app_user u ON u.id = s.user_id
       ORDER BY (s.status = 'em_moderacao') DESC, s.created_at DESC`
    );
    res.json(r.rows);
  } catch (err) {
    console.error("[admin/especies/sugestoes:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.patch("/api/admin/especies/sugestoes/:id", exigeLogin, exigeAdmin, async (req, res) => {
  const { status } = req.body; // aprovada | rejeitada
  if (!["aprovada", "rejeitada"].includes(status))
    return res.status(400).json({ erro: "status inválido" });
  try {
    // Lê a sugestão + nome de quem sugeriu (usuário logado ou visitante)
    const sr = await query(
      `SELECT s.*, COALESCE(u.name, s.autor_nome) AS autor
       FROM especie_sugestao s LEFT JOIN app_user u ON u.id = s.user_id
       WHERE s.id=$1`,
      [req.params.id]
    );
    const sug = sr.rows[0];
    if (!sug) return res.status(404).json({ erro: "sugestão não encontrada" });

    // Só cria a espécie quando é uma aprovação NOVA (evita duplicar em re-aprovações)
    const criarEspecie = status === "aprovada" && sug.status !== "aprovada";
    let especieCriada = null;

    await withTransaction(async (c) => {
      await c.query(
        `UPDATE especie_sugestao SET status=$1, moderado_por=$2, moderado_em=NOW() WHERE id=$3`,
        [status, req.usuario.id, sug.id]
      );

      if (criarEspecie) {
        // Monta a espécie a partir dos dados da sugestão (descrição vira "notas")
        const body = {
          nome_comum: sug.nome_comum,
          nome_cientifico: sug.nome_cientifico,
          categoria: ["agua-doce", "marinho", "coral", "planta"].includes(sug.categoria) ? sug.categoria : "agua-doce",
          foto_url: sug.foto_url,
          notas: sug.descricao,
          sugerido_por: sug.autor || "Sugestão da comunidade",
        };
        let id = _slugify(sug.nome_comum) || ("especie-" + sug.id.slice(0, 8));
        const existe = await c.query("SELECT 1 FROM especie WHERE id=$1", [id]);
        if (existe.rows[0]) id = id + "-" + sug.id.slice(0, 5);
        const e = _montarEspecie(body, id);
        const ordemR = await c.query("SELECT COALESCE(MAX(ordem),0)+1 AS n FROM especie");
        // ativo=false → entra desativada para o admin ajustar e publicar
        await c.query(
          `INSERT INTO especie (id, categoria, nome_comum, nome_cientifico, slug, sugerido_por, ordem, dados, ativo)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb, false)`,
          [e.id, e.categoria, e.nome_comum, e.nome_cientifico, e.slug, e.sugerido_por, ordemR.rows[0].n, JSON.stringify(e)]
        );
        especieCriada = { id: e.id, nome_comum: e.nome_comum };
        // Liga automaticamente os habitantes que nasceram desta sugestão à nova espécie
        await c.query("UPDATE habitante SET especie_id=$1 WHERE sugestao_id=$2", [e.id, sug.id]);
      }
    });

    res.json({
      ok: true, status,
      especie_criada: especieCriada, // { id, nome_comum } quando aprovada; senão null
    });
  } catch (err) {
    console.error("[admin/especies/sugestoes:patch]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Detalhe completo (todos os campos) para edição
app.get("/api/admin/especies/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query("SELECT dados, ativo FROM especie WHERE id=$1", [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ erro: "Espécie não encontrada." });
    res.json({ ...r.rows[0].dados, ativo: r.rows[0].ativo });
  } catch (err) {
    console.error("[admin especie get]", err.message);
    res.status(500).json({ erro: "Erro ao carregar espécie." });
  }
});

// Criar
app.post("/api/admin/especies", exigeLogin, exigeAdmin, async (req, res) => {
  const b = req.body || {};
  if (!b.nome_comum || !String(b.nome_comum).trim())
    return res.status(400).json({ erro: "Nome comum é obrigatório." });
  if (!b.categoria) return res.status(400).json({ erro: "Categoria é obrigatória." });
  try {
    let id = b.id ? _slugify(b.id) : _slugify(b.nome_comum);
    if (!id) id = "especie-" + Date.now();
    // garante id único
    const existe = await query("SELECT 1 FROM especie WHERE id=$1", [id]);
    if (existe.rows[0]) id = id + "-" + Date.now().toString().slice(-5);
    const e = _montarEspecie(b, id);
    const ordemR = await query("SELECT COALESCE(MAX(ordem),0)+1 AS n FROM especie");
    await query(
      `INSERT INTO especie (id, categoria, nome_comum, nome_cientifico, slug, sugerido_por, ordem, dados, ativo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb, true)`,
      [e.id, e.categoria, e.nome_comum, e.nome_cientifico, e.slug, e.sugerido_por, ordemR.rows[0].n, JSON.stringify(e)]
    );
    res.status(201).json({ ok: true, id: e.id });
  } catch (err) {
    console.error("[admin especie criar]", err.message);
    res.status(500).json({ erro: "Erro ao criar espécie." });
  }
});

// Editar
app.put("/api/admin/especies/:id", exigeLogin, exigeAdmin, async (req, res) => {
  const b = req.body || {};
  if (!b.nome_comum || !String(b.nome_comum).trim())
    return res.status(400).json({ erro: "Nome comum é obrigatório." });
  try {
    const atual = await query("SELECT 1 FROM especie WHERE id=$1", [req.params.id]);
    if (!atual.rows[0]) return res.status(404).json({ erro: "Espécie não encontrada." });
    const e = _montarEspecie(b, req.params.id);
    await query(
      `UPDATE especie SET categoria=$2, nome_comum=$3, nome_cientifico=$4, slug=$5,
       sugerido_por=$6, dados=$7::jsonb, atualizado_em=now() WHERE id=$1`,
      [e.id, e.categoria, e.nome_comum, e.nome_cientifico, e.slug, e.sugerido_por, JSON.stringify(e)]
    );
    res.json({ ok: true, id: e.id });
  } catch (err) {
    console.error("[admin especie editar]", err.message);
    res.status(500).json({ erro: "Erro ao salvar espécie." });
  }
});

// Excluir (desativa — mantém histórico)
app.delete("/api/admin/especies/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query("UPDATE especie SET ativo=false, atualizado_em=now() WHERE id=$1", [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ erro: "Espécie não encontrada." });
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin especie excluir]", err.message);
    res.status(500).json({ erro: "Erro ao excluir espécie." });
  }
});

// ---- Incompatibilidades (admin / gestor) ----
app.get("/api/admin/incompatibilidades", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query("SELECT id, especie_a, especie_b, gravidade, motivo FROM incompatibilidade ORDER BY id");
    res.json(r.rows);
  } catch (err) {
    console.error("[admin incompat list]", err.message);
    res.status(500).json({ erro: "Erro ao listar incompatibilidades." });
  }
});

app.post("/api/admin/incompatibilidades", exigeLogin, exigeAdmin, async (req, res) => {
  const { especie_a, especie_b, gravidade, motivo } = req.body || {};
  if (!especie_a || !especie_b) return res.status(400).json({ erro: "Informe as duas espécies." });
  try {
    const r = await query(
      "INSERT INTO incompatibilidade (especie_a, especie_b, gravidade, motivo) VALUES ($1,$2,$3,$4) RETURNING id",
      [String(especie_a).trim(), String(especie_b).trim(), gravidade || "atencao", (motivo || "").trim()]
    );
    res.status(201).json({ ok: true, id: r.rows[0].id });
  } catch (err) {
    console.error("[admin incompat criar]", err.message);
    res.status(500).json({ erro: "Erro ao criar incompatibilidade." });
  }
});

app.put("/api/admin/incompatibilidades/:id", exigeLogin, exigeAdmin, async (req, res) => {
  const { especie_a, especie_b, gravidade, motivo } = req.body || {};
  if (!especie_a || !especie_b) return res.status(400).json({ erro: "Informe as duas espécies." });
  try {
    const r = await query(
      "UPDATE incompatibilidade SET especie_a=$2, especie_b=$3, gravidade=$4, motivo=$5 WHERE id=$1",
      [req.params.id, String(especie_a).trim(), String(especie_b).trim(), gravidade || "atencao", (motivo || "").trim()]
    );
    if (!r.rowCount) return res.status(404).json({ erro: "Registro não encontrado." });
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin incompat editar]", err.message);
    res.status(500).json({ erro: "Erro ao salvar incompatibilidade." });
  }
});

app.delete("/api/admin/incompatibilidades/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query("DELETE FROM incompatibilidade WHERE id=$1", [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ erro: "Registro não encontrado." });
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin incompat excluir]", err.message);
    res.status(500).json({ erro: "Erro ao excluir incompatibilidade." });
  }
});

// ============================================================
// REDIRECT www → sem www
// ============================================================
app.use((req, res, next) => {
  const host = req.headers.host || "";
  if (host.startsWith("www.")) {
    return res.redirect(301, `https://aqualifeaquarismo.com${req.url}`);
  }
  next();
});

// ============================================================
// SAÚDE
// ============================================================
app.get("/api/saude", (_, res) =>
  res.json({ ok: true, versao: "2026-08-01-seguranca", ruleset: RULESET_VERSION, ia: Boolean(IA_KEY), db: "railway-pg" })
);

// ============================================================
// LOGIN
// ============================================================
app.post("/api/login", async (req, res) => {
  const { email, senha } = req.body;
  if (!email || !senha) return res.status(400).json({ erro: "e-mail e senha obrigatórios" });

  // Anti-brute-force: no máx. 8 tentativas por IP+e-mail a cada 15 min
  const ip = ipDe(req);
  const chaveEmail = (email || "").toLowerCase().trim();
  if (!rateLimit(`login:${ip}:${chaveEmail}`, 8, 15 * 60 * 1000) ||
      !rateLimit(`login-ip:${ip}`, 40, 15 * 60 * 1000)) {
    res.setHeader("Retry-After", "900");
    return res.status(429).json({ erro: "muitas tentativas. Aguarde alguns minutos e tente novamente." });
  }

  try {
    const r = await query(
      `SELECT u.id, u.name, u.email, u.role, u.organization_id, u.senha_hash,
              o.name as org_nome
       FROM app_user u
       JOIN organization o ON o.id = u.organization_id
       WHERE u.email = $1 AND u.ativo = true`,
      [email.toLowerCase().trim()]
    );
    const u = r.rows[0];
    if (!u) return res.status(401).json({ erro: "e-mail ou senha incorretos" });

    const ok = await verificarSenha(senha, u.senha_hash);
    if (!ok) return res.status(401).json({ erro: "e-mail ou senha incorretos" });

    const token = gerarToken({ id: u.id, role: u.role, org: u.organization_id });
    res.json({
      token,
      usuario: {
        id: u.id, name: u.name, email: u.email, role: u.role,
        organization_id: u.organization_id,
        organization: { name: u.org_nome },
      },
    });
  } catch (err) {
    console.error("[login]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.get("/api/eu", exigeLogin, async (req, res) => {
  try {
    const r = await query(
      `SELECT u.id, u.name, u.email, u.role, u.organization_id, COALESCE(u.influencer,false) AS influencer, o.name as org_nome
       FROM app_user u JOIN organization o ON o.id=u.organization_id WHERE u.id=$1`,
      [req.usuario.id]
    );
    const u = r.rows[0];
    if (!u) return res.status(404).json({ erro: "usuário não encontrado" });
    res.json({ ...u, organization: { name: u.org_nome } });
  } catch (err) {
    console.error("[api/eu]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Logout — revoga o token atual (invalidação imediata no servidor).
app.post("/api/logout", exigeLogin, async (req, res) => {
  try {
    await revogarToken(req.tokenPayload?.jti, req.tokenPayload?.exp);
    res.json({ ok: true });
  } catch (err) {
    console.error("[logout]", err.message);
    // Mesmo se a revogação falhar, o cliente deve limpar o token localmente.
    res.json({ ok: true });
  }
});

// ============================================================
// TÉCNICO — lista aquários que pode atender
// ============================================================
app.get("/api/tecnico/aquarios", exigeLogin, async (req, res) => {
  if (!["tecnico", "admin", "gestor", "aquarista"].includes(req.usuario.role))
    return res.status(403).json({ erro: "acesso restrito" });

  try {
    // Admin/gestor vê tudo; técnico vê pelos clientes da sua organização
    const r = await query(
      `SELECT a.id, a.label, a.water_type, a.volume_liters,
              o.name as org_nome, l.city
       FROM asset a
       JOIN organization o ON o.id = a.organization_id
       LEFT JOIN location l ON l.id = a.location_id
       ORDER BY o.name, a.label`,
      []
    );
    res.json(r.rows.map(row => ({
      id: row.id, label: row.label, water_type: row.water_type,
      volume_liters: row.volume_liters,
      organization: { name: row.org_nome },
      city: row.city,
    })));
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// TÉCNICO — registrar visita (★ MOTOR RECALCULA NO SERVIDOR)
// ============================================================
app.post("/api/visita", exigeLogin, async (req, res) => {
  if (!["tecnico", "admin", "gestor", "aquarista"].includes(req.usuario.role))
    return res.status(403).json({ erro: "acesso restrito" });

  const { asset_id, valores, observacao, client_id, service_order_id } = req.body;
  if (!asset_id || !valores)
    return res.status(400).json({ erro: "asset_id e valores são obrigatórios" });

  try {
    const aRes = await query(
      "SELECT id, water_type, organization_id, label FROM asset WHERE id=$1",
      [asset_id]
    );
    const asset = aRes.rows[0];
    if (!asset) return res.status(404).json({ erro: "aquário não encontrado" });

    // ★ o servidor decide — ignora qualquer nota que viesse do app
    let diag;
    try {
      diag = diagnosticar(valores, asset.water_type);
    } catch (e) {
      return res.status(400).json({ erro: "medição inválida: " + e.message });
    }

    // client_id é UUID do cliente para evitar duplicata offline
    const r = await query(
      `INSERT INTO reading
         (asset_id, organization_id, service_order_id, technician_id,
          source, values, health_score, urgency, confidence, diagnostico,
          ruleset_version, client_id, observacao)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        asset_id, asset.organization_id, service_order_id || null,
        req.usuario.id,
        req.usuario.role === "aquarista" ? "aquarista" : "tecnico",
        JSON.stringify(valores),
        diag.nota, diag.urgencia, diag.confianca,
        JSON.stringify({ alertas: diag.alertas, acoes: diag.acoes, parametros: diag.parametros }),
        diag.ruleset_version,
        // client_id pode vir como "visita-UUID" do frontend — guardar só o UUID
        client_id ? client_id.replace(/^visita-/, '') : null,
        observacao || null,
      ]
    );

    if (!r.rows[0])
      return res.json({ ok: true, duplicado: true, mensagem: "visita já registrada" });

    res.json({ ok: true, laudo: r.rows[0], diagnostico: diag });
  } catch (err) {
    console.error("[visita]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// CLIENTE — painel
// ============================================================
app.get("/api/cliente/painel", exigeLogin, async (req, res) => {
  try {
    // Encontra a org do cliente via app_user
    const orgId = req.usuario.organization_id;

    const assetsRes = await query(
      "SELECT id, label, water_type, volume_liters FROM asset WHERE organization_id=$1 ORDER BY label",
      [orgId]
    );

    const assets = assetsRes.rows;
    for (const a of assets) {
      const lRes = await query(
        `SELECT id, values, health_score, urgency, confidence, diagnostico, created_at, ruleset_version
         FROM reading WHERE asset_id=$1 ORDER BY created_at DESC LIMIT 8`,
        [a.id]
      );
      a.serie  = (lRes.rows || []).map(l => ({ d: l.created_at, nota: l.health_score, urg: l.urgency }));
      a.ultimo = lRes.rows[0] || null;
    }

    res.json({ ambientes: assets });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// CLIENTE — laudo (texto simples, IA opcional)
// ============================================================
app.get("/api/laudo/:id/cliente", exigeLogin, async (req, res) => {
  try {
    const r = await query(
      `SELECT rd.*, a.label as asset_label, a.water_type
       FROM reading rd JOIN asset a ON a.id = rd.asset_id
       WHERE rd.id=$1`,
      [req.params.id]
    );
    const l = r.rows[0];
    if (!l) return res.status(404).json({ erro: "laudo não encontrado" });

    // isolamento: qualquer papel não-staff só vê laudos da própria organização.
    // (Apenas admin/gestor/tecnico enxergam laudos de outras orgs.)
    if (!["admin", "gestor", "tecnico"].includes(req.usuario.role)) {
      const check = await query(
        "SELECT 1 FROM asset WHERE id=$1 AND organization_id=$2",
        [l.asset_id, req.usuario.organization_id]
      );
      if (!check.rows[0]) return res.status(403).json({ erro: "acesso negado" });
    }

    const diag  = l.diagnostico || {};
    const acoes = diag.acoes || [];

    if (!IA_KEY) {
      const texto = acoes.map(a => (a.hobby && a.hobby !== "—" ? a.hobby : a.tecnico))
                         .filter(Boolean).join(" ");
      return res.json({
        nota: l.health_score, urgencia: l.urgency,
        texto: texto || "Está tudo dentro do esperado. Seguimos a rotina.",
        fonte: "planilha",
      });
    }

    // Com IA — ela só redige, não decide
    try {
      const contexto = {
        nota: l.health_score, urgencia: l.urgency,
        aquario: l.asset_label,
        problemas: (diag.alertas || []).map(a => a.explicacao),
        acoes_tecnicas: acoes.map(a => a.tecnico).filter(Boolean),
      };
      const resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": IA_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 400,
          system:
            "Você escreve o laudo do aquário para o CLIENTE leigo. Não decida nada: " +
            "use SOMENTE a nota, os problemas e as ações que já foram calculados. " +
            "Explique em português simples, acolhedor, sem jargão. 2 a 4 frases. " +
            "Não invente números nem parâmetros que não estão no contexto.",
          messages: [{ role: "user", content: "Contexto:\n" + JSON.stringify(contexto, null, 2) }],
        }),
      });
      const j    = await resp.json();
      const texto = j?.content?.map(c => c.text).filter(Boolean).join(" ").trim();
      res.json({ nota: l.health_score, urgencia: l.urgency, texto, fonte: "ia" });
    } catch {
      const texto = acoes.map(a => a.hobby || a.tecnico).filter(Boolean).join(" ");
      res.json({ nota: l.health_score, urgencia: l.urgency, texto, fonte: "planilha-fallback" });
    }
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// RELATÓRIOS — histórico completo de parâmetros (gráficos de evolução)
// ============================================================
app.get("/api/aquarios/:id/historico", exigeLogin, async (req, res) => {
  try {
    const check = await query("SELECT id, label FROM asset WHERE id=$1 AND organization_id=$2",
      [req.params.id, req.usuario.organization_id]);
    if (!check.rows[0]) return res.status(404).json({ erro: "aquário não encontrado" });

    const r = await query(
      `SELECT id, values, health_score, urgency, observacao, created_at
       FROM reading WHERE asset_id=$1 ORDER BY created_at ASC LIMIT 30`,
      [req.params.id]
    );
    res.json({ aquario: check.rows[0].label, historico: r.rows });
  } catch (err) {
    console.error("[aquarios:historico]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// ESCLARECIMENTO
// ============================================================
app.post("/api/esclarecimento", exigeLogin, async (req, res) => {
  const { reading_id, pergunta } = req.body;
  if (!pergunta?.trim()) return res.status(400).json({ erro: "escreva sua dúvida" });

  try {
    const r = await query(
      `INSERT INTO esclarecimento (reading_id, organization_id, autor_id, pergunta, mensagem)
       VALUES ($1,$2,$3,$4,$4) RETURNING *`,
      [reading_id || null, req.usuario.organization_id, req.usuario.id, pergunta.trim()]
    );
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// ADMIN — pessoas
// ============================================================
app.get("/api/admin/pessoas", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT u.id, u.name, u.email, u.role, u.organization_id, u.ativo,
              COALESCE(u.influencer,false) AS influencer,
              o.name as org_nome
       FROM app_user u JOIN organization o ON o.id=u.organization_id
       WHERE u.ativo = true
       ORDER BY u.name`,
      []
    );
    res.json(r.rows.map(u => ({ ...u, organization: { name: u.org_nome } })));
  } catch (err) {
    console.error("[admin/pessoas]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/admin/pessoas", exigeLogin, exigeAdmin, async (req, res) => {
  const { nome, email, senha, papel, organization_id, acesso_care, care_dias } = req.body;
  if (!nome || !email || !senha) return res.status(400).json({ erro: "nome, e-mail e senha são obrigatórios" });
  if (senha.length < 8) return res.status(400).json({ erro: "senha precisa de ao menos 8 caracteres" });
  if (!["admin","gestor","tecnico","cliente","aquarista"].includes(papel))
    return res.status(400).json({ erro: "papel inválido" });

  const hash = await hashSenha(senha);
  const orgId = organization_id || req.usuario.organization_id;
  const emailNorm = email.toLowerCase().trim();

  try {
    const novo = await withTransaction(async (c) => {
      // Se o e-mail já pertence a alguém: se for um usuário ATIVO, é conflito real;
      // se for um usuário já EXCLUÍDO (inativo, resquício do soft-delete antigo),
      // limpamos esse registro para liberar o e-mail e seguimos com o cadastro.
      const ex = await c.query("SELECT id, ativo FROM app_user WHERE lower(email)=$1", [emailNorm]);
      if (ex.rows[0]) {
        if (ex.rows[0].ativo) { const e = new Error("e-mail já cadastrado"); e.conflito = true; throw e; }
        await hardDeleteUsuario(c, ex.rows[0].id);
      }
      const r = await c.query(
        `INSERT INTO app_user (name, email, senha_hash, role, organization_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, name, email, role, organization_id`,
        [nome, emailNorm, hash, papel, orgId]
      );
      return r.rows[0];
    });

    // Acesso Care/Academy de cortesia (para influencers/parceiros testarem sem pagar)
    // Nunca deve derrubar a criação do usuário: se falhar, o login já está válido.
    if (acesso_care) {
      try {
        const dias = parseInt(care_dias, 10);
        // dias > 0 → validade; 0 ou vazio → vitalício (sem data de expiração)
        const fim = (Number.isFinite(dias) && dias > 0) ? `NOW() + (${dias} * INTERVAL '1 day')` : "NULL";
        await query(
          `INSERT INTO subscription
             (user_id, organization_id, plano, founding_member, billing_cycle, price_cents,
              status, metodo, current_period_end, external_reference)
           VALUES ($1,$2,'Cortesia (Care/Academy)',false,'cortesia',0,'ativa','cortesia',${fim},$3)`,
          [novo.id, orgId, "CORTESIA-" + novo.id.slice(0, 8)]
        );
        novo.acesso_care = true;
      } catch (subErr) {
        console.error("[pessoas:cortesia]", subErr.message);
        novo.acesso_care = false;
        novo.aviso_cortesia = "Usuário criado, mas o acesso cortesia falhou. Conceda depois.";
      }
    }
    res.json(novo);
  } catch (err) {
    if (err.conflito || err.code === "23505") return res.status(409).json({ erro: "e-mail já cadastrado" });
    console.error("[criar pessoa]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// Exclusão definitiva de um usuário dentro de uma transação `c`.
// Preserva histórico (laudos, aquários) desvinculando; remove os dados
// pessoais (assinatura, pagamento, ticket, progresso). Retorna nº de linhas.
async function hardDeleteUsuario(c, uid) {
  // 1) Quebra a cadeia pagamento → subscription (pagamentos antes das assinaturas).
  await c.query("DELETE FROM pagamento WHERE user_id=$1", [uid]).catch(() => {});

  // 2) Descobre dinamicamente TODAS as colunas que referenciam app_user.
  const fks = await c.query(
    `SELECT con.conrelid::regclass::text AS tbl,
            att.attname               AS col,
            att.attnotnull            AS notnull,
            con.confdeltype           AS deltype
     FROM pg_constraint con
     JOIN pg_attribute att
       ON att.attrelid = con.conrelid AND att.attnum = ANY(con.conkey)
     WHERE con.confrelid = 'app_user'::regclass AND con.contype = 'f'`
  );
  for (const fk of fks.rows) {
    if (fk.deltype === "c") continue; // ON DELETE CASCADE — o banco cuida
    // Nomes vêm do catálogo do Postgres (não do usuário) — seguro.
    if (fk.notnull) {
      await c.query(`DELETE FROM ${fk.tbl} WHERE ${fk.col} = $1`, [uid]);       // registro sem sentido sem o usuário
    } else {
      await c.query(`UPDATE ${fk.tbl} SET ${fk.col} = NULL WHERE ${fk.col} = $1`, [uid]); // histórico preservado
    }
  }

  // 3) Remove o usuário — o e-mail volta a ficar livre.
  const del = await c.query("DELETE FROM app_user WHERE id=$1", [uid]);
  return del.rowCount;
}

app.delete("/api/admin/pessoas/:id", exigeLogin, exigeAdmin, async (req, res) => {
  const uid = req.params.id;
  if (uid === req.usuario.id)
    return res.status(400).json({ erro: "você não pode excluir a si mesmo" });
  try {
    const removido = await withTransaction((c) => hardDeleteUsuario(c, uid));
    if (!removido) return res.status(404).json({ erro: "usuário não encontrado" });
    res.json({ ok: true, removido: true });
  } catch (err) {
    console.error("[excluir pessoa]", err.message);
    res.status(500).json({ erro: "Não foi possível excluir agora. Tente novamente." });
  }
});

// Redefinir a senha de um usuário (admin entrega a nova senha ao usuário)
app.patch("/api/admin/pessoas/:id/senha", exigeLogin, exigeAdmin, async (req, res) => {
  const { senha } = req.body;
  if (!senha || senha.length < 8) return res.status(400).json({ erro: "senha precisa de ao menos 8 caracteres" });
  try {
    const hash = await hashSenha(senha);
    const r = await query(
      "UPDATE app_user SET senha_hash=$1, ativo=true WHERE id=$2 RETURNING email",
      [hash, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "usuário não encontrado" });
    res.json({ ok: true, email: r.rows[0].email });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// Altera o papel (acesso) de um usuário: cliente, tecnico, aquarista, gestor, admin
app.patch("/api/admin/pessoas/:id/papel", exigeLogin, exigeAdmin, async (req, res) => {
  const papel = String((req.body && req.body.papel) || "").trim();
  if (!["admin", "gestor", "tecnico", "cliente", "aquarista"].includes(papel))
    return res.status(400).json({ erro: "papel inválido" });
  if (req.params.id === req.usuario.id && papel !== "admin")
    return res.status(400).json({ erro: "você não pode remover o seu próprio acesso de administrador" });
  try {
    const r = await query(
      "UPDATE app_user SET role=$1 WHERE id=$2 RETURNING id, name, email, role",
      [papel, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "usuário não encontrado" });
    res.json({ ok: true, ...r.rows[0] });
  } catch (err) {
    console.error("[pessoas/papel]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Marca/desmarca um usuário como influencer (checkbox no admin)
app.patch("/api/admin/pessoas/:id/influencer", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const flag = req.body && req.body.influencer === true;
    const r = await query(
      "UPDATE app_user SET influencer=$1 WHERE id=$2 RETURNING id, name, email, COALESCE(influencer,false) AS influencer",
      [flag, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "usuário não encontrado" });
    res.json({ ok: true, ...r.rows[0] });
  } catch (err) {
    console.error("[admin/pessoas/influencer]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// ADMIN — GERIR CLIENTE (visão 360: conta, Care e manutenção)
// ============================================================
app.get("/api/admin/pessoas/:id/gestao", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const uR = await query(
      "SELECT id, name, email, role, organization_id, ativo FROM app_user WHERE id=$1",
      [req.params.id]
    );
    const u = uR.rows[0];
    if (!u) return res.status(404).json({ erro: "usuário não encontrado" });
    const agora = new Date();

    // Assinatura Care / cortesia mais recente (mesma lógica do exigeAssinatura)
    const sR = await query(
      `SELECT id, plano, billing_cycle, metodo, status, price_cents,
              current_period_end, founding_member, created_at
       FROM subscription WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [u.id]
    );
    const sub = sR.rows[0] || null;
    const care = sub ? {
      existe: true,
      plano: sub.plano, ciclo: sub.billing_cycle, metodo: sub.metodo, status: sub.status,
      cortesia: sub.metodo === "cortesia" || sub.billing_cycle === "cortesia",
      founding: !!sub.founding_member,
      vitalicio: !sub.current_period_end,
      vence: sub.current_period_end,
      ativa: sub.status === "ativa" && (!sub.current_period_end || new Date(sub.current_period_end) > agora),
      dias_restantes: sub.current_period_end
        ? Math.ceil((new Date(sub.current_period_end) - agora) / 864e5) : null,
    } : { existe: false };

    // Manutenção: agendamentos (solicitacao) ligados pelo e-mail do cliente
    let manutencao = { total: 0, ultima: null, pagamentos_em_dia: true, pendentes: 0, falhas: 0, historico: [] };
    try {
      const mR = await query(
        `SELECT id, plano, water_type, cidade, regiao, data_opcao1, data_opcao2,
                status, status_pagamento, valor_cobrado_cents, created_at
         FROM solicitacao WHERE lower(email)=lower($1) ORDER BY created_at DESC LIMIT 50`,
        [u.email]
      );
      const sols = mR.rows;
      const eh = (s, arr) => arr.includes(String(s || "").toLowerCase());
      const pagos = sols.filter(s => eh(s.status_pagamento, ["pago", "approved", "aprovado"]));
      const pendentes = sols.filter(s => eh(s.status_pagamento, ["pendente", "aguardando_pagamento"]));
      const falhas = sols.filter(s => eh(s.status_pagamento, ["falhou", "rejected"]));
      manutencao = {
        total: sols.length,
        ultima: (pagos[0] && pagos[0].created_at) || (sols[0] && sols[0].created_at) || null,
        pagamentos_em_dia: pendentes.length === 0 && falhas.length === 0,
        pendentes: pendentes.length, falhas: falhas.length,
        historico: sols.slice(0, 8),
      };
    } catch (e) { /* tabela solicitacao pode não existir em alguns ambientes */ }

    res.json({
      usuario: { id: u.id, name: u.name, email: u.email, role: u.role, ativo: u.ativo, organization_id: u.organization_id },
      care, manutencao,
    });
  } catch (err) {
    console.error("[pessoas:gestao]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Estender / conceder período grátis (Care/Academy) por N dias
app.post("/api/admin/pessoas/:id/care", exigeLogin, exigeAdmin, async (req, res) => {
  const dias = parseInt(req.body?.dias, 10);
  if (!Number.isFinite(dias) || dias <= 0)
    return res.status(400).json({ erro: "informe a quantidade de dias (maior que zero)" });
  try {
    const uR = await query("SELECT id, organization_id, email FROM app_user WHERE id=$1", [req.params.id]);
    const u = uR.rows[0];
    if (!u) return res.status(404).json({ erro: "usuário não encontrado" });

    const sR = await query(
      "SELECT id FROM subscription WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1", [u.id]
    );
    const sub = sR.rows[0];
    let vence;
    if (sub) {
      // Estende a partir do MAIOR entre (vencimento atual, agora); reativa se estava vencida.
      const r = await query(
        `UPDATE subscription
           SET current_period_end = GREATEST(COALESCE(current_period_end, NOW()), NOW()) + ($1 * INTERVAL '1 day'),
               status = 'ativa'
         WHERE id=$2 RETURNING current_period_end`,
        [dias, sub.id]
      );
      vence = r.rows[0].current_period_end;
    } else {
      // Sem assinatura: cria uma cortesia nova.
      const r = await query(
        `INSERT INTO subscription
           (user_id, organization_id, plano, founding_member, billing_cycle, price_cents,
            status, metodo, current_period_end, external_reference)
         VALUES ($1,$2,'Cortesia (Care/Academy)',false,'cortesia',0,'ativa','cortesia',
                 NOW() + ($3 * INTERVAL '1 day'), $4)
         RETURNING current_period_end`,
        [u.id, u.organization_id, dias, "CORTESIA-" + u.id.slice(0, 8) + "-" + Date.now().toString().slice(-4)]
      );
      vence = r.rows[0].current_period_end;
    }
    res.json({ ok: true, vence, dias_adicionados: dias });
  } catch (err) {
    console.error("[pessoas:care]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// ADMIN — clientes (organizações)
// ============================================================
app.get("/api/admin/clientes", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      "SELECT id, name, type, country FROM organization WHERE type != 'provider' ORDER BY name",
      []
    );
    const orgs = r.rows;
    for (const o of orgs) {
      const a = await query(
        "SELECT id, label, water_type, volume_liters FROM asset WHERE organization_id=$1",
        [o.id]
      );
      o.aquarios = a.rows;
    }
    res.json(orgs);
  } catch (err) {
    console.error("[admin/clientes]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});


app.delete("/api/admin/clientes/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    await withTransaction(async (c) => {
      // Nunca apagar ou modificar parcialmente um cliente que tem histórico contratual.
      const temPacote = await c.query(
        "SELECT 1 FROM manutencao_pacote_manual WHERE organization_id=$1 LIMIT 1", [req.params.id]);
      if (temPacote.rows[0]) {
        const err = new Error("Este cliente possui pacotes de manutenção. Preserve o histórico contratual.");
        err.status = 409; throw err;
      }
      await c.query("DELETE FROM reading WHERE organization_id=$1", [req.params.id]);
      await c.query("DELETE FROM asset WHERE organization_id=$1", [req.params.id]);
      await c.query("DELETE FROM location WHERE organization_id=$1", [req.params.id]);
      await c.query("DELETE FROM app_user WHERE organization_id=$1 AND role NOT IN ('admin','gestor')", [req.params.id]);
      await c.query("DELETE FROM organization WHERE id=$1", [req.params.id]);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ erro: err.status ? err.message : "Não foi possível apagar o cliente" });
  }
});

app.post("/api/admin/clientes", exigeLogin, exigeAdmin, async (req, res) => {
  const { nome, tipo, pais, cidade, aquario } = req.body || {};
  if (!String(nome || "").trim()) return res.status(400).json({ erro: "nome do cliente é obrigatório" });
  const total = req.body?.manutencoes_total == null || req.body.manutencoes_total === ""
    ? 0 : Number(req.body.manutencoes_total);
  if (!Number.isInteger(total) || total < 0 || total > 10000)
    return res.status(400).json({ erro: "informe uma quantidade válida de manutenções (0 para avulsa)" });

  try {
    const org = await withTransaction(async (c) => {
      const orgR = await c.query(
        "INSERT INTO organization (name, type, country) VALUES ($1,$2,$3) RETURNING *",
        [String(nome).trim(), tipo || "residential", pais || "BR"]
      );
      const criado = orgR.rows[0];
      const locR = await c.query(
        "INSERT INTO location (organization_id, label, city) VALUES ($1,$2,$3) RETURNING id",
        [criado.id, String(nome).trim(), cidade || null]
      );
      if (aquario?.water_type && aquario?.volume_liters) {
        await c.query(
          "INSERT INTO asset (organization_id, location_id, label, water_type, volume_liters, ativo) VALUES ($1,$2,$3,$4,$5,true)",
          [criado.id, locR.rows[0].id, aquario.label || "Aquário", aquario.water_type, aquario.volume_liters]
        );
      }
      if (total > 0) {
        await c.query(
          "INSERT INTO manutencao_pacote_manual (organization_id,descricao,total_visitas,criado_por) VALUES ($1,$2,$3,$4)",
          [criado.id, "Pacote inicial", total, req.usuario.id]
        );
      }
      return criado;
    });
    res.status(201).json(org);
  } catch (err) {
    console.error("[admin/clientes:criar]", err.code || err.message);
    res.status(500).json({ erro: "não foi possível criar o cliente" });
  }
});

app.post("/api/admin/aquario", exigeLogin, exigeAdmin, async (req, res) => {
  const { organization_id, label, water_type, volume_liters } = req.body;
  if (!organization_id || !water_type)
    return res.status(400).json({ erro: "cliente e tipo de água são obrigatórios" });

  try {
    const r = await query(
      "INSERT INTO asset (organization_id, label, water_type, volume_liters, ativo) VALUES ($1,$2,$3,$4,true) RETURNING *",
      [organization_id, label || "Aquário", water_type, volume_liters || null]
    );
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

app.get("/api/admin/laudos", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT rd.id, rd.health_score, rd.urgency, rd.created_at, rd.ruleset_version,
              a.label as asset_label, a.water_type, o.name as org_nome
       FROM reading rd
       JOIN asset a ON a.id = rd.asset_id
       JOIN organization o ON o.id = rd.organization_id
       ORDER BY rd.created_at DESC LIMIT 100`,
      []
    );
    res.json(r.rows.map(rd => ({
      id: rd.id, health_score: rd.health_score, urgency: rd.urgency,
      created_at: rd.created_at, ruleset_version: rd.ruleset_version,
      asset: { label: rd.asset_label, water_type: rd.water_type, organization: { name: rd.org_nome } },
    })));
  } catch (err) {
    console.error("[admin/laudos]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Detalhe completo de um laudo (para abrir o relatório no admin)
app.get("/api/admin/laudos/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT rd.id, rd.values, rd.health_score, rd.urgency, rd.confidence, rd.diagnostico,
              rd.observacao, rd.ruleset_version, rd.created_at,
              a.label AS asset_label, a.water_type, o.name AS org_nome
       FROM reading rd
       JOIN asset a ON a.id = rd.asset_id
       JOIN organization o ON o.id = rd.organization_id
       WHERE rd.id=$1`,
      [req.params.id]
    );
    const rd = r.rows[0];
    if (!rd) return res.status(404).json({ erro: "laudo não encontrado" });
    const diag = rd.diagnostico || {};
    res.json({
      id: rd.id,
      nota: rd.health_score, urgencia: rd.urgency, confianca: rd.confidence,
      ruleset: rd.ruleset_version, created_at: rd.created_at,
      aquario: rd.asset_label, water_type: rd.water_type, cliente: rd.org_nome,
      observacao: rd.observacao || diag.observacao || null,
      values: rd.values || {},
      parametros: diag.parametros || [],
      alertas: diag.alertas || [],
      acoes: diag.acoes || [],
    });
  } catch (err) {
    console.error("[admin/laudos/:id]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

app.get("/api/admin/esclarecimentos", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT e.*, u.name as autor_nome, u.email as autor_email
       FROM esclarecimento e JOIN app_user u ON u.id=e.autor_id
       ORDER BY e.created_at DESC`,
      []
    );
    res.json(r.rows);
  } catch (err) {
    console.error("[admin/esclarecimentos]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.patch("/api/admin/esclarecimentos/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const { resposta } = req.body;
    await query(
      "UPDATE esclarecimento SET resposta=$1, respondido=true, respondido_em=NOW() WHERE id=$2",
      [resposta, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin/esclarecimentos:patch]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});



// ============================================================
// AGENDAMENTO PÚBLICO (sem login)
// ============================================================
app.post("/api/agendamento", async (req, res) => {
  const {
    nome, email, telefone, pais, cidade, cep, water_type,
    volume_litros, plano, forma_pagamento,
    data_opcao1, data_opcao2,
    valor_visita, moeda, regiao, pricing_version
  } = req.body;

  if (!nome || !email || !telefone)
    return res.status(400).json({ erro: "nome, email e telefone são obrigatórios" });

  try {
    const r = await query(
      `INSERT INTO solicitacao
        (nome, email, telefone, pais, cidade, cep, water_type, volume_litros,
         plano, forma_pagamento, data_opcao1, data_opcao2,
         valor_visita, moeda, regiao, pricing_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      [nome, email, telefone, pais||"BR", cidade||null, cep||null,
       water_type||"freshwater", volume_litros||null,
       plano||"avulsa", forma_pagamento||"pix",
       data_opcao1||null, data_opcao2||null,
       valor_visita||null, moeda||"BRL",
       regiao||"outro", pricing_version||"p2.0"]
    );
    res.json({ id: r.rows[0]?.id, ok: true });
  } catch (err) {
    // Se a tabela não existir ainda, não quebrar o servidor
    console.error("[agendamento]", err.message);
    res.json({ ok: true, aviso: "agendamento recebido" });
  }
});

// Cotação pública (para o site mostrar o preço já validado pelo servidor, se quiser)
app.get("/api/agendamento/cotar", (req, res) => {
  const { water_type, volume, cep, cidade, plano, pagamento } = req.query;
  const q = orcarPreco(cep || "", cidade || "", water_type || "freshwater",
    parseFloat(volume) || 0, plano || "avulsa", pagamento || null);
  res.json(q);
});

// Checkout do agendamento: valida o preço no servidor e cria a cobrança no Mercado Pago
app.post("/api/agendamento/checkout", async (req, res) => {
  const { nome, email, telefone, cidade, cep, water_type, volume_litros,
          plano, forma_pagamento, data_opcao1, data_opcao2, aceite_termo } = req.body;
  if (!nome || !email || !telefone)
    return res.status(400).json({ erro: "nome, e-mail e telefone são obrigatórios" });
  if (!aceite_termo)
    return res.status(400).json({ erro: "É necessário ler e aceitar o Termo de Serviço para continuar.", termo_necessario: true });

  // 1) Recalcula o preço no servidor (nunca confia no cliente)
  const q = orcarPreco(cep || "", cidade || "", water_type || "freshwater",
    parseFloat(volume_litros) || 0, plano || "avulsa", forma_pagamento || null);

  if (!q.atende) return res.status(400).json({ erro: "Ainda não atendemos essa região online. Fale conosco pelo WhatsApp." });
  if (q.sob_consulta) return res.status(400).json({ erro: "Esse porte é sob consulta. Fale conosco pelo WhatsApp para um orçamento sob medida." });
  if (q.pais !== "BR") return res.status(400).json({ erro: "Pagamento online disponível apenas no Brasil. Em Portugal, agende pelo WhatsApp." });

  // Não confiar nos campos de preço ou forma de pagamento do navegador.
  if (!Object.hasOwn(PRICING_PLANOS, plano))
    return res.status(400).json({ erro: "Plano de manutenção inválido" });
  const planoInfo = PRICING_PLANOS[plano];
  if (planoInfo.antecipado && !["pix","cartao"].includes(forma_pagamento))
    return res.status(400).json({ erro: "Pacotes pré-pagos exigem PIX ou cartão à vista, em pagamento único" });
  // Recorrente cobra somente o ciclo mensal; pré-pago cobra o pacote inteiro no ato.
  const cobradoCents = Math.round((planoInfo.recorrente ? q.valor_mensal : q.valor_total) * 100);
  const totalCents = Math.round(q.valor_total * 100);
  const extRef = `AG-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    // 2) Grava a solicitação (com dados de pagamento)
    const sol = await query(
      `INSERT INTO solicitacao
         (nome, email, telefone, pais, cidade, cep, water_type, volume_litros,
          plano, forma_pagamento, data_opcao1, data_opcao2, valor_visita, moeda, regiao,
          pricing_version, valor_total_cents, valor_cobrado_cents, external_reference, status_pagamento, status,
          termo_versao, termo_aceito_em)
       VALUES ($1,$2,$3,'BR',$4,$5,$6,$7,$8,$9,$10,$11,$12,'BRL',$13,'p2.0',$14,$15,$16,'pendente','aguardando_pagamento',$17,NOW())
       RETURNING id`,
      [nome, email, telefone, cidade || null, cep || null, water_type || "freshwater",
       parseFloat(volume_litros) || null, plano || "avulsa", forma_pagamento || "pix",
       data_opcao1 || null, data_opcao2 || null, q.valor_visita, q.regiao,
       totalCents, cobradoCents, extRef, TERMO_VERSAO]
    );
    const solId = sol.rows[0].id;

    const titulo = `Aqualife — ${PRICING_TNOME[water_type] || "Aquário"} · ${planoInfo.nome}`;
    const backUrls = {
      success: `${BASE_URL}/site.html?ag=ok`,
      failure: `${BASE_URL}/site.html?ag=falha`,
      pending: `${BASE_URL}/site.html?ag=pendente`,
    };
    const notificationUrl = `${BASE_URL}/api/webhooks/mercadopago`;

    let initPoint;
    if (planoInfo.recorrente) {
      // Mensal / Mensal·2 → assinatura recorrente
      const pre = await criarPreapproval({
        valorCents: cobradoCents, payerEmail: email, externalReference: extRef,
        backUrl: backUrls.success, motivo: titulo,
      });
      initPoint = pre.init_point;
      await query("UPDATE solicitacao SET mp_preapproval_id=$1, mp_init_point=$2 WHERE id=$3",
        [pre.id, initPoint, solId]);
    } else {
      // Avulso / Trimestral / Semestral / Anual → pagamento único parcelado
      const pref = await criarPreference({
        titulo, valorCents: cobradoCents, payerEmail: email, externalReference: extRef,
        backUrls, notificationUrl,
        parcelasMax: planoInfo.antecipado ? 1 : (planoInfo.parcelas || 1),
        apenasPix: Boolean(planoInfo.antecipado && forma_pagamento === "pix"),
      });
      initPoint = pref.init_point;
      await query("UPDATE solicitacao SET mp_preference_id=$1, mp_init_point=$2 WHERE id=$3",
        [pref.id, initPoint, solId]);
    }

    res.json({ init_point: initPoint, valor_cobrado_cents: cobradoCents, recorrente: Boolean(planoInfo.recorrente) });
  } catch (err) {
    console.error("[agendamento/checkout]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

app.get("/api/admin/agendamentos", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      "SELECT * FROM solicitacao ORDER BY created_at DESC LIMIT 100", []
    );
    res.json(r.rows);
  } catch {
    res.json([]);
  }
});

app.patch("/api/admin/agendamentos/:id/status", exigeLogin, exigeAdmin, async (req, res) => {
  const { status } = req.body;
  try {
    await query("UPDATE solicitacao SET status=$1 WHERE id=$2", [status, req.params.id]);
    res.json({ ok: true });
  } catch(err) {
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// PAINEL FINANCEIRO — agendamentos + assinaturas Care + pagamentos
// ============================================================
const MESES_CICLO = {
  mensal:1, mensal_2x:1, semanal:1,
  trimestral:3, semestral:6, anual:12,
  quinzenal_trimestral:3, quinzenal_semestral:6, quinzenal_anual:12,
  semanal_trimestral:3, semanal_semestral:6, semanal_anual:12
};
app.get("/api/admin/financeiro", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    // taxa estimada (%) para quando o valor real do MP ainda não chegou
    let taxaPct = 4.99;
    try { const r = await getConfig("mp_taxa_percent"); if (r) taxaPct = parseFloat(r) || taxaPct; } catch {}
    const pago = s => s === "pago" || s === "approved" || s === "aprovado";
    // preenche taxa/líquido: usa o real; se faltar e estiver pago, estima pelo %
    const comTaxa = (row, brutoCents, statusPagto) => {
      let taxa = row.taxa_cents, liquido = row.liquido_cents, estimado = false;
      if ((taxa == null || liquido == null) && pago(statusPagto)) {
        taxa = Math.round((brutoCents || 0) * taxaPct / 100);
        liquido = (brutoCents || 0) - taxa;
        estimado = true;
      }
      return { ...row, taxa_cents: taxa, liquido_cents: liquido, taxa_estimada: estimado };
    };

    // 1) Agendamentos de manutenção (solicitacao)
    let agendamentos = [];
    try {
      agendamentos = (await query(
        `SELECT id, nome, email, telefone, cidade, regiao, water_type, volume_litros,
                plano, forma_pagamento, moeda, valor_cobrado_cents, valor_total_cents,
                status, status_pagamento, data_opcao1, data_opcao2, taxa_cents, liquido_cents,
                mp_preference_id, mp_preapproval_id, external_reference, created_at
         FROM solicitacao ORDER BY created_at DESC LIMIT 300`, []
      )).rows.map(a => comTaxa(a, a.valor_cobrado_cents, a.status_pagamento));
    } catch { agendamentos = []; }

    // 2) Assinaturas do Aqualife Care (subscription + dono)
    let assinaturas = [];
    try {
      assinaturas = (await query(
        `SELECT s.id, s.plano, s.billing_cycle, s.price_cents, s.status, s.founding_member,
                s.metodo, s.current_period_end, s.mercadopago_subscription_id,
                s.external_reference, s.created_at,
                u.name AS cliente_nome, u.email AS cliente_email
         FROM subscription s
         LEFT JOIN app_user u ON u.id = s.user_id
         ORDER BY s.created_at DESC LIMIT 300`, []
      )).rows;
    } catch { assinaturas = []; }

    // 3) Histórico de pagamentos confirmados (pagamento)
    let pagamentos = [];
    try {
      pagamentos = (await query(
        `SELECT p.id, p.subscription_id, p.mercadopago_payment_id, p.valor_cents, p.moeda,
                p.status, p.metodo, p.external_reference, p.created_at, p.taxa_cents, p.liquido_cents,
                u.name AS cliente_nome, u.email AS cliente_email
         FROM pagamento p
         LEFT JOIN app_user u ON u.id = p.user_id
         ORDER BY p.created_at DESC LIMIT 300`, []
      )).rows.map(p => comTaxa(p, p.valor_cents, p.status));
    } catch { pagamentos = []; }

    // 4) KPIs
    const agPagos = agendamentos.filter(a => pago(a.status_pagamento));
    const pgPagos = pagamentos.filter(p => pago(p.status));
    const receitaAgend = agPagos.reduce((s, a) => s + (a.valor_cobrado_cents || 0), 0);
    const receitaAssin = pgPagos.reduce((s, p) => s + (p.valor_cents || 0), 0);
    const taxasAgend = agPagos.reduce((s, a) => s + (a.taxa_cents || 0), 0);
    const taxasAssin = pgPagos.reduce((s, p) => s + (p.taxa_cents || 0), 0);
    const liquidoTotal = agPagos.reduce((s, a) => s + (a.liquido_cents ?? a.valor_cobrado_cents ?? 0), 0)
                       + pgPagos.reduce((s, p) => s + (p.liquido_cents ?? p.valor_cents ?? 0), 0);

    const ativas = assinaturas.filter(s => s.status === "ativa");
    const mrrCents = ativas.reduce((s, a) =>
      s + Math.round((a.price_cents || 0) / (MESES_CICLO[a.billing_cycle] || 1)), 0);

    const agora = Date.now(), em30 = agora + 30 * 864e5;
    const dNow = new Date(); const mesAtual = `${dNow.getFullYear()}-${String(dNow.getMonth()+1).padStart(2,"0")}`;
    const renov30 = ativas.filter(a => a.current_period_end &&
      new Date(a.current_period_end).getTime() >= agora &&
      new Date(a.current_period_end).getTime() <= em30);

    // taxas do mês corrente
    const noMes = (d) => d && `${new Date(d).getFullYear()}-${String(new Date(d).getMonth()+1).padStart(2,"0")}` === mesAtual;
    const taxasMes = agPagos.filter(a => noMes(a.created_at)).reduce((s,a)=>s+(a.taxa_cents||0),0)
                   + pgPagos.filter(p => noMes(p.created_at)).reduce((s,p)=>s+(p.taxa_cents||0),0);

    // Série mensal (últimos 6 meses) para os gráficos
    const chave = d => `${new Date(d).getFullYear()}-${String(new Date(d).getMonth()+1).padStart(2,"0")}`;
    const meses = [];
    for (let i = 5; i >= 0; i--) { const d = new Date(dNow.getFullYear(), dNow.getMonth()-i, 1); meses.push(chave(d)); }
    const serie = meses.map(m => {
      const ag = agPagos.filter(a => chave(a.created_at) === m);
      const pgg = pgPagos.filter(p => chave(p.created_at) === m);
      const bruto = ag.reduce((s,a)=>s+(a.valor_cobrado_cents||0),0) + pgg.reduce((s,p)=>s+(p.valor_cents||0),0);
      const taxa = ag.reduce((s,a)=>s+(a.taxa_cents||0),0) + pgg.reduce((s,p)=>s+(p.taxa_cents||0),0);
      const liq = ag.reduce((s,a)=>s+(a.liquido_cents??a.valor_cobrado_cents??0),0) + pgg.reduce((s,p)=>s+(p.liquido_cents??p.valor_cents??0),0);
      return { mes: m, bruto_cents: bruto, taxa_cents: taxa, liquido_cents: liq,
               agendamentos_cents: ag.reduce((s,a)=>s+(a.valor_cobrado_cents||0),0),
               assinaturas_cents: pgg.reduce((s,p)=>s+(p.valor_cents||0),0) };
    });

    // Distribuição de status dos agendamentos (para o gráfico de rosca)
    const dist = { pago:0, pendente:0, falhou:0 };
    agendamentos.forEach(a => {
      if (pago(a.status_pagamento)) dist.pago++;
      else if (a.status_pagamento === "falhou") dist.falhou++;
      else dist.pendente++;
    });

    const kpis = {
      receita_total_cents: receitaAgend + receitaAssin,
      receita_liquida_cents: liquidoTotal,
      taxas_total_cents: taxasAgend + taxasAssin,
      taxas_mes_cents: taxasMes,
      receita_agendamentos_cents: receitaAgend,
      receita_assinaturas_cents: receitaAssin,
      agendamentos_pagos: agPagos.length,
      agendamentos_pendentes: agendamentos.filter(a => !pago(a.status_pagamento) && a.status_pagamento !== "falhou").length,
      assinaturas_ativas: ativas.length,
      assinaturas_pendentes: assinaturas.filter(s => s.status === "pendente").length,
      assinaturas_canceladas: assinaturas.filter(s => s.status === "cancelada").length,
      mrr_cents: mrrCents,
      renovacoes_30d: renov30.length,
      taxa_percent: taxaPct,
    };

    res.json({ kpis, agendamentos, assinaturas, pagamentos, serie, dist });
  } catch (err) {
    console.error("[financeiro]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// AQUALIFE ANALYTICS
// ============================================================
// Ingestão pública de eventos (assíncrona; responde 204 rápido)
app.post("/api/analytics/collect", async (req, res) => {
  res.sendStatus(204); // não bloqueia o cliente
  try {
    // Respeita opt-out (LGPD): cliente sinaliza dnt=1 no corpo
    if (req.body?.dnt) return;
    const fwd = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const ip = fwd || req.socket?.remoteAddress || null;
    const meta = { ip, ua: req.headers["user-agent"] || "", country: paisDosHeaders(req.headers) };
    await coletarEventos(meta, req.body?.events || []);
  } catch (err) {
    console.error("[analytics/collect]", err.message);
  }
});

// Visão geral (admin)
app.get("/api/admin/analytics/overview", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    res.json(await visaoGeral(req.query.range || "7d"));
  } catch (err) {
    console.error("[analytics/overview]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// Funil de conversão (admin)
app.get("/api/admin/analytics/funnel", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    res.json(await funil(req.query.range || "30d"));
  } catch (err) {
    console.error("[analytics/funnel]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// Analytics por página / seção (admin)
app.get("/api/admin/analytics/sections", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    res.json(await secoes(req.query.range || "30d"));
  } catch (err) {
    console.error("[analytics/sections]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// Alertas inteligentes (admin)
app.get("/api/admin/analytics/alerts", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    res.json(await alertas(req.query.range || "30d"));
  } catch (err) {
    console.error("[analytics/alerts]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// Insights IA — último relatório gerado
app.get("/api/admin/analytics/insights", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query("SELECT periodo, resumo, insights, gerado_em FROM analytics_insight ORDER BY gerado_em DESC LIMIT 1", []);
    res.json({ ia: Boolean(IA_KEY), ultimo: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// Insights IA — gera um novo relatório (Aqualife Intelligence)
app.post("/api/admin/analytics/insights", exigeLogin, exigeAdmin, async (req, res) => {
  if (!IA_KEY) return res.status(400).json({ erro: "IA não configurada (defina ANTHROPIC_API_KEY).", ia: false });
  const range = req.body?.range || "30d";
  try {
    const ctx = await contextoInsights(range);
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": IA_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1600,
        system:
          "Você é o Aqualife Intelligence, um consultor de produto sênior de um ecossistema de aquarismo " +
          "(site institucional + SaaS Aqualife Care, com Aquabook, Academy, agendamento e assinaturas). " +
          "Analise os dados REAIS de product analytics e gere recomendações ACIONÁVEIS para evoluir o produto. " +
          "Use SOMENTE os números do contexto; nunca invente dados. Seja específico e prático. " +
          "Cubra, quando os dados permitirem, os ângulos: UX, Conteúdo, Aquabook, Academy, Conversão, SEO e Negócio. " +
          "Responda em português do Brasil e retorne APENAS um JSON válido, sem texto fora dele, no formato: " +
          '{"resumo":"1 parágrafo executivo","insights":[{"categoria":"UX","titulo":"curto","recomendacao":"o que fazer, prático","base":"o dado que sustenta"}]}. ' +
          "No máximo 8 insights, ordenados do maior para o menor impacto. Se faltarem dados para um ângulo, não force.",
        messages: [{ role: "user", content: "Dados do período:\n" + JSON.stringify(ctx, null, 2) }],
      }),
    });
    const j = await resp.json();
    const bruto = j?.content?.map(c => c.text).filter(Boolean).join("").trim() || "";
    // extrai o JSON da resposta
    let parsed = null;
    try { parsed = JSON.parse(bruto); }
    catch { const m = bruto.match(/\{[\s\S]*\}/); if (m) { try { parsed = JSON.parse(m[0]); } catch {} } }
    if (!parsed || !Array.isArray(parsed.insights))
      return res.status(502).json({ erro: "A IA respondeu em formato inesperado. Tente de novo.", bruto: bruto.slice(0, 400) });

    const ins = await query(
      "INSERT INTO analytics_insight (periodo, resumo, insights) VALUES ($1,$2,$3) RETURNING gerado_em",
      [range, parsed.resumo || "", JSON.stringify(parsed.insights)]
    );
    res.json({ ia: true, periodo: range, resumo: parsed.resumo || "", insights: parsed.insights, gerado_em: ins.rows[0].gerado_em });
  } catch (err) {
    console.error("[analytics/insights:post]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// TERMO DE SERVIÇO — conteúdo, status e aceite
// ============================================================
function ipDaReq(req) {
  const fwd = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket?.remoteAddress || null;
}

// Conteúdo atual do termo (público)
app.get("/api/termo", (_req, res) => {
  res.json({ versao: TERMO_VERSAO, titulo: TERMO_TITULO, atualizado: TERMO_ATUALIZADO, html: TERMO_HTML });
});

// Status de aceite do usuário logado
app.get("/api/termo/status", exigeLogin, async (req, res) => {
  try {
    const r = await query(
      "SELECT termo_versao, aceito_em FROM termo_aceite WHERE user_id=$1 ORDER BY aceito_em DESC LIMIT 1",
      [req.usuario.id]
    );
    const ult = r.rows[0];
    res.json({
      versao_atual: TERMO_VERSAO,
      aceito: !!(ult && ult.termo_versao === TERMO_VERSAO),
      versao_aceita: ult?.termo_versao || null,
      aceito_em: ult?.aceito_em || null,
    });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// Registra o aceite do usuário logado (portal)
app.post("/api/termo/aceite", exigeLogin, async (req, res) => {
  try {
    await query(
      `INSERT INTO termo_aceite (user_id, termo_versao, ip, user_agent, origem)
       VALUES ($1,$2,$3,$4,'portal')`,
      [req.usuario.id, TERMO_VERSAO, ipDaReq(req), (req.headers["user-agent"] || "").slice(0, 300)]
    );
    res.json({ ok: true, versao: TERMO_VERSAO, aceito_em: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// UPLOAD DE FOTOS POR VISITA
// ============================================================
app.post("/api/visita/:id/fotos", exigeLogin, upload.array("fotos", 10), async (req, res) => {
  if (!["tecnico","admin","gestor","aquarista"].includes(req.usuario.role))
    return res.status(403).json({ erro: "acesso restrito" });

  const arquivos = (req.files || []).map(f => `/uploads/${f.filename}`);
  if (!arquivos.length) return res.status(400).json({ erro: "nenhuma imagem enviada" });

  try {
    // Guardar URLs das fotos no JSON do reading
    await query(
      `UPDATE reading SET diagnostico = jsonb_set(
        COALESCE(diagnostico, '{}'),
        '{fotos}',
        $1::jsonb
      ) WHERE id = $2`,
      [JSON.stringify(arquivos), req.params.id]
    );
    res.json({ ok: true, fotos: arquivos });
  } catch (err) {
    console.error("[fotos]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// ÁREA DO USUÁRIO — trocar senha (logado)
// ============================================================
app.put("/api/eu/senha", exigeLogin, async (req, res) => {
  const { senhaAtual, novaSenha } = req.body;
  if (!senhaAtual || !novaSenha) return res.status(400).json({ erro: "senha atual e nova senha obrigatórias" });
  if (novaSenha.length < 8) return res.status(400).json({ erro: "a nova senha deve ter pelo menos 8 caracteres" });
  try {
    const r = await query("SELECT senha_hash FROM app_user WHERE id=$1", [req.usuario.id]);
    const ok = await verificarSenha(senhaAtual, r.rows[0].senha_hash);
    if (!ok) return res.status(401).json({ erro: "senha atual incorreta" });
    const hash = await hashSenha(novaSenha);
    await query("UPDATE app_user SET senha_hash=$1 WHERE id=$2", [hash, req.usuario.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error("[eu/senha]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// ÁREA DO USUÁRIO — assinatura + histórico de pagamentos
// ============================================================
app.get("/api/eu/assinatura", exigeLogin, async (req, res) => {
  try {
    const sub = await query(
      `SELECT * FROM subscription WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [req.usuario.id]
    );
    const pagamentos = await query(
      `SELECT id, valor_cents, moeda, status, metodo, created_at FROM pagamento
       WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20`,
      [req.usuario.id]
    );
    res.json({ assinatura: sub.rows[0] || null, pagamentos: pagamentos.rows });
  } catch (err) {
    console.error("[eu/assinatura]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// RECUPERAÇÃO DE SENHA
// ============================================================
app.post("/api/auth/esqueci-senha", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ erro: "e-mail obrigatório" });

  // Anti-abuso: limita disparos de recuperação por IP (evita flood de e-mails/enumeração)
  const ip = ipDe(req);
  if (!rateLimit(`reset:${ip}`, 5, 15 * 60 * 1000)) {
    res.setHeader("Retry-After", "900");
    return res.status(429).json({ erro: "muitas solicitações. Aguarde alguns minutos." });
  }

  try {
    const r = await solicitarRecuperacaoSenha(email.toLowerCase().trim());
    if (r.token) {
      const link = `${BASE_URL}/redefinir-senha.html?token=${r.token}`;
      const tpl = emailRecuperacaoSenha(link);
      const envio = await enviarEmail({ para: email.trim(), assunto: tpl.assunto, html: tpl.html });
      // Fallback: se o SMTP ainda não estiver configurado, registamos o link no log
      // para não travar o teste do fluxo em ambientes sem e-mail.
      if (!envio.ok) console.log(`[reset-senha] (SMTP ${envio.motivo}) link para ${email}: ${link}`);
    }
    res.json({ ok: true, mensagem: "Se o e-mail existir, enviaremos as instruções de recuperação." });
  } catch (err) {
    console.error("[esqueci-senha]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/auth/redefinir-senha", async (req, res) => {
  const { token, novaSenha } = req.body;
  if (!token || !novaSenha) return res.status(400).json({ erro: "token e nova senha obrigatórios" });
  if (novaSenha.length < 8) return res.status(400).json({ erro: "a senha deve ter pelo menos 8 caracteres" });
  try {
    const r = await redefinirSenha(token, novaSenha);
    if (!r.ok) return res.status(400).json({ erro: r.erro });
    res.json({ ok: true });
  } catch (err) {
    console.error("[redefinir-senha]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// DASHBOARD — resumo do usuário logado
// ============================================================
app.get("/api/dashboard", exigeLogin, async (req, res) => {
  try {
    const uid = req.usuario.id;
    const orgId = req.usuario.organization_id;

    let aquarios;
    try {
      aquarios = await query(
        `SELECT id, name, label, water_type, volume_liters, foto_url, data_montagem
         FROM asset WHERE organization_id=$1 AND ativo IS DISTINCT FROM false
         ORDER BY criado_em DESC`,
        [orgId]
      );
    } catch (e) {
      console.error("[dashboard:aquarios] fallback:", e.message);
      aquarios = await query(
        `SELECT id, label, water_type, volume_liters FROM asset WHERE organization_id=$1 ORDER BY label`,
        [orgId]
      );
    }

    // Relatórios e avisos são secundários: se falharem, o painel ainda carrega.
    let relatorios = { rows: [] };
    try {
      relatorios = await query(
        `SELECT r.id, r.asset_id, a.name as aquario_nome, r.health_score, r.urgency, r.created_at
         FROM reading r JOIN asset a ON a.id = r.asset_id
         WHERE r.organization_id=$1
         ORDER BY r.created_at DESC LIMIT 5`,
        [orgId]
      );
    } catch (e) { console.error("[dashboard:relatorios]", e.message); }

    let avisos = { rows: [] };
    try {
      avisos = await query(
        `SELECT id, titulo, mensagem, tipo, lida, created_at FROM notificacao
         WHERE (user_id=$1 OR (user_id IS NULL AND organization_id=$2)) AND lida=false
         ORDER BY created_at DESC LIMIT 10`,
        [uid, orgId]
      );
    } catch (e) { console.error("[dashboard:avisos]", e.message); }

    res.json({
      saudacao: `Olá, ${req.usuario.name?.split(" ")[0] || ""}!`,
      resumo_aquarios: { total: aquarios.rows.length, lista: aquarios.rows },
      ultimos_relatorios: relatorios.rows,
      avisos: avisos.rows,
      atalhos: { aquabook: "/aquabook.html", academy: "/academy.html" },
    });
  } catch (err) {
    console.error("[dashboard]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// MEUS AQUÁRIOS — CRUD
// ============================================================
app.get("/api/aquarios", exigeLogin, async (req, res) => {
  const org = req.usuario.organization_id;
  // 1) Tenta a consulta completa. "ativo IS DISTINCT FROM false" mostra ativos E os
  //    com ativo NULL (criados antes da coluna ganhar default); só esconde os excluídos.
  try {
    const r = await query(
      `SELECT * FROM asset WHERE organization_id=$1 AND ativo IS DISTINCT FROM false ORDER BY criado_em DESC`,
      [org]
    );
    return res.json(r.rows);
  } catch (err) {
    console.error("[aquarios:get] consulta completa falhou, usando fallback:", err.message);
  }
  // 2) Fallback à prova de falhas: só colunas da tabela base (sempre existem).
  //    Garante que o cliente veja os aquários mesmo se alguma migração não rodou.
  try {
    const r = await query(
      `SELECT id, label, water_type, volume_liters FROM asset WHERE organization_id=$1 ORDER BY label`,
      [org]
    );
    return res.json(r.rows);
  } catch (err2) {
    console.error("[aquarios:get] fallback falhou:", err2.message);
    return res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/aquarios", exigeLogin, async (req, res) => {
  const { name, water_type, volume_liters, sistema_filtragem, fauna, flora,
          data_montagem, observacoes, foto_url } = req.body;
  if (!name) return res.status(400).json({ erro: "nome do aquário é obrigatório" });
  try {
    const r = await query(
      `INSERT INTO asset (organization_id, owner_user_id, name, label, water_type, volume_liters,
                           sistema_filtragem, fauna, flora, data_montagem, observacoes, foto_url, ativo)
       VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,true) RETURNING *`,
      [req.usuario.organization_id, req.usuario.id, name, water_type || "freshwater",
       volume_liters || null, sistema_filtragem || null, JSON.stringify(fauna || []),
       JSON.stringify(flora || []), data_montagem || null, observacoes || null, foto_url || null]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error("[aquarios:post]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.put("/api/aquarios/:id", exigeLogin, async (req, res) => {
  const { name, water_type, volume_liters, sistema_filtragem, fauna, flora,
          data_montagem, observacoes, foto_url } = req.body;
  try {
    const r = await query(
      `UPDATE asset SET name=COALESCE($1,name), water_type=COALESCE($2,water_type),
              volume_liters=COALESCE($3,volume_liters), sistema_filtragem=COALESCE($4,sistema_filtragem),
              fauna=COALESCE($5,fauna), flora=COALESCE($6,flora),
              data_montagem=COALESCE($7,data_montagem), observacoes=COALESCE($8,observacoes),
              foto_url=COALESCE($9,foto_url)
       WHERE id=$10 AND organization_id=$11 RETURNING *`,
      [name, water_type, volume_liters, sistema_filtragem,
       fauna ? JSON.stringify(fauna) : null, flora ? JSON.stringify(flora) : null,
       data_montagem, observacoes, foto_url, req.params.id, req.usuario.organization_id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "aquário não encontrado" });
    res.json(r.rows[0]);
  } catch (err) {
    console.error("[aquarios:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/aquarios/:id/foto", exigeLogin, upload.single("foto"), async (req, res) => {
  if (!req.file) return res.status(400).json({ erro: "envie um arquivo de foto" });
  try {
    const foto_url = `/uploads/${req.file.filename}`;
    const r = await query(
      `UPDATE asset SET foto_url=$1 WHERE id=$2 AND organization_id=$3 RETURNING *`,
      [foto_url, req.params.id, req.usuario.organization_id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "aquário não encontrado" });
    res.json(r.rows[0]);
  } catch (err) {
    console.error("[aquarios:foto]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

app.delete("/api/aquarios/:id", exigeLogin, async (req, res) => {
  try {
    await query(`UPDATE asset SET ativo=false WHERE id=$1 AND organization_id=$2`,
      [req.params.id, req.usuario.organization_id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// HABITANTES DO AQUÁRIO — cadastro de animais/plantas/corais
// Cliente (dono) e equipe (técnico/admin/gestor/aquarista) podem gerir.
// Liga à ficha do Aquabook quando possível; nome livre vira sugestão.
// ============================================================
// Aquarista é proprietário da conta, não membro da equipa com acesso global.
// Técnicos conservam acesso transversal para visitas agendadas (validar atribuições separadamente).
const _ehEquipe = (req) => ["tecnico", "admin", "gestor"].includes(req.usuario.role);
async function assetAcessivel(req, assetId) {
  const r = _ehEquipe(req)
    ? await query("SELECT * FROM asset WHERE id=$1 AND ativo IS DISTINCT FROM false", [assetId])
    : await query("SELECT * FROM asset WHERE id=$1 AND organization_id=$2 AND ativo IS DISTINCT FROM false", [assetId, req.usuario.organization_id]);
  return r.rows[0] || null;
}
async function especiePorId(id) {
  if (!id) return null;
  try { if (await _temTabelaAquabook()) { const r = await query("SELECT dados FROM especie WHERE id=$1", [id]); if (r.rows[0]) return r.rows[0].dados; } } catch {}
  return _ESPECIES.find(e => e.id === id) || null;
}
async function especiePorNome(nome) {
  const n = (nome || "").trim().toLowerCase(); if (!n) return null;
  try { if (await _temTabelaAquabook()) { const r = await query("SELECT dados FROM especie WHERE ativo=true AND (lower(nome_comum)=$1 OR lower(nome_cientifico)=$1) LIMIT 1", [n]); if (r.rows[0]) return r.rows[0].dados; } } catch {}
  return _ESPECIES.find(e => (e.nome_comum || "").toLowerCase() === n || (e.nome_cientifico || "").toLowerCase() === n) || null;
}

app.get("/api/aquarios/:id/habitantes", exigeLogin, async (req, res) => {
  try {
    const asset = await assetAcessivel(req, req.params.id);
    if (!asset) return res.status(404).json({ erro: "aquário não encontrado" });
    const r = await query("SELECT * FROM habitante WHERE asset_id=$1 ORDER BY categoria NULLS LAST, especie_nome", [asset.id]);
    res.json(r.rows);
  } catch (err) { console.error("[habitantes:get]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

app.post("/api/aquarios/:id/habitantes", exigeLogin, async (req, res) => {
  try {
    const asset = await assetAcessivel(req, req.params.id);
    if (!asset) return res.status(404).json({ erro: "aquário não encontrado" });
    const b = req.body || {};
    const apelido = (b.apelido || "").trim() || null;
    const quantidade = Math.max(1, parseInt(b.quantidade) || 1);
    const observacao = (b.observacao || "").trim() || null;
    let especie_id = (b.especie_id || "").trim() || null;
    let nome = (b.nome || b.especie_nome || "").trim();
    let cientifico = (b.nome_cientifico || "").trim() || null;
    let categoria = (b.categoria || "").trim() || null;
    let sugestao_id = null;
    if (especie_id) {
      const e = await especiePorId(especie_id);
      if (e) { nome = e.nome_comum; cientifico = e.nome_cientifico || null; categoria = e.categoria || categoria; }
    } else {
      if (!nome) return res.status(400).json({ erro: "Informe a espécie." });
      const e = await especiePorNome(nome);
      if (e) { especie_id = e.id; nome = e.nome_comum; cientifico = e.nome_cientifico || null; categoria = e.categoria || categoria; }
      else {
        // Nome realmente novo → cria sugestão para o admin aprovar (depois linka sozinho)
        try {
          const sr = await query(
            `INSERT INTO especie_sugestao (user_id, nome_comum, nome_cientifico, categoria, descricao)
             VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [req.usuario.id, nome, cientifico, categoria, "Sugerida ao cadastrar em Meus Aquários"]);
          sugestao_id = sr.rows[0].id;
        } catch (e2) { console.warn("[habitante] sugestao:", e2.message); }
      }
    }
    const r = await query(
      `INSERT INTO habitante (asset_id, organization_id, especie_id, especie_nome, nome_cientifico, categoria, apelido, quantidade, observacao, sugestao_id, criado_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [asset.id, asset.organization_id, especie_id, nome, cientifico, categoria, apelido, quantidade, observacao, sugestao_id, req.usuario.id]);
    res.status(201).json(r.rows[0]);
  } catch (err) { console.error("[habitantes:post]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

app.put("/api/habitantes/:id", exigeLogin, async (req, res) => {
  try {
    const hr = await query("SELECT * FROM habitante WHERE id=$1", [req.params.id]);
    const h = hr.rows[0]; if (!h) return res.status(404).json({ erro: "não encontrado" });
    if (!(await assetAcessivel(req, h.asset_id))) return res.status(403).json({ erro: "acesso restrito" });
    const b = req.body || {};
    const apelido = b.apelido !== undefined ? ((b.apelido || "").trim() || null) : h.apelido;
    const quantidade = b.quantidade !== undefined ? Math.max(1, parseInt(b.quantidade) || 1) : h.quantidade;
    const observacao = b.observacao !== undefined ? ((b.observacao || "").trim() || null) : h.observacao;
    const r = await query("UPDATE habitante SET apelido=$2, quantidade=$3, observacao=$4 WHERE id=$1 RETURNING *", [h.id, apelido, quantidade, observacao]);
    res.json(r.rows[0]);
  } catch (err) { console.error("[habitantes:put]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

app.delete("/api/habitantes/:id", exigeLogin, async (req, res) => {
  try {
    const hr = await query("SELECT asset_id FROM habitante WHERE id=$1", [req.params.id]);
    if (!hr.rows[0]) return res.json({ ok: true });
    if (!(await assetAcessivel(req, hr.rows[0].asset_id))) return res.status(403).json({ erro: "acesso restrito" });
    await query("DELETE FROM habitante WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) { console.error("[habitantes:del]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

// Análise automática do aquário a partir dos habitantes catalogados
app.get("/api/aquarios/:id/analise", exigeLogin, async (req, res) => {
  try {
    const asset = await assetAcessivel(req, req.params.id);
    if (!asset) return res.status(404).json({ erro: "aquário não encontrado" });
    const hs = (await query("SELECT * FROM habitante WHERE asset_id=$1", [asset.id])).rows;
    const comFicha = [];
    for (const h of hs) { if (h.especie_id) { const e = await especiePorId(h.especie_id); if (e) comFicha.push({ h, e }); } }
    // Faixa combinada (interseção) dos parâmetros numéricos
    const faixa = (cmin, cmax) => {
      let lo = -Infinity, hi = Infinity, algum = false;
      for (const { e } of comFicha) { if (e[cmin] != null) { lo = Math.max(lo, e[cmin]); algum = true; } if (e[cmax] != null) { hi = Math.min(hi, e[cmax]); algum = true; } }
      if (!algum) return null;
      return { min: lo === -Infinity ? null : lo, max: hi === Infinity ? null : hi, conflito: (lo !== -Infinity && hi !== Infinity && lo > hi) };
    };
    const parametros = { temperatura: faixa("temp_min", "temp_max"), ph: faixa("ph_min", "ph_max"), gh: faixa("gh_min", "gh_max"), kh: faixa("kh_min", "kh_max") };
    // Lotação (bioload) — considera o volume mínimo das espécies + carga por porte×quantidade
    let volMaior = 0, volSoma = 0, cargaCm = 0;
    for (const { e, h } of comFicha) {
      if (e.volume_min) { volMaior = Math.max(volMaior, e.volume_min); volSoma += e.volume_min; }
      // Carga de nado: só animais (peixes/inverte). Plantas e corais (sésseis) não contam.
      if (["agua-doce", "marinho"].includes(e.categoria) && e.tamanho_adulto) {
        cargaCm += Number(e.tamanho_adulto) * Math.max(1, Number(h.quantidade) || 1);
      }
    }
    // cm de animais suportado por litro (estimativa orientativa, conservadora por tipo de água)
    const FATOR = { marine: 0.4, pond: 0.5, freshwater: 0.8 };
    const volume = asset.volume_liters || null;
    const fator = FATOR[asset.water_type] || 0.8;
    const limiteCm = volume ? Math.round(volume * fator) : null;
    const excedeVol = !!(volume && volMaior > volume);
    const excedeCarga = !!(volume && cargaCm > limiteCm);
    let aviso = null;
    if (excedeVol) aviso = `O aquário tem ${volume} L, mas alguma espécie exige no mínimo ${volMaior} L.`;
    else if (excedeCarga) aviso = `Carga estimada de ${Math.round(cargaCm)} cm de animais para ${volume} L (recomendado até ~${limiteCm} cm). Considere reduzir a quantidade ou aumentar o volume.`;
    const bioload = {
      volume, recomendado_min: volMaior, soma_referencia: volSoma,
      carga_cm: Math.round(cargaCm), limite_cm: limiteCm,
      excede: excedeVol || excedeCarga, aviso,
    };
    // Compatibilidade — cruza as incompatibilidades do Aquabook entre os presentes
    const nomes = hs.map(h => (h.especie_nome || "").toLowerCase()).filter(Boolean);
    const conflitos = [];
    for (const { e } of comFicha) {
      let inc = []; try { inc = await _incompatsDe(e.nome_comum, true); } catch {}
      for (const r of (inc || [])) {
        const outro = (r.especie_a || "").toLowerCase() === e.nome_comum.toLowerCase() ? r.especie_b : r.especie_a;
        if (nomes.includes((outro || "").toLowerCase())) {
          const chave = [e.nome_comum, outro].sort().join("||");
          if (!conflitos.some(c => c.chave === chave)) conflitos.push({ chave, a: e.nome_comum, b: outro, gravidade: r.gravidade, motivo: r.motivo });
        }
      }
    }
    // Cardume abaixo do mínimo
    const cardume = [];
    for (const { e, h } of comFicha) { if (e.cardume_min && h.quantidade < e.cardume_min) cardume.push({ nome: e.nome_comum, atual: h.quantidade, minimo: e.cardume_min }); }
    res.json({ total: hs.length, com_ficha: comFicha.length, sem_ficha: hs.length - comFicha.length, parametros, bioload, conflitos, cardume });
  } catch (err) { console.error("[aquarios/analise]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

// ============================================================
// AUTODIAGNÓSTICO DO CLIENTE (exclusivo assinantes Care)
// O cliente informa os parâmetros da água e o mesmo motor do técnico
// gera um diagnóstico. Fica salvo no histórico como origem "cliente".
// ============================================================
app.post("/api/aquarios/:id/autodiagnostico", exigeLogin, exigeAssinatura, async (req, res) => {
  const { valores, observacao } = req.body || {};
  if (!valores || typeof valores !== "object" || !Object.keys(valores).length)
    return res.status(400).json({ erro: "Informe ao menos um parâmetro medido." });
  try {
    // Garante que o aquário é do próprio cliente
    const aRes = await query(
      "SELECT id, water_type, organization_id, name, label FROM asset WHERE id=$1 AND organization_id=$2 AND ativo IS DISTINCT FROM false",
      [req.params.id, req.usuario.organization_id]
    );
    const asset = aRes.rows[0];
    if (!asset) return res.status(404).json({ erro: "Aquário não encontrado." });

    // Normaliza: aceita números ou strings, ignora campos vazios
    const limpos = {};
    for (const [k, v] of Object.entries(valores)) {
      if (v === "" || v === null || v === undefined) continue;
      const n = parseFloat(String(v).replace(",", "."));
      if (!isNaN(n)) limpos[k] = n;
    }
    if (!Object.keys(limpos).length)
      return res.status(400).json({ erro: "Informe ao menos um parâmetro válido." });

    let diag;
    try {
      diag = diagnosticar(limpos, asset.water_type);
    } catch (e) {
      return res.status(400).json({ erro: "Medição inválida: " + e.message });
    }

    const r = await query(
      `INSERT INTO reading
         (asset_id, organization_id, technician_id, source, values,
          health_score, urgency, confidence, diagnostico, ruleset_version, observacao)
       VALUES ($1,$2,$3,'cliente',$4,$5,$6,$7,$8,$9,$10)
       RETURNING id, created_at`,
      [
        asset.id, asset.organization_id, req.usuario.id,
        JSON.stringify(limpos),
        diag.nota, diag.urgencia, diag.confianca,
        JSON.stringify({ alertas: diag.alertas, acoes: diag.acoes, parametros: diag.parametros }),
        diag.ruleset_version, observacao || null,
      ]
    );

    res.status(201).json({
      ok: true,
      aquario: { id: asset.id, nome: asset.name || asset.label, water_type: asset.water_type },
      registro_id: r.rows[0].id,
      criado_em: r.rows[0].created_at,
      diagnostico: diag,
    });
  } catch (err) {
    console.error("[autodiagnostico]", err.message);
    res.status(500).json({ erro: "Não foi possível gerar o diagnóstico agora." });
  }
});

// ============================================================
// CAPTURA DE LEADS (landing page) — público, sem autenticação
// ============================================================
app.post("/api/lead", async (req, res) => {
  const { email, nome, origem, utm } = req.body || {};
  const mail = String(email || "").trim().toLowerCase();
  // validação simples de e-mail
  if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail))
    return res.status(400).json({ erro: "Informe um e-mail válido." });
  try {
    await query(
      `INSERT INTO lead (email, nome, origem, utm)
       VALUES ($1,$2,COALESCE($3,'landing'),$4::jsonb)
       ON CONFLICT (lower(email)) DO UPDATE
         SET nome = COALESCE(EXCLUDED.nome, lead.nome),
             origem = COALESCE(lead.origem, EXCLUDED.origem),
             utm = CASE WHEN EXCLUDED.utm <> '{}'::jsonb THEN EXCLUDED.utm ELSE lead.utm END,
             atualizado_em = NOW()`,
      [mail, (nome || "").trim() || null, ((origem || "").trim() || null),
       JSON.stringify(utm && typeof utm === "object" ? utm : {})]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("[lead]", err.message);
    // Nunca trava a experiência do visitante por erro interno de captura
    res.status(201).json({ ok: true, avisado: false });
  }
});

// Lista de leads capturados (admin/gestor)
app.get("/api/admin/leads", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      "SELECT id, email, nome, origem, convertido, criado_em FROM lead ORDER BY criado_em DESC LIMIT 1000"
    );
    res.json(r.rows);
  } catch (err) {
    console.error("[admin leads]", err.message);
    res.status(500).json({ erro: "Erro ao listar leads." });
  }
});

// ============================================================
// SUPORTE — tickets
// ============================================================
app.get("/api/tickets", exigeLogin, async (req, res) => {
  try {
    const r = await query(`SELECT * FROM ticket WHERE user_id=$1 ORDER BY created_at DESC`,
      [req.usuario.id]);
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/tickets", exigeLogin, async (req, res) => {
  const { assunto, mensagem, anexos } = req.body;
  if (!assunto || !mensagem) return res.status(400).json({ erro: "assunto e mensagem obrigatórios" });
  try {
    const r = await query(
      `INSERT INTO ticket (organization_id, user_id, assunto, mensagem, anexos)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.usuario.organization_id, req.usuario.id, assunto, mensagem, JSON.stringify(anexos || [])]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error("[tickets:post]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/tickets/:id/anexos", exigeLogin, upload.array("arquivos", 10), async (req, res) => {
  try {
    const arquivos = req.files.map(f => `/uploads/${f.filename}`);
    await query(
      `UPDATE ticket SET anexos = anexos || $1::jsonb WHERE id=$2 AND user_id=$3`,
      [JSON.stringify(arquivos), req.params.id, req.usuario.id]
    );
    res.json({ ok: true, anexos: arquivos });
  } catch (err) {
    console.error("[tickets:anexos]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

app.get("/api/admin/tickets", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT t.*, u.name as usuario_nome, u.email as usuario_email
       FROM ticket t JOIN app_user u ON u.id = t.user_id
       ORDER BY (t.status = 'aberto') DESC, t.created_at DESC`
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ erro: "erro interno" });
  }
});

app.patch("/api/admin/tickets/:id", exigeLogin, exigeAdmin, async (req, res) => {
  const { resposta, status } = req.body;
  try {
    const r = await query(
      `UPDATE ticket SET resposta=COALESCE($1,resposta), status=COALESCE($2,status),
              respondido_por=$3, respondido_em=NOW()
       WHERE id=$4 RETURNING *`,
      [resposta || null, status || null, req.usuario.id, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "ticket não encontrado" });
    res.json(r.rows[0]);
  } catch (err) {
    console.error("[admin/tickets:patch]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// AQUABOOK — sugerir nova espécie
// ============================================================
// Público: qualquer visitante pode sugerir uma espécie (entra em moderação).
app.post("/api/especies/sugestao", async (req, res) => {
  const { nome_comum, nome_cientifico, categoria, descricao, foto_url, autor_nome, autor_email } = req.body;
  if (!nome_comum || !nome_comum.trim()) return res.status(400).json({ erro: "nome comum é obrigatório" });

  // Anti-spam: no máx. 5 sugestões por IP a cada 30 min
  const ip = ipDe(req);
  if (!rateLimit(`sugestao:${ip}`, 5, 30 * 60 * 1000)) {
    res.setHeader("Retry-After", "1800");
    return res.status(429).json({ erro: "muitas sugestões seguidas. Aguarde alguns minutos." });
  }

  // Se veio um token válido, associamos o usuário; senão fica como visitante.
  let userId = null;
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const p = verificarToken(auth.slice(7));
    if (p?.id) {
      try {
        const u = await query("SELECT id FROM app_user WHERE id=$1 AND ativo=true", [p.id]);
        if (u.rows[0]) userId = p.id;
      } catch { /* token velho/ inválido → trata como visitante */ }
    }
  }

  try {
    const r = await query(
      `INSERT INTO especie_sugestao
         (user_id, nome_comum, nome_cientifico, categoria, descricao, foto_url, autor_nome, autor_email)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [userId, nome_comum.trim(), nome_cientifico || null, categoria || null,
       descricao || null, foto_url || null,
       (autor_nome || "").trim() || null, (autor_email || "").trim() || null]
    );
    res.status(201).json({ ok: true, id: r.rows[0].id });
  } catch (err) {
    console.error("[especies:sugestao]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// FOUNDING MEMBERS — status público + configuração admin
// ============================================================
app.get("/api/founding-members/status", async (req, res) => {
  try {
    const r = await query(`SELECT * FROM founding_member_config WHERE id=1`);
    const c = r.rows[0];
    const vagasRestantes = Math.max(0, c.max_slots - c.slots_used);
    const prazoExpirado = c.deadline ? new Date(c.deadline) < new Date() : false;
    const ofertaAtiva = c.ativo && vagasRestantes > 0 && !prazoExpirado;
    res.json({
      oferta_ativa: ofertaAtiva,
      vagas_totais: c.max_slots,
      vagas_usadas: c.slots_used,
      vagas_restantes: vagasRestantes,
      prazo: c.deadline,
      // preços (centavos)
      preco_mensal_cents: c.price_mensal_cents ?? 3490,
      preco_anual_12x_cents: c.price_anual_12x_cents ?? 21480,
      preco_anual_pix_cents: c.price_anual_pix_cents ?? 18900,
      preco_fundador_cents: c.price_cents, // compat (equivalente mensal do fundador)
      preco_oficial_cents: c.price_mensal_cents ?? 3490,
    });
  } catch (err) {
    console.error("[founding-members:status]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.get("/api/admin/founding-members", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(`SELECT * FROM founding_member_config WHERE id=1`);
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ erro: "erro interno" });
  }
});

app.put("/api/admin/founding-members", exigeLogin, exigeAdmin, async (req, res) => {
  const { max_slots, deadline, ativo,
          price_mensal_cents, price_anual_12x_cents, price_anual_pix_cents } = req.body;
  try {
    const r = await query(
      `UPDATE founding_member_config SET
         max_slots=COALESCE($1,max_slots), deadline=COALESCE($2,deadline),
         ativo=COALESCE($3,ativo),
         price_mensal_cents=COALESCE($4,price_mensal_cents),
         price_anual_12x_cents=COALESCE($5,price_anual_12x_cents),
         price_anual_pix_cents=COALESCE($6,price_anual_pix_cents)
       WHERE id=1 RETURNING *`,
      [max_slots || null, deadline || null, ativo === undefined ? null : ativo,
       price_mensal_cents || null, price_anual_12x_cents || null, price_anual_pix_cents || null]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error("[admin/founding-members:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// REMUNERAÇÃO DO TÉCNICO — tabela por volume de aquário
// Técnico vê (somente leitura); admin vê e edita.
// Guardado em config (chave "remuneracao_tecnico") como JSON.
// ============================================================
const REMUNERACAO_PADRAO = {
  linhas: [
    { volume: "Até 500L",         valor: 100, deslocamento: 20, reembolso: 100, combinar: false },
    { volume: "Acima 500L",       valor: 200, deslocamento: 20, reembolso: 100, combinar: false },
    { volume: "Até 6.000L",       valor: 200, deslocamento: 20, reembolso: 100, combinar: false },
    { volume: "Até 8.000L",       valor: 250, deslocamento: 20, reembolso: 150, combinar: false },
    { volume: "Até 10.000L",      valor: 300, deslocamento: 20, reembolso: 200, combinar: false },
    { volume: "Acima de 10.000L", combinar: true }
  ],
  nota: ""
};

async function lerRemuneracao() {
  try {
    const raw = await getConfig("remuneracao_tecnico");
    if (!raw) return REMUNERACAO_PADRAO;
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.linhas) || !obj.linhas.length) return REMUNERACAO_PADRAO;
    return obj;
  } catch (e) {
    console.error("[remuneracao:ler]", e.message);
    return REMUNERACAO_PADRAO;
  }
}

// Técnico (e admin/gestor/aquarista) — somente leitura
app.get("/api/tecnico/remuneracao", exigeLogin, async (req, res) => {
  if (!["tecnico", "admin", "gestor", "aquarista"].includes(req.usuario.role))
    return res.status(403).json({ erro: "acesso restrito" });
  try {
    res.json(await lerRemuneracao());
  } catch (err) {
    console.error("[tecnico/remuneracao:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Admin — ler para edição
app.get("/api/admin/remuneracao", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    res.json(await lerRemuneracao());
  } catch (err) {
    console.error("[admin/remuneracao:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Admin — salvar (substitui a tabela inteira)
app.put("/api/admin/remuneracao", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const linhasRaw = Array.isArray(body.linhas) ? body.linhas : [];
    const num = (x) => {
      const n = Number(x);
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
    };
    const linhas = linhasRaw
      .map((l) => {
        const volume = String((l && l.volume) || "").trim().slice(0, 60);
        if (!volume) return null;
        if (l && l.combinar) return { volume, combinar: true };
        return {
          volume,
          valor: num(l && l.valor),
          deslocamento: num(l && l.deslocamento),
          reembolso: num(l && l.reembolso),
          combinar: false
        };
      })
      .filter(Boolean);
    if (!linhas.length) return res.status(400).json({ erro: "informe ao menos uma linha" });
    const obj = { linhas, nota: String(body.nota || "").trim().slice(0, 500) };
    await setConfig("remuneracao_tecnico", JSON.stringify(obj));
    res.json({ ok: true, ...obj });
  } catch (err) {
    console.error("[admin/remuneracao:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// MERCADO PAGO — credenciais (admin) · nunca fixas no código
// ============================================================
function mascarar(v) {
  if (!v) return null;
  if (v.length <= 8) return "••••";
  return v.slice(0, 4) + "••••" + v.slice(-4);
}

app.get("/api/admin/integracoes/mercadopago", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const access = await getConfig("mercadopago_access_token");
    const pub     = await getConfig("mercadopago_public_key");
    const secret  = await getConfig("mercadopago_webhook_secret");
    res.json({
      configurado: Boolean(access),
      access_token_mascarado: mascarar(access),
      public_key: pub || null,
      webhook_secret_mascarado: mascarar(secret),
    });
  } catch (err) {
    console.error("[admin/mp:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.put("/api/admin/integracoes/mercadopago", exigeLogin, exigeAdmin, async (req, res) => {
  const { access_token, public_key, webhook_secret } = req.body;
  try {
    // Só grava o que veio preenchido (permite atualizar um campo de cada vez).
    if (access_token !== undefined && access_token !== "") await setConfig("mercadopago_access_token", access_token.trim());
    if (public_key !== undefined && public_key !== "")       await setConfig("mercadopago_public_key", public_key.trim());
    if (webhook_secret !== undefined && webhook_secret !== "") await setConfig("mercadopago_webhook_secret", webhook_secret.trim());
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin/mp:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// META CONVERSIONS API (CAPI) — configuração (admin)
// ============================================================
app.get("/api/admin/integracoes/meta", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const token = await getConfig("meta_capi_token");
    res.json({
      pixel_id: (await getConfig("meta_pixel_id")) || null,
      capi_configurada: Boolean(token),
      capi_token_mascarado: mascarar(token),
      test_event_code: (await getConfig("meta_test_event_code")) || null,
    });
  } catch (err) {
    console.error("[admin/meta:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.put("/api/admin/integracoes/meta", exigeLogin, exigeAdmin, async (req, res) => {
  const { pixel_id, capi_token, test_event_code } = req.body;
  try {
    if (pixel_id !== undefined) await setConfig("meta_pixel_id", (pixel_id || "").trim());
    if (test_event_code !== undefined) await setConfig("meta_test_event_code", (test_event_code || "").trim());
    if (capi_token !== undefined && capi_token !== "") await setConfig("meta_capi_token", capi_token.trim());
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin/meta:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Envia um evento de teste (Purchase R$1) para validar a CAPI
app.post("/api/admin/integracoes/meta/teste", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await enviarPurchaseCAPI({
      eventId: `TESTE-${Date.now()}`, valueCents: 100,
      email: req.usuario.email, eventSourceUrl: `${BASE_URL}/site.html`,
    });
    if (!r.ok) {
      const msg = r.motivo === "capi_nao_configurada"
        ? "CAPI ainda não configurada — informe o Access Token."
        : `Falha: ${r.motivo}`;
      return res.status(400).json({ erro: msg });
    }
    res.json({ ok: true, mensagem: "Evento de teste enviado à Meta. Confira em 'Testar Eventos' no Gerenciador." });
  } catch (err) {
    console.error("[admin/meta:teste]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// SMTP / E-MAIL — configuração (admin) · nunca fixa no código
// ============================================================
app.get("/api/admin/integracoes/email", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const host = await getConfig("smtp_host");
    const user = await getConfig("smtp_user");
    const pass = await getConfig("smtp_pass");
    const resendKey = await getConfig("resend_api_key");
    const smtpOk = Boolean(host && user && pass);
    res.json({
      // provedor ativo: Resend tem prioridade
      provedor: resendKey ? "resend" : (smtpOk ? "smtp" : "nenhum"),
      configurado: Boolean(resendKey) || smtpOk,
      // Resend
      resend_definido: Boolean(resendKey),
      resend_api_key_mascarada: mascarar(resendKey),
      // remetente / reply-to (comuns aos dois)
      email_from: (await getConfig("smtp_from")) || null,
      email_reply_to: (await getConfig("email_reply_to")) || null,
      // SMTP
      smtp_host: host || null,
      smtp_port: (await getConfig("smtp_port")) || "587",
      smtp_secure: (await getConfig("smtp_secure")) || "false",
      smtp_user: user || null,
      senha_definida: Boolean(pass),
    });
  } catch (err) {
    console.error("[admin/email:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.put("/api/admin/integracoes/email", exigeLogin, exigeAdmin, async (req, res) => {
  const { resend_api_key, email_from, email_reply_to,
          smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass } = req.body;
  try {
    // Resend
    if (resend_api_key !== undefined && resend_api_key !== "") await setConfig("resend_api_key", resend_api_key.trim());
    // Remetente e reply-to (comuns) — smtp_from é o campo do remetente
    if (email_from     !== undefined) await setConfig("smtp_from", (email_from || "").trim());
    if (email_reply_to !== undefined) await setConfig("email_reply_to", (email_reply_to || "").trim());
    // SMTP (fallback)
    if (smtp_host   !== undefined) await setConfig("smtp_host", (smtp_host || "").trim());
    if (smtp_port   !== undefined) await setConfig("smtp_port", String(smtp_port || "587").trim());
    if (smtp_secure !== undefined) await setConfig("smtp_secure", String(smtp_secure) === "true" ? "true" : "false");
    if (smtp_user   !== undefined) await setConfig("smtp_user", (smtp_user || "").trim());
    if (smtp_pass !== undefined && smtp_pass !== "") await setConfig("smtp_pass", smtp_pass);
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin/email:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Apaga a chave do Resend (volta a usar SMTP, se configurado)
app.delete("/api/admin/integracoes/email/resend", exigeLogin, exigeAdmin, async (req, res) => {
  try { await setConfig("resend_api_key", null); res.json({ ok: true }); }
  catch { res.status(500).json({ erro: "erro interno" }); }
});

app.post("/api/admin/integracoes/email/teste", exigeLogin, exigeAdmin, async (req, res) => {
  const para = (req.body?.para || req.usuario.email || "").trim();
  if (!para) return res.status(400).json({ erro: "informe um e-mail de destino" });
  try {
    const tpl = emailTeste();
    const envio = await enviarEmail({ para, assunto: tpl.assunto, html: tpl.html });
    if (!envio.ok) {
      const msg = envio.motivo === "email_nao_configurado"
        ? "E-mail ainda não configurado — preencha a chave do Resend (recomendado) ou os dados SMTP."
        : `Falha no envio: ${envio.motivo}`;
      return res.status(400).json({ erro: msg });
    }
    res.json({ ok: true, mensagem: `E-mail de teste enviado para ${para}.` });
  } catch (err) {
    console.error("[admin/email:teste]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// CHECKOUT — cria a cobrança no Mercado Pago
// ============================================================
const BASE_URL = (process.env.APP_BASE_URL || "https://app.aqualifeaquarismo.com").replace(/\/$/, "");

// Lê a config de preços/oferta uma vez por requisição
async function lerOferta() {
  const r = await query("SELECT * FROM founding_member_config WHERE id=1");
  const c = r.rows[0];
  const vagasRestantes = Math.max(0, c.max_slots - c.slots_used);
  const prazoExpirado = c.deadline ? new Date(c.deadline) < new Date() : false;
  const ofertaAtiva = c.ativo && vagasRestantes > 0 && !prazoExpirado;
  return { c, ofertaAtiva, vagasRestantes };
}

// Cria uma linha de subscription "pendente" e devolve a referência externa
async function criarAssinaturaPendente({ userId, orgId, metodo, billing, valorCents, founding }) {
  const extRef = `AQ-${userId.slice(0, 8)}-${Date.now()}`;
  const r = await query(
    `INSERT INTO subscription
       (user_id, organization_id, plano, founding_member, billing_cycle, price_cents,
        status, metodo, external_reference)
     VALUES ($1,$2,'aqualife_care_standard',$3,$4,$5,'pendente',$6,$7) RETURNING *`,
    [userId, orgId, founding, billing, valorCents, metodo, extRef]
  );
  return r.rows[0];
}

// --- Anual no Pix (fundador) ---
app.post("/api/checkout/anual-pix", exigeLogin, async (req, res) => {
  try {
    const { c, ofertaAtiva } = await lerOferta();
    if (!ofertaAtiva) return res.status(409).json({ erro: "A oferta de fundador não está mais disponível." });
    const valorCents = c.price_anual_pix_cents;
    const sub = await criarAssinaturaPendente({
      userId: req.usuario.id, orgId: req.usuario.organization_id,
      metodo: "anual_pix", billing: "anual", valorCents, founding: true,
    });
    const pref = await criarPreference({
      titulo: "Aqualife Care — Fundador (anual · Pix)",
      valorCents, payerEmail: req.usuario.email, externalReference: sub.external_reference,
      backUrls: { success: `${BASE_URL}/conta.html?pg=ok`, failure: `${BASE_URL}/planos.html?pg=falha`, pending: `${BASE_URL}/conta.html?pg=pendente` },
      notificationUrl: `${BASE_URL}/api/webhooks/mercadopago`,
      apenasPix: true,
    });
    await query("UPDATE subscription SET mp_preference_id=$1, mp_init_point=$2 WHERE id=$3",
      [pref.id, pref.init_point, sub.id]);
    res.json({ init_point: pref.init_point });
  } catch (err) {
    console.error("[checkout/anual-pix]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// --- Anual em 12x no cartão (fundador) ---
app.post("/api/checkout/anual-12x", exigeLogin, async (req, res) => {
  try {
    const { c, ofertaAtiva } = await lerOferta();
    if (!ofertaAtiva) return res.status(409).json({ erro: "A oferta de fundador não está mais disponível." });
    const valorCents = c.price_anual_12x_cents;
    const sub = await criarAssinaturaPendente({
      userId: req.usuario.id, orgId: req.usuario.organization_id,
      metodo: "anual_12x", billing: "anual", valorCents, founding: true,
    });
    const pref = await criarPreference({
      titulo: "Aqualife Care — Fundador (anual · 12x)",
      valorCents, payerEmail: req.usuario.email, externalReference: sub.external_reference,
      backUrls: { success: `${BASE_URL}/conta.html?pg=ok`, failure: `${BASE_URL}/planos.html?pg=falha`, pending: `${BASE_URL}/conta.html?pg=pendente` },
      notificationUrl: `${BASE_URL}/api/webhooks/mercadopago`,
      parcelasMax: 12,
    });
    await query("UPDATE subscription SET mp_preference_id=$1, mp_init_point=$2 WHERE id=$3",
      [pref.id, pref.init_point, sub.id]);
    res.json({ init_point: pref.init_point });
  } catch (err) {
    console.error("[checkout/anual-12x]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// --- Mensal recorrente (preço oficial) ---
app.post("/api/checkout/mensal", exigeLogin, async (req, res) => {
  try {
    const { c } = await lerOferta();
    const valorCents = c.price_mensal_cents;
    const sub = await criarAssinaturaPendente({
      userId: req.usuario.id, orgId: req.usuario.organization_id,
      metodo: "mensal_cartao", billing: "mensal", valorCents, founding: false,
    });
    const pre = await criarPreapproval({
      valorCents, payerEmail: req.usuario.email, externalReference: sub.external_reference,
      backUrl: `${BASE_URL}/conta.html?pg=ok`,
      motivo: "Aqualife Care Standard (mensal)",
    });
    await query("UPDATE subscription SET mercadopago_subscription_id=$1, mp_init_point=$2 WHERE id=$3",
      [pre.id, pre.init_point, sub.id]);
    res.json({ init_point: pre.init_point });
  } catch (err) {
    console.error("[checkout/mensal]", err.message);
    res.status(500).json({ erro: err.message });
  }
});

// ============================================================
// WEBHOOK — Mercado Pago notifica pagamentos e assinaturas
// ============================================================
async function ativarAssinatura(sub, { periodEnd, metodoPagamento } = {}) {
  // Idempotência: se já estava ativa, não reprocessa vagas nem reenvia e-mails
  if (sub.status === "ativa") return;

  // Flip atômico pendente→ativa: só UMA chamada (mesmo com webhooks duplicados
  // do MP) segue adiante e ocupa vaga/envia e-mails.
  const flip = await query(
    "UPDATE subscription SET status='ativa', current_period_end=$1 WHERE id=$2 AND status<>'ativa' RETURNING id",
    [periodEnd || null, sub.id]
  );
  if (!flip.rows[0]) return; // outra execução concorrente já ativou

  // Se é fundador, ocupa uma vaga de forma ATÔMICA (SELECT ... FOR UPDATE):
  // duas ativações concorrentes não conseguem pegar a última vaga ao mesmo tempo.
  if (sub.founding_member) {
    const ocupou = await withTransaction(async (c) => {
      const cfg = await c.query(
        "SELECT slots_used, max_slots FROM founding_member_config WHERE id=1 FOR UPDATE"
      );
      const row = cfg.rows[0];
      if (row && row.slots_used < row.max_slots) {
        await c.query("UPDATE founding_member_config SET slots_used = slots_used + 1 WHERE id=1");
        return true;
      }
      return false; // vagas esgotaram entre o checkout e a confirmação
    });
    if (!ocupou) {
      // Rebaixa para assinatura padrão (não há vaga real de fundador) e avisa o admin
      // para avaliar reembolso da diferença. Preserva a assinatura ativa.
      await query("UPDATE subscription SET founding_member=false WHERE id=$1", [sub.id]);
      sub.founding_member = false;
      console.warn(`[fundador] vaga esgotada na ativação da sub ${sub.id} — rebaixada p/ padrão`);
      try {
        await query(
          `INSERT INTO notificacao (organization_id, titulo, mensagem, tipo)
           VALUES ($1,$2,$3,'alerta')`,
          [sub.organization_id, "Vaga de fundador esgotada",
           `A assinatura ${sub.id} foi paga como fundador, mas as vagas já haviam esgotado no momento da confirmação. Verifique se cabe reembolso da diferença.`]
        );
      } catch (_) {}
    }
  }

  // Notificações ao cliente: e-mail(s) + aviso no painel
  try {
    const u = (await query("SELECT name, email FROM app_user WHERE id=$1", [sub.user_id])).rows[0];
    if (u?.email) {
      const conf = emailConfirmacaoPagamento({
        nome: u.name, plano: "Aqualife Care Standard",
        valorCents: sub.price_cents, validade: periodEnd,
      });
      await enviarEmail({ para: u.email, assunto: conf.assunto, html: conf.html });
      if (sub.founding_member) {
        const bv = emailBoasVindasFundador({ nome: u.name });
        await enviarEmail({ para: u.email, assunto: bv.assunto, html: bv.html });
      }
      // Purchase server-side (CAPI) da assinatura Care
      await enviarPurchaseCAPI({
        eventId: sub.external_reference, valueCents: sub.price_cents,
        email: u.email, eventSourceUrl: `${BASE_URL}/planos.html`,
      });
    }
    // Aviso in-app no dashboard
    await query(
      `INSERT INTO notificacao (user_id, organization_id, titulo, mensagem, tipo)
       VALUES ($1,$2,$3,$4,'novidade')`,
      [sub.user_id, sub.organization_id, "Assinatura ativada 🎉",
       sub.founding_member
         ? "Bem-vindo(a), Membro Fundador! Seu acesso ao Aqualife Care está liberado."
         : "Seu Aqualife Care está ativo. Bom proveito!"]
    );
  } catch (err) {
    console.error("[ativarAssinatura:notificacoes]", err.message);
  }
}

// Extrai bruto/taxa/líquido REAIS de um pagamento do Mercado Pago.
// Usa net_received_amount quando disponível; senão soma fee_details.
function extrairTaxaMP(pg) {
  const bruto = Math.round((pg.transaction_amount || 0) * 100);
  let liquido = null;
  const net = pg.transaction_details?.net_received_amount;
  if (net != null) {
    liquido = Math.round(net * 100);
  } else if (Array.isArray(pg.fee_details) && pg.fee_details.length) {
    const taxas = pg.fee_details.reduce((s, f) => s + (f.amount || 0), 0);
    liquido = bruto - Math.round(taxas * 100);
  }
  const taxa = liquido == null ? null : Math.max(0, bruto - liquido);
  return { bruto, taxa, liquido };
}

app.post("/api/webhooks/mercadopago", async (req, res) => {
  // Responde 200 rápido para o MP não reenviar; processa em seguida.
  res.sendStatus(200);
  try {
    const tipo = req.body?.type || req.query?.type || req.query?.topic;
    const dataId = req.body?.data?.id || req.query?.["data.id"] || req.query?.id;
    if (!dataId) return;

    // Verificação de assinatura: rejeita chamadas forjadas quando há segredo configurado.
    const whSecret = await getConfig("mercadopago_webhook_secret");
    if (!verificarAssinaturaMP(req, whSecret, dataId)) {
      console.warn("[webhook-mp] assinatura inválida — chamada ignorada");
      return;
    }

    if (tipo === "payment") {
      const pg = await getPagamento(dataId);
      const extRef = pg.external_reference;
      if (!extRef) return;

      // Pedido da LOJA (e-commerce) — referência "LOJA-"
      if (extRef.startsWith("LOJA-")) { await loja.processarPagamentoMP(pg); return; }

      // Pagamento de AGENDAMENTO (visita/plano) — referência "AG-"
      if (extRef.startsWith("AG-")) {
        const solR = await query("SELECT * FROM solicitacao WHERE external_reference=$1", [extRef]);
        const sol = solR.rows[0];
        if (!sol) return;
        if (pg.status === "approved") {
          const t = extrairTaxaMP(pg);
          await query("UPDATE solicitacao SET status_pagamento='pago', status='pago', taxa_cents=$2, liquido_cents=$3 WHERE id=$1",
            [sol.id, t.taxa, t.liquido]);
          // e-mail de confirmação ao cliente
          const conf = emailConfirmacaoPagamento({
            nome: sol.nome, plano: `Visita ${sol.plano}`,
            valorCents: sol.valor_cobrado_cents, validade: null,
          });
          await enviarEmail({ para: sol.email, assunto: conf.assunto, html: conf.html });
          // Purchase server-side (CAPI) — event_id = external_reference (dedup com o navegador)
          await enviarPurchaseCAPI({
            eventId: sol.external_reference, valueCents: sol.valor_cobrado_cents,
            email: sol.email, phone: sol.telefone,
            eventSourceUrl: `${BASE_URL}/site.html#/agendar`,
          });
        } else if (["rejected", "cancelled", "refunded", "charged_back"].includes(pg.status)) {
          await query("UPDATE solicitacao SET status_pagamento='falhou' WHERE id=$1 AND status_pagamento<>'pago'", [sol.id]);
        }
        return;
      }

      const subR = await query("SELECT * FROM subscription WHERE external_reference=$1", [extRef]);
      const sub = subR.rows[0];
      if (!sub) return;

      // Registra/atualiza o pagamento (com taxa/líquido reais do MP)
      const tp = extrairTaxaMP(pg);
      await query(
        `INSERT INTO pagamento (subscription_id, user_id, mercadopago_payment_id, valor_cents,
                                moeda, status, metodo, raw_payload, external_reference, taxa_cents, liquido_cents)
         VALUES ($1,$2,$3,$4,'BRL',$5,$6,$7,$8,$9,$10)
         ON CONFLICT DO NOTHING`,
        [sub.id, sub.user_id, String(pg.id), tp.bruto,
         pg.status, pg.payment_type_id || null, JSON.stringify(pg), extRef, tp.taxa, tp.liquido]
      );

      if (pg.status === "approved") {
        // anual: +12 meses; mensal avulso: +1 mês
        const meses = sub.billing_cycle === "anual" ? 12 : 1;
        const fim = new Date(); fim.setMonth(fim.getMonth() + meses);
        await ativarAssinatura(sub, { periodEnd: fim.toISOString(), metodoPagamento: pg.payment_type_id });
      } else if (["rejected", "cancelled", "refunded", "charged_back"].includes(pg.status)) {
        await query("UPDATE subscription SET status='cancelada' WHERE id=$1 AND status<>'ativa'", [sub.id]);
      }
    }

    else if (tipo === "subscription_preapproval" || tipo === "preapproval") {
      const pre = await getPreapproval(dataId);
      const extRef = pre.external_reference;
      if (!extRef) return;

      // Assinatura de AGENDAMENTO mensal (visita recorrente) — referência "AG-"
      if (extRef.startsWith("AG-")) {
        const solR = await query("SELECT * FROM solicitacao WHERE external_reference=$1", [extRef]);
        const sol = solR.rows[0];
        if (!sol) return;
        if (pre.status === "authorized") {
          await query("UPDATE solicitacao SET status_pagamento='pago', status='pago' WHERE id=$1", [sol.id]);
        } else if (["cancelled", "paused"].includes(pre.status)) {
          await query("UPDATE solicitacao SET status_pagamento='falhou' WHERE id=$1 AND status_pagamento<>'pago'", [sol.id]);
        }
        return;
      }

      const subR = await query("SELECT * FROM subscription WHERE external_reference=$1", [extRef]);
      const sub = subR.rows[0];
      if (!sub) return;

      if (pre.status === "authorized") {
        // próxima cobrança define o fim do período; por ora +1 mês
        const fim = new Date(); fim.setMonth(fim.getMonth() + 1);
        await ativarAssinatura(sub, { periodEnd: fim.toISOString() });
      } else if (["cancelled", "paused"].includes(pre.status)) {
        await query("UPDATE subscription SET status='cancelada' WHERE id=$1", [sub.id]);
      }
    }
  } catch (err) {
    console.error("[webhook/mp]", err.message);
  }
});

// ============================================================
// MIDDLEWARE — exige assinatura Care ativa (bloqueio por inadimplência)
// Uso: aplicar em rotas premium do hobbysta. Admin/gestor/tecnico passam.
// ============================================================
export async function exigeAssinatura(req, res, next) {
  if (["admin", "gestor", "tecnico"].includes(req.usuario?.role)) return next();
  try {
    const r = await query(
      `SELECT status, current_period_end FROM subscription
       WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [req.usuario.id]
    );
    const sub = r.rows[0];
    const ativa = sub && sub.status === "ativa" &&
      (!sub.current_period_end || new Date(sub.current_period_end) > new Date());
    if (!ativa) return res.status(402).json({ erro: "assinatura inativa", assinatura_necessaria: true });
    next();
  } catch {
    res.status(500).json({ erro: "erro interno" });
  }
}

// ============================================================
// AQUALIFE ACADEMY — ALUNO (requer assinatura Care; técnicos/admin passam)
// ============================================================

// Lista cursos publicados + progresso do usuário
app.get("/api/academy/cursos", exigeLogin, exigeAssinatura, async (req, res) => {
  try {
    const r = await query(
      `SELECT c.id, c.titulo, c.resumo, c.nivel, c.categoria, c.duracao_min, c.capa_url, c.ordem,
              (SELECT COUNT(*) FROM aula a WHERE a.curso_id=c.id) AS total_aulas,
              p.percentual, p.concluido, p.quiz_melhor
       FROM curso c
       LEFT JOIN curso_progresso p ON p.curso_id=c.id AND p.user_id=$1
       WHERE c.publicado=true
       ORDER BY c.ordem, c.created_at`,
      [req.usuario.id]
    );
    res.json(r.rows);
  } catch (err) {
    console.error("[academy/cursos]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Detalhe do curso: aulas + quiz (SEM revelar a resposta correta)
app.get("/api/academy/cursos/:id", exigeLogin, exigeAssinatura, async (req, res) => {
  try {
    const cR = await query("SELECT * FROM curso WHERE id=$1 AND publicado=true", [req.params.id]);
    const curso = cR.rows[0];
    if (!curso) return res.status(404).json({ erro: "curso não encontrado" });

    const aulas = (await query(
      "SELECT id, titulo, conteudo, video_url, material_url, material_nome, ordem FROM aula WHERE curso_id=$1 ORDER BY ordem", [curso.id]
    )).rows;

    // Perguntas sem o índice correto (validação é no servidor)
    const perguntas = (await query(
      "SELECT id, pergunta, opcoes, ordem FROM quiz_pergunta WHERE curso_id=$1 ORDER BY ordem", [curso.id]
    )).rows;

    const prog = (await query(
      "SELECT aulas_concluidas, percentual, concluido, quiz_melhor FROM curso_progresso WHERE curso_id=$1 AND user_id=$2",
      [curso.id, req.usuario.id]
    )).rows[0] || { aulas_concluidas: [], percentual: 0, concluido: false, quiz_melhor: null };

    res.json({ curso, aulas, perguntas, progresso: prog });
  } catch (err) {
    console.error("[academy/curso:get]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Marca uma aula como concluída e recalcula o progresso
app.post("/api/academy/cursos/:id/aula/:aulaId/concluir", exigeLogin, exigeAssinatura, async (req, res) => {
  try {
    const totalAulas = parseInt((await query(
      "SELECT COUNT(*) c FROM aula WHERE curso_id=$1", [req.params.id])).rows[0].c) || 0;

    const progR = await query(
      "SELECT aulas_concluidas FROM curso_progresso WHERE curso_id=$1 AND user_id=$2",
      [req.params.id, req.usuario.id]
    );
    let concluidas = progR.rows[0]?.aulas_concluidas || [];
    if (!concluidas.includes(req.params.aulaId)) concluidas.push(req.params.aulaId);

    const percentual = totalAulas ? Math.round((concluidas.length / totalAulas) * 100) : 0;

    await query(
      `INSERT INTO curso_progresso (user_id, curso_id, aulas_concluidas, percentual, atualizado_em)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (user_id, curso_id)
       DO UPDATE SET aulas_concluidas=$3, percentual=$4, atualizado_em=NOW()`,
      [req.usuario.id, req.params.id, JSON.stringify(concluidas), percentual]
    );
    res.json({ ok: true, percentual, aulas_concluidas: concluidas });
  } catch (err) {
    console.error("[academy/aula:concluir]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Envia respostas do quiz; o servidor corrige e devolve o gabarito
app.post("/api/academy/cursos/:id/quiz", exigeLogin, exigeAssinatura, async (req, res) => {
  const { respostas } = req.body; // { perguntaId: indiceEscolhido }
  if (!respostas || typeof respostas !== "object")
    return res.status(400).json({ erro: "envie as respostas" });
  try {
    const perguntas = (await query(
      "SELECT id, correta, explicacao FROM quiz_pergunta WHERE curso_id=$1", [req.params.id]
    )).rows;
    if (!perguntas.length) return res.status(400).json({ erro: "este curso não tem quiz" });

    let acertos = 0;
    const gabarito = perguntas.map(p => {
      const escolhida = respostas[p.id];
      const certo = Number(escolhida) === p.correta;
      if (certo) acertos++;
      return { id: p.id, correta: p.correta, escolhida: escolhida ?? null, certo, explicacao: p.explicacao };
    });
    const total = perguntas.length;
    const percentual = Math.round((acertos / total) * 100);

    await query(
      "INSERT INTO quiz_resultado (user_id, curso_id, acertos, total, percentual) VALUES ($1,$2,$3,$4,$5)",
      [req.usuario.id, req.params.id, acertos, total, percentual]
    );

    // Atualiza melhor pontuação e marca curso como concluído se aulas + quiz ok
    const totalAulas = parseInt((await query(
      "SELECT COUNT(*) c FROM aula WHERE curso_id=$1", [req.params.id])).rows[0].c) || 0;
    const prog = (await query(
      "SELECT aulas_concluidas, quiz_melhor FROM curso_progresso WHERE curso_id=$1 AND user_id=$2",
      [req.params.id, req.usuario.id]
    )).rows[0] || { aulas_concluidas: [], quiz_melhor: null };
    const melhor = Math.max(percentual, prog.quiz_melhor || 0);
    const todasAulas = (prog.aulas_concluidas || []).length >= totalAulas && totalAulas > 0;
    const concluido = todasAulas && melhor >= 60;

    await query(
      `INSERT INTO curso_progresso (user_id, curso_id, quiz_melhor, concluido, atualizado_em)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (user_id, curso_id)
       DO UPDATE SET quiz_melhor=$3, concluido=curso_progresso.concluido OR $4, atualizado_em=NOW()`,
      [req.usuario.id, req.params.id, melhor, concluido]
    );

    res.json({ acertos, total, percentual, aprovado: percentual >= 60, gabarito });
  } catch (err) {
    console.error("[academy/quiz]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// ============================================================
// AQUALIFE ACADEMY — ADMIN (gestão de conteúdo)
// ============================================================
app.get("/api/admin/academy/cursos", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT c.*, (SELECT COUNT(*) FROM aula a WHERE a.curso_id=c.id) AS total_aulas,
              (SELECT COUNT(*) FROM quiz_pergunta q WHERE q.curso_id=c.id) AS total_perguntas
       FROM curso c ORDER BY c.ordem, c.created_at`
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ erro: "erro interno" });
  }
});

// Acompanhamento do Academy — progresso por curso e por aluno
app.get("/api/admin/academy/progresso", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const porCurso = (await query(
      `SELECT c.id, c.titulo, c.publicado,
              (SELECT COUNT(*) FROM aula a WHERE a.curso_id=c.id) AS total_aulas,
              COUNT(p.user_id)                                   AS inscritos,
              COUNT(p.user_id) FILTER (WHERE p.concluido)        AS concluidos,
              COALESCE(ROUND(AVG(p.percentual)), 0)              AS percent_medio
       FROM curso c
       LEFT JOIN curso_progresso p ON p.curso_id = c.id
       GROUP BY c.id
       ORDER BY c.ordem, c.titulo`
    )).rows;

    const progresso = (await query(
      `SELECT u.id AS user_id, u.name, u.email, u.role,
              c.id AS curso_id, c.titulo,
              p.percentual, p.concluido, p.quiz_melhor, p.atualizado_em
       FROM curso_progresso p
       JOIN app_user u ON u.id = p.user_id
       JOIN curso c    ON c.id = p.curso_id
       WHERE u.ativo = true
       ORDER BY lower(u.name), c.ordem, c.titulo`
    )).rows;

    res.json({ por_curso: porCurso, progresso });
  } catch (err) {
    console.error("[admin academy progresso]", err.message);
    res.status(500).json({ erro: "Erro ao carregar o progresso do Academy." });
  }
});

app.get("/api/admin/academy/cursos/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const curso = (await query("SELECT * FROM curso WHERE id=$1", [req.params.id])).rows[0];
    if (!curso) return res.status(404).json({ erro: "curso não encontrado" });
    const aulas = (await query("SELECT * FROM aula WHERE curso_id=$1 ORDER BY ordem", [req.params.id])).rows;
    const perguntas = (await query("SELECT * FROM quiz_pergunta WHERE curso_id=$1 ORDER BY ordem", [req.params.id])).rows;
    res.json({ curso, aulas, perguntas });
  } catch (err) {
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/admin/academy/cursos", exigeLogin, exigeAdmin, async (req, res) => {
  const { titulo, resumo, descricao, nivel, categoria, duracao_min, ordem, publicado } = req.body;
  if (!titulo) return res.status(400).json({ erro: "título obrigatório" });
  try {
    const r = await query(
      `INSERT INTO curso (titulo, resumo, descricao, nivel, categoria, duracao_min, ordem, publicado)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [titulo, resumo || null, descricao || null, nivel || "iniciante", categoria || null,
       duracao_min || null, ordem || 0, publicado ?? false]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error("[admin/academy/curso:post]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.put("/api/admin/academy/cursos/:id", exigeLogin, exigeAdmin, async (req, res) => {
  const { titulo, resumo, descricao, nivel, categoria, duracao_min, ordem, publicado } = req.body;
  try {
    const r = await query(
      `UPDATE curso SET titulo=COALESCE($1,titulo), resumo=COALESCE($2,resumo),
              descricao=COALESCE($3,descricao), nivel=COALESCE($4,nivel), categoria=COALESCE($5,categoria),
              duracao_min=COALESCE($6,duracao_min), ordem=COALESCE($7,ordem),
              publicado=COALESCE($8,publicado)
       WHERE id=$9 RETURNING *`,
      [titulo, resumo, descricao, nivel, categoria, duracao_min, ordem,
       publicado === undefined ? null : publicado, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "curso não encontrado" });
    res.json(r.rows[0]);
  } catch (err) {
    console.error("[admin/academy/curso:put]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.delete("/api/admin/academy/cursos/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try { await query("DELETE FROM curso WHERE id=$1", [req.params.id]); res.json({ ok: true }); }
  catch { res.status(500).json({ erro: "erro interno" }); }
});

app.post("/api/admin/academy/cursos/:id/aulas", exigeLogin, exigeAdmin, async (req, res) => {
  const { titulo, conteudo, video_url, ordem } = req.body;
  if (!titulo) return res.status(400).json({ erro: "título da aula obrigatório" });
  try {
    const r = await query(
      "INSERT INTO aula (curso_id, titulo, conteudo, video_url, ordem) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [req.params.id, titulo, conteudo || null, video_url || null, ordem || 0]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error("[admin/academy/aula:post]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.delete("/api/admin/academy/aulas/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try { await query("DELETE FROM aula WHERE id=$1", [req.params.id]); res.json({ ok: true }); }
  catch { res.status(500).json({ erro: "erro interno" }); }
});

// Anexa (ou substitui) o material em PDF de uma aula
app.post("/api/admin/academy/aulas/:id/material", exigeLogin, exigeAdmin, receberPdf("material"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ erro: "envie um arquivo PDF" });
    const url = `/uploads/${req.file.filename}`;
    const nome = req.file.originalname;
    const r = await query(
      "UPDATE aula SET material_url=$1, material_nome=$2 WHERE id=$3 RETURNING id",
      [url, nome, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ erro: "aula não encontrada" });
    res.json({ ok: true, material_url: url, material_nome: nome });
  } catch (err) {
    console.error("[admin/academy/aula:material]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

// Remove o material em PDF de uma aula (mantém o arquivo no disco, apenas desvincula)
app.delete("/api/admin/academy/aulas/:id/material", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    await query("UPDATE aula SET material_url=NULL, material_nome=NULL WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ erro: "erro interno" });
  }
});

app.post("/api/admin/academy/cursos/:id/perguntas", exigeLogin, exigeAdmin, async (req, res) => {
  const { pergunta, opcoes, correta, explicacao, ordem } = req.body;
  if (!pergunta || !Array.isArray(opcoes) || opcoes.length < 2)
    return res.status(400).json({ erro: "pergunta e ao menos 2 opções são obrigatórias" });
  try {
    const r = await query(
      "INSERT INTO quiz_pergunta (curso_id, pergunta, opcoes, correta, explicacao, ordem) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
      [req.params.id, pergunta, JSON.stringify(opcoes), Number(correta) || 0, explicacao || null, ordem || 0]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error("[admin/academy/pergunta:post]", err.message);
    res.status(500).json({ erro: "erro interno" });
  }
});

app.delete("/api/admin/academy/perguntas/:id", exigeLogin, exigeAdmin, async (req, res) => {
  try { await query("DELETE FROM quiz_pergunta WHERE id=$1", [req.params.id]); res.json({ ok: true }); }
  catch { res.status(500).json({ erro: "erro interno" }); }
});

// ============================================================
// AQUALIFE IA — assistente OpenAI (todos os usuários logados)
// ============================================================
async function _iaConfig() {
  const chave = (await getConfig("openai_api_key")) || process.env.OPENAI_API_KEY || "";
  const modelo = (await getConfig("ia_modelo")) || "gpt-4o-mini";
  const ativa = (await getConfig("ia_ativa")) !== "false";
  return { chave, modelo, ativa, disponivel: Boolean(chave) && ativa };
}

app.get("/api/admin/integracoes/ia", exigeLogin, exigeAdmin, async (req, res) => {
  try {
    const c = await _iaConfig();
    res.json({ configurada: Boolean(c.chave), chave_mascarada: mascarar(c.chave), modelo: c.modelo, ativa: c.ativa });
  } catch (err) { console.error("[admin/ia:get]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

app.put("/api/admin/integracoes/ia", exigeLogin, exigeAdmin, async (req, res) => {
  const { openai_api_key, modelo, ativa } = req.body;
  try {
    if (openai_api_key !== undefined && openai_api_key !== "") await setConfig("openai_api_key", openai_api_key.trim());
    if (modelo !== undefined) await setConfig("ia_modelo", (modelo || "gpt-4o-mini").trim());
    if (ativa !== undefined) await setConfig("ia_ativa", ativa ? "true" : "false");
    res.json({ ok: true });
  } catch (err) { console.error("[admin/ia:put]", err.message); res.status(500).json({ erro: "erro interno" }); }
});

app.post("/api/admin/integracoes/ia/teste", exigeLogin, exigeAdmin, async (req, res) => {
  const cfg = await _iaConfig();
  if (!cfg.chave) return res.status(400).json({ erro: "Informe a chave da OpenAI primeiro." });
  try {
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + cfg.chave },
      body: JSON.stringify({ model: cfg.modelo, messages: [{ role: "user", content: "Responda apenas: OK" }], max_tokens: 5 }),
    });
    if (!resp.ok) { const t = await resp.text().catch(() => ""); return res.status(400).json({ erro: "Falha " + resp.status + ": " + t.slice(0, 200) }); }
    res.json({ ok: true, mensagem: "Conexão com a OpenAI funcionando! Modelo: " + cfg.modelo });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Status — o widget usa para decidir se aparece
app.get("/api/ia/status", exigeLogin, async (req, res) => {
  try { const c = await _iaConfig(); res.json({ disponivel: c.disponivel, modelo: c.modelo }); }
  catch { res.json({ disponivel: false }); }
});

// Detecta espécies citadas no texto para aterrar respostas de compatibilidade
function _especiesMencionadas(texto, limite = 6) {
  const t = (texto || "").toLowerCase();
  const achadas = [];
  for (const e of _ESPECIES) {
    const nc = (e.nome_comum || "").toLowerCase();
    const nci = (e.nome_cientifico || "").toLowerCase();
    if ((nc.length > 3 && t.includes(nc)) || (nci.length > 4 && t.includes(nci))) {
      achadas.push(e);
      if (achadas.length >= limite) break;
    }
  }
  return achadas;
}
function _resumoEspecie(e) {
  const fx = (a, b, u) => (a != null || b != null) ? (a ?? "?") + "-" + (b ?? "?") + (u || "") : null;
  const partes = [
    e.nome_comum + (e.nome_cientifico ? " (" + e.nome_cientifico + ")" : ""),
    e.categoria ? "tipo " + e.categoria : null,
    e.temperamento ? "temperamento " + e.temperamento : null,
    fx(e.temp_min, e.temp_max, "C") ? "temp " + fx(e.temp_min, e.temp_max, "C") : null,
    fx(e.ph_min, e.ph_max) ? "pH " + fx(e.ph_min, e.ph_max) : null,
    e.volume_min ? "volume min " + e.volume_min + "L" : null,
    e.tamanho_adulto ? "adulto ~" + e.tamanho_adulto + "cm" : null,
    e.cardume_min ? "cardume min " + e.cardume_min : null,
  ].filter(Boolean);
  return "- " + partes.join(" | ");
}

// Monta o contexto real do usuário (aquários + último laudo de cada)
// Contexto de UM laudo específico (para o botão "Analisar com IA")
async function _contextoLaudo(usuario, laudoId) {
  try {
    const r = await query(
      `SELECT rd.id, rd.values, rd.health_score, rd.urgency, rd.confidence, rd.diagnostico, rd.created_at,
              a.label AS aquario, a.water_type, a.organization_id
       FROM reading rd JOIN asset a ON a.id = rd.asset_id WHERE rd.id=$1`,
      [laudoId]
    );
    const l = r.rows[0];
    if (!l) return null;
    // Isolamento: papel não-staff só acessa laudo da própria organização
    if (!["admin", "gestor", "tecnico"].includes(usuario.role) && l.organization_id !== usuario.organization_id) return null;
    const WT = { freshwater: "agua doce", marine: "marinho", pond: "lago" };
    const diag = l.diagnostico || {};
    const params = l.values ? Object.entries(l.values).map(([k, v]) => k + "=" + v).join(", ") : "";
    const alertas = (diag.alertas || []).map(x => x.explicacao || x.titulo).filter(Boolean);
    const acoes = (diag.acoes || []).map(x => x.tecnico || x.hobby).filter(Boolean);
    let t = "LAUDO EM ANALISE (o usuario pediu para analisar ESTE laudo especifico):\n";
    t += "- Aquario: " + l.aquario + " (" + (WT[l.water_type] || l.water_type) + ")\n";
    t += "- Data: " + new Date(l.created_at).toLocaleDateString("pt-BR") + "\n";
    t += "- Nota de saude: " + l.health_score + "/100 | situacao: " + l.urgency + (l.confidence ? " | confianca " + l.confidence + "%" : "") + "\n";
    if (params) t += "- Parametros medidos: " + params + "\n";
    if (alertas.length) t += "- Alertas: " + alertas.join("; ") + "\n";
    if (acoes.length) t += "- Acoes sugeridas pela regra: " + acoes.join("; ") + "\n";
    return t;
  } catch (e) { return null; }
}

async function _contextoUsuario(usuario) {
  try {
    const aq = await query(
      "SELECT id, label, water_type, volume_liters FROM asset WHERE organization_id=$1 ORDER BY label LIMIT 12",
      [usuario.organization_id]
    );
    if (!aq.rows.length) return "O usuario ainda nao cadastrou aquarios.";
    const WT = { freshwater: "agua doce", marine: "marinho", pond: "lago" };
    const linhas = [];
    for (const a of aq.rows) {
      const l = await query(
        "SELECT health_score, urgency, values, diagnostico, created_at FROM reading WHERE asset_id=$1 ORDER BY created_at DESC LIMIT 1",
        [a.id]
      );
      let linha = "- " + a.label + " (" + (WT[a.water_type] || a.water_type || "?") + (a.volume_liters ? ", " + a.volume_liters + "L" : "") + ")";
      const r = l.rows[0];
      if (r) {
        const params = r.values ? Object.entries(r.values).map(([k, v]) => k + "=" + v).join(", ") : "";
        const alertas = ((r.diagnostico && r.diagnostico.alertas) || []).map(x => x.explicacao || x.titulo).filter(Boolean).slice(0, 3);
        linha += "\n    ultimo laudo (" + new Date(r.created_at).toLocaleDateString("pt-BR") + "): nota " + r.health_score + "/100, situacao " + r.urgency;
        if (params) linha += "\n    parametros: " + params;
        if (alertas.length) linha += "\n    alertas: " + alertas.join("; ");
      } else { linha += " — sem laudos ainda"; }
      linhas.push(linha);
    }
    return "Aquarios do usuario:\n" + linhas.join("\n");
  } catch (e) { return "Nao foi possivel carregar os aquarios do usuario agora."; }
}

const _IA_PERSONA = `Voce e a "Aqualife IA", assistente virtual da Aqualife Aquarismo — especialista em aquarismo (agua doce, marinho, lagos e plantados) para o publico brasileiro.
Seu papel: tirar duvidas de aquarismo, interpretar laudos/relatorios do Aqualife Care, explicar parametros de agua, ajudar com compatibilidade entre especies, ciclagem, doencas comuns, manutencao e montagem de aquarios.

Regras:
- Responda SEMPRE em portugues do Brasil, de forma clara, pratica e acolhedora. Va direto ao ponto; use listas curtas quando ajudar.
- Baseie-se nos DADOS DO USUARIO e nas FICHAS DE ESPECIE fornecidas no contexto quando forem relevantes. Se citar um parametro do laudo dele, seja especifico.
- Compatibilidade: avalie temperamento, faixa de parametros (temperatura/pH) em comum, tamanho adulto, necessidade de cardume e volume minimo. Explique o porque, nao apenas "sim/nao".
- Voce nao e um veterinario. Em casos de doenca grave ou risco a vida do animal, oriente cautela e sugira acompanhamento profissional.
- Se a duvida exigir analise dos parametros de agua e o usuario nao tiver laudo recente, sugira gentilmente fazer um autodiagnostico no Aqualife Care (sem insistir).
- Nunca invente valores de parametros do usuario que nao estejam no contexto. Se nao souber, diga o que falta medir.
- Seja conciso: normalmente 2 a 6 frases ou uma lista curta, a menos que pecam detalhe.`;

app.post("/api/ia/chat", exigeLogin, async (req, res) => {
  const cfg = await _iaConfig();
  if (!cfg.disponivel) return res.status(503).json({ erro: "A Aqualife IA esta indisponivel no momento.", indisponivel: true });
  if (!rateLimit("ia:" + req.usuario.id, 30, 10 * 60 * 1000))
    return res.status(429).json({ erro: "Voce fez muitas perguntas seguidas. Aguarde alguns minutos." });

  const historico = Array.isArray(req.body && req.body.mensagens) ? req.body.mensagens : [];
  const msgs = historico
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-12)
    .map(m => ({ role: m.role, content: String(m.content).slice(0, 4000) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== "user")
    return res.status(400).json({ erro: "mensagem invalida" });

  try {
    const ultima = msgs[msgs.length - 1].content;
    const ctxUsuario = await _contextoUsuario(req.usuario);
    const mencionadas = _especiesMencionadas(ultima);
    let ctxEspecies = "";
    if (mencionadas.length) {
      const fichas = mencionadas.map(_resumoEspecie).join("\n");
      const incompat = [];
      for (const e of mencionadas) {
        const inc = await _incompatsDe(e.nome_comum, false);
        for (const i of inc) incompat.push(i.especie_a + " x " + i.especie_b + ": " + i.gravidade + (i.motivo ? " — " + i.motivo : ""));
      }
      ctxEspecies = "\n\nFICHAS DE ESPECIE (Aquabook) relevantes:\n" + fichas +
        (incompat.length ? "\n\nIncompatibilidades conhecidas:\n- " + [...new Set(incompat)].join("\n- ") : "");
    }
    // Laudo específico, se o botão "Analisar com IA" enviou um laudo_id
    let ctxLaudo = "";
    if (req.body && req.body.laudo_id) {
      const cl = await _contextoLaudo(req.usuario, req.body.laudo_id);
      if (cl) ctxLaudo = "\n\n=== " + cl + "===";
    }
    const sistema = _IA_PERSONA + "\n\n=== CONTEXTO DO USUARIO (" + (req.usuario.name || "cliente") + ") ===\n" + ctxUsuario + ctxEspecies + ctxLaudo;

    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + cfg.chave },
      body: JSON.stringify({
        model: cfg.modelo,
        messages: [{ role: "system", content: sistema }, ...msgs],
        temperature: 0.4, max_tokens: 700,
      }),
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => "");
      console.error("[ia/chat] OpenAI", resp.status, errTxt.slice(0, 300));
      return res.status(502).json({ erro: "A IA nao conseguiu responder agora. Tente novamente em instantes." });
    }
    const data = await resp.json();
    const texto = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || "").trim()
      || "Desculpe, nao consegui gerar uma resposta agora.";
    res.json({ resposta: texto, modelo: cfg.modelo });
  } catch (err) {
    console.error("[ia/chat]", err.message);
    res.status(500).json({ erro: "erro interno da IA" });
  }
});


// ============================================================
// FALLBACK SPA
// ============================================================
registrarOnboarding({app,query,withTransaction,exigeLogin,exigeAdmin,rateLimit});
registrarCatalogo({app,query,withTransaction,exigeLogin,exigeAdmin,rateLimit});
const marketplacePreparation=registrarCarrinho({app,query,withTransaction,exigeLogin,rateLimit});

app.get("*", (req, res) => {
  if (req.path.startsWith("/api")) return res.status(404).json({ erro: "rota não encontrada" });
  // Se pediram um arquivo .html específico que NÃO existe (não foi servido pelo
  // static acima), devolvemos 404 explícito em vez da tela de login — assim uma
  // página que faltou ser publicada fica óbvia e não parece "loop de login".
  if (req.path.toLowerCase().endsWith(".html")) {
    return res.status(404).send(
      `<!doctype html><meta charset="utf-8"><title>Página não encontrada</title>` +
      `<div style="font-family:Inter,system-ui,sans-serif;max-width:520px;margin:80px auto;text-align:center;color:#123">` +
      `<h1 style="font-size:20px">Página não encontrada</h1>` +
      `<p style="color:#567">O arquivo <b>${req.path.replace(/[<>&]/g, "")}</b> não está publicado no servidor. ` +
      `Verifique se ele foi enviado para a pasta <code>public/</code> do deploy.</p>` +
      `<p><a href="/dashboard.html" style="color:#0ea5b7">Voltar ao painel</a></p></div>`
    );
  }
  res.sendFile(path.join(__dirname, "../public/entrar.html"));
});

// ── Middleware de erro (última rede): qualquer throw síncrono numa rota cai aqui
// e vira 500 JSON, em vez de derrubar o processo. DEVE ter 4 argumentos.
app.use((err, req, res, next) => {
  console.error("[erro-express]", err && err.message ? err.message : err);
  if (res.headersSent) return next(err);
  res.status(500).json({ erro: "erro interno" });
});

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;

// ============================================================
// AUTO-REPARO DE SCHEMA (roda no boot; idempotente e seguro)
// Garante que colunas/tabelas usadas pelas telas do cliente existam,
// mesmo que alguma migração não tenha sido aplicada manualmente.
// ============================================================
async function garantirSchema() {
  const passos = [
    // Colunas de "Meus Aquários" / Dashboard na tabela asset
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS name              TEXT`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS foto_url          TEXT`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS sistema_filtragem TEXT`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS fauna             JSONB DEFAULT '[]'`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS flora             JSONB DEFAULT '[]'`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS data_montagem     DATE`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS observacoes       TEXT`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS owner_user_id     UUID`,
    `ALTER TABLE asset ADD COLUMN IF NOT EXISTS ativo             BOOLEAN DEFAULT true`,
    // Garante o default mesmo se a coluna foi criada antes sem ele (evita ativo=NULL em novos inserts)
    `ALTER TABLE asset ALTER COLUMN ativo SET DEFAULT true`,
    // Backfill: aquários existentes precisam ficar ativos e com nome
    `UPDATE asset SET ativo = true WHERE ativo IS NULL`,
    `UPDATE asset SET name = label WHERE (name IS NULL OR name = '') AND label IS NOT NULL`,
    // Coluna usada pelo Dashboard em reading
    `ALTER TABLE reading ADD COLUMN IF NOT EXISTS organization_id UUID`,
    // Tabela de avisos do Dashboard
    `CREATE TABLE IF NOT EXISTS notificacao (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       organization_id UUID, user_id UUID,
       titulo TEXT NOT NULL, mensagem TEXT, tipo TEXT DEFAULT 'info',
       lida BOOLEAN DEFAULT false, created_at TIMESTAMPTZ DEFAULT NOW())`,
    // Tabela de captura de leads (landing page)
    `CREATE TABLE IF NOT EXISTS lead (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       email TEXT NOT NULL, nome TEXT, origem TEXT, utm JSONB DEFAULT '{}'::jsonb,
       convertido BOOLEAN DEFAULT false,
       criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_email ON lead (lower(email))`,
    // Academy: material em PDF por aula (arquivo + nome original para exibição)
    `ALTER TABLE aula ADD COLUMN IF NOT EXISTS material_url  TEXT`,
    `ALTER TABLE aula ADD COLUMN IF NOT EXISTS material_nome TEXT`,
    // Aquabook: sugestão pública pode vir de visitante sem conta → guarda nome/e-mail opcionais
    `ALTER TABLE especie_sugestao ADD COLUMN IF NOT EXISTS autor_nome  TEXT`,
    `ALTER TABLE especie_sugestao ADD COLUMN IF NOT EXISTS autor_email TEXT`,
    // Permite user_id nulo (sugestão de visitante) mesmo que a coluna tenha sido criada NOT NULL
    `ALTER TABLE especie_sugestao ALTER COLUMN user_id DROP NOT NULL`,
    // Denylist de tokens revogados no logout (invalidação imediata da sessão)
    `CREATE TABLE IF NOT EXISTS revoked_token (
       jti TEXT PRIMARY KEY,
       expires_at TIMESTAMPTZ NOT NULL,
       revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
    `CREATE INDEX IF NOT EXISTS idx_revoked_exp ON revoked_token (expires_at)`,
    // Purga tokens revogados que já expiraram (não precisam mais ficar na lista)
    `DELETE FROM revoked_token WHERE expires_at < NOW()`,
    // Meus Aquários — habitantes (animais/plantas/corais por aquário)
    `CREATE TABLE IF NOT EXISTS habitante (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       asset_id UUID NOT NULL,
       organization_id UUID,
       especie_id TEXT,
       especie_nome TEXT NOT NULL,
       nome_cientifico TEXT,
       categoria TEXT,
       apelido TEXT,
       quantidade INT NOT NULL DEFAULT 1,
       observacao TEXT,
       sugestao_id UUID,
       criado_por UUID,
       criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
    `CREATE INDEX IF NOT EXISTS idx_habitante_asset ON habitante (asset_id)`,
    `CREATE INDEX IF NOT EXISTS idx_habitante_sugestao ON habitante (sugestao_id) WHERE sugestao_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_habitante_especie ON habitante (especie_id) WHERE especie_id IS NOT NULL`,
    // Influencers: marca usuários (inclusive clientes cortesia) como influencer
    `ALTER TABLE app_user ADD COLUMN IF NOT EXISTS influencer BOOLEAN DEFAULT false`,
    // Loja (e-commerce nativo) — catálogo
    ...LOJA_SCHEMA,
    // Serviços (oportunidades de manutenção técnico ↔ Aqualife)
    ...SERVICOS_SCHEMA,
  ];
  let okc = 0;
  for (const sql of passos) {
    try { await query(sql); okc++; }
    catch (e) { console.warn("[schema] passo ignorado:", e.message.slice(0, 90)); }
  }
  console.log(`[schema] auto-reparo concluído (${okc}/${passos.length} passos).`);

  // Atualiza caminhos de imagem do Aquabook na tabela `especie` — apenas onde ainda está vazio
  // (não sobrescreve fotos definidas manualmente pelo admin). Idempotente.
  try {
    if (await _temTabelaAquabook()) {
      let nf = 0;
      for (const [id, foto] of Object.entries(_FOTOS_ESPECIE)) {
        const r = await query(
          `UPDATE especie
             SET dados = jsonb_set(COALESCE(dados, '{}'::jsonb), '{foto_url}', to_jsonb($2::text)), atualizado_em = NOW()
           WHERE id = $1 AND COALESCE(dados->>'foto_url','') = ''`,
          [id, foto]
        );
        nf += r.rowCount || 0;
      }
      if (nf) console.log(`[aquabook] fotos atualizadas no banco: ${nf}`);
    }
  } catch (e) { console.warn("[aquabook] atualização de fotos ignorada:", e.message.slice(0, 120)); }
}

async function start() {
  const ok = await testarConexao();
  if (!ok) {
    console.error("[FATAL] sem conexão com o banco. Verifique DATABASE_URL.");
    process.exit(1);
  }
  await garantirSchema();
  marketplacePreparation.startExpiration();
  if (process.env.RADAR_JOBS_ENABLED === "true") startRadarJobs(query, withTransaction);
  app.listen(PORT, "0.0.0.0", () =>
    console.log(`🌊 Aqualife OS — Railway — porta ${PORT} — IA: ${Boolean(IA_KEY)}`)
  );
}

export { app };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
