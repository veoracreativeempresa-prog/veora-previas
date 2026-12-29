// VEORA OS · Robô das prévias: cria versões leves (360p a 1080p) dos vídeos do Drive dos clientes
// e guarda no Storage do VEORA OS, para o painel tocar na hora e deixar escolher a qualidade.
// Entra no VEORA OS com o token OIDC do próprio GitHub Actions (sem senha guardada aqui).
import { createWriteStream, statSync, rmSync, openAsBlob, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const FN = 'https://ejpfpidzxfwscepeysrf.supabase.co/functions/v1/video';
const INICIO = Date.now();
const ORCAMENTO = 270 * 60 * 1000;          // para de pegar vídeo novo depois de 4h30
const MINIMO = 20 * 1024 * 1024;            // vídeo menor que 20 MB já abre rápido sem prévia
const MAXIMO = 11 * 1024 * 1024 * 1024;     // cabe no disco do GitHub
const JANELA = 75 * 24 * 3600 * 1000;       // vídeos dos últimos 75 dias ganham todas as qualidades; os antigos só 144p e 240p (abrem leves sem lotar o Storage)
const DIR = '/tmp/previas';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function oidc() {
  const r = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=veora-previas`, { headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  return (await r.json()).value;
}
async function fn(corpo) {
  for (let i = 0; ; i++) {
    const r = await fetch(FN, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-github-oidc': await oidc() }, body: JSON.stringify(corpo) });
    const j = await r.json().catch(() => ({ erro: 'resposta ' + r.status }));
    if (r.ok && !j.erro) return j;
    if (i >= 2) throw new Error('VEORA OS: ' + (j.erro || r.status));
    await sleep(3000 * (i + 1));
  }
}

// Baixa o original pelo link selado do VEORA OS, em pedaços de 64 MB (a chave do Google fica só no servidor)
async function baixar(v, destino) {
  let t = await fn({ acao: 'robo_ticket', arquivo_id: v.id, raiz: v.raiz });
  const total = Number(t.total) || Number(v.tamanho) || 0;
  const out = createWriteStream(destino);
  let ini = 0;
  while (!total || ini < total) {
    let r = null;
    for (let i = 0; i < 4; i++) {
      r = await fetch(t.url, { headers: { Range: `bytes=${ini}-` } }).catch(() => null);
      if (r && (r.status === 206 || r.status === 200)) break;
      if (r && r.status === 410) t = await fn({ acao: 'robo_ticket', arquivo_id: v.id, raiz: v.raiz });
      await sleep(2000 * (i + 1));
    }
    if (!r || (r.status !== 206 && r.status !== 200)) throw new Error('download parou em ' + ini + ' (' + (r ? r.status : 'sem resposta') + ')');
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) break;
    await new Promise((ok, erro) => out.write(buf, e => e ? erro(e) : ok()));
    ini += buf.length;
    if (!total) break;
  }
  await new Promise(ok => out.end(ok));
}

function sonda(arq) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_side_data=rotation', '-of', 'json', arq], { encoding: 'utf8' });
  const s = (JSON.parse(r.stdout || '{}').streams || [])[0] || {};
  const rot = Math.abs(Number((s.side_data_list || []).find(x => x.rotation != null)?.rotation || 0));
  let w = Number(s.width) || 0, h = Number(s.height) || 0;
  if (rot === 90 || rot === 270) [w, h] = [h, w];
  const temAudio = (spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', arq], { encoding: 'utf8' }).stdout || '').trim().length > 0;
  return { w, h, menor: Math.min(w, h), temAudio };
}

const ESCADA = [
  { p: 144, crf: 30, max: '250k', aud: '48k' },
  { p: 240, crf: 29, max: '500k', aud: '64k' },
  { p: 480, crf: 27, max: '1400k', aud: '96k' },
  { p: 720, crf: 25, max: '2800k', aud: '128k' },
  { p: 1080, crf: 23, max: '5000k', aud: '128k' },
];

async function processar(v, tent) {
  const tam = Number(v.tamanho) || 0;
  await fn({ acao: 'robo_marcar', arquivo_id: v.id, nome: v.nome, tamanho: tam, status: 'processando', tentativas: tent + 1 });
  rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
  const ent = `${DIR}/original`;
  log('baixando vídeo', Math.round(tam / 1048576) + ' MB'); // sem nome nem cliente: o registro deste projeto é público
  await baixar(v, ent);
  const info = sonda(ent);
  if (!info.menor) throw new Error('não consegui ler o vídeo');
  // Só as qualidades até a do original; 1080p só quando o original é pesado (senão o original já serve)
  const antigo = v.alterado && Date.now() - new Date(v.alterado).getTime() > JANELA;
  const degraus = ESCADA.filter(d => d.p <= Math.max(144, info.menor) && (d.p < 1080 || tam > 150 * 1048576) && (!antigo || d.p <= 240));
  const n = degraus.length;
  const filtro = `[0:v]split=${n}${degraus.map((_, i) => `[s${i}]`).join('')};` + degraus.map((d, i) => `[s${i}]scale='if(gte(iw,ih),-2,${d.p})':'if(gte(iw,ih),${d.p},-2)'[o${i}]`).join(';');
  const args = ['-y', '-v', 'error', '-i', ent, '-filter_complex', filtro];
  degraus.forEach((d, i) => {
    args.push('-map', `[o${i}]`);
    if (info.temAudio) args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', d.aud, '-ac', '2');
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(d.crf), '-maxrate', d.max, '-bufsize', String(parseInt(d.max) * 2) + 'k', '-pix_fmt', 'yuv420p', '-g', '48', '-movflags', '+faststart', `${DIR}/${d.p}.mp4`);
  });
  log('convertendo', degraus.map(d => d.p + 'p').join(' '));
  const c = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (c.status !== 0) throw new Error('ffmpeg: ' + String(c.stderr || '').slice(-300));
  rmSync(ent, { force: true });
  const versoes = {};
  for (const d of degraus) {
    const arq = `${DIR}/${d.p}.mp4`;
    const e = await fn({ acao: 'robo_envio', arquivo_id: v.id, altura: d.p });
    const up = await fetch(e.url, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'x-upsert': 'true' }, body: await openAsBlob(arq), duplex: 'half' });
    if (!up.ok) throw new Error(`envio ${d.p}p: ${up.status} ${(await up.text()).slice(0, 200)}`);
    versoes[String(d.p)] = e.caminho;
    log('  enviado', d.p + 'p', Math.round(statSync(arq).size / 1048576) + ' MB');
    rmSync(arq, { force: true });
  }
  await fn({ acao: 'robo_marcar', arquivo_id: v.id, nome: v.nome, tamanho: tam, altura: info.menor, versoes, status: 'pronto', tentativas: tent + 1 });
}

const ini = await fn({ acao: 'robo_inicio' });
const feitos = new Map(ini.previas.map(p => [p.arquivo_id, p]));
const todos = ini.videos;
const fila = todos
  .filter(v => { const p = feitos.get(v.id); return !p || (p.status !== 'pronto' && (p.tentativas || 0) < 3); })
  .sort((a, b) => String(b.alterado).localeCompare(String(a.alterado))); // mais novos primeiro: os que a equipe está editando
log(todos.length, 'vídeos no Drive,', fila.length, 'para fazer' + (ini.incompleto ? ' (lista parcial, o resto vem na próxima rodada)' : ''));
let ok = 0, erro = 0;
for (const v of fila) {
  if (Date.now() - INICIO > ORCAMENTO) { log('tempo acabou, o resto fica para a próxima rodada'); break; }
  const tent = feitos.get(v.id)?.tentativas || 0;
  if ((Number(v.tamanho) || 0) > MAXIMO) { await fn({ acao: 'robo_marcar', arquivo_id: v.id, nome: v.nome, tamanho: Number(v.tamanho), status: 'erro', erro: 'arquivo grande demais para o robô', tentativas: 3 }); continue; }
  try { await processar(v, tent); ok++; }
  catch (e) { erro++; log('ERRO em um vídeo (detalhe salvo no VEORA OS)'); await fn({ acao: 'robo_marcar', arquivo_id: v.id, nome: v.nome, tamanho: Number(v.tamanho) || 0, status: 'erro', erro: String(e.message).slice(0, 500), tentativas: tent + 1 }).catch(() => {}); }
}
rmSync(DIR, { recursive: true, force: true });
log('fim:', ok, 'prontos,', erro, 'com erro');
