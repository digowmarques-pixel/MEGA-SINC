// Robustez do painel com um Premiere simulado: nada some da sequência, cortes seguros,
// trilhas conferidas, timecode drop-frame e posições exatas nos quadros.
// Uso: node tests/panel/test_review.js <pasta_com_midia_de_teste>
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const Engine = require("../../premiere-panel/js/engine.js");
const { makePremiere, TICKS } = require("./fake_premiere.js");

const media = process.argv[2];

/* resultado do motor montado à mão: duas câmeras (4 canais) e um gravador longo */
function fakeResult(paths) {
  const [a, b, rec] = paths;
  const mk = (p, track, start, duration, video) => ({ path: p, track, lane: 0, start, duration, has_video: video });
  const timeline = [mk(a, "CAM A", 10, 30, true), mk(b, "CAM B", 100, 40, true), mk(rec, "REC", 0, 200, false)];
  return {
    synced: 3, total: 3,
    tracks: [{ name: "CAM A", is_video: true, lanes: 1 }, { name: "CAM B", is_video: true, lanes: 1 },
             { name: "REC", is_video: false, lanes: 1 }],
    timeline,
    clips: timeline.map((t) => ({ path: t.path, name: path.basename(t.path), track: t.track, synced: true,
                                  duration: t.duration, has_video: t.has_video })),
  };
}
function setDurations(P, res) {
  for (const c of res.clips) {
    const pi = P.projectItems.find((p) => p.getMediaPath() === c.path);
    if (pi && c.duration) { pi.duration = c.duration; }
  }
}
const basic = ["/m/CAM A/A001.mov", "/m/CAM B/B001.mov", "/m/REC/R001.wav"];

// ---------------------------------------------------------------- 1) leitura da timeline
{
  const P = makePremiere([{ path: "/m/CAM1/A001.mov" },
                          { path: "/m/CAM1/A002.mov", offline: true, proxy: "/m/proxies/A002_Proxy.mp4" },
                          { path: "/m/REC/R1.wav" }]);
  P.dumpAll();
  const v1 = P.seq.videoTracksArr[0];
  v1.items.push(P.trackItem(v1, null, 500, 5));                 // título (sem arquivo de mídia)
  v1.overwriteClip(P.projectItems[0], 800);                     // A001 repetido mais adiante
  const r = P.call("MegaSinc.readTimeline()");
  assert(r.ok, r.error);
  assert.strictEqual(r.items.length, 3, "um item por arquivo");
  assert.strictEqual(r.foreign, 1, "título contado como item que não é mídia");
  assert.strictEqual(r.pieces, 1, "um clipe repetido (canais em outras trilhas não contam)");
  assert.strictEqual(r.fps, 25);
  const a2 = r.items.find((i) => i.name === "A002.mov");
  assert(a2.offline === true && a2.proxy === "/m/proxies/A002_Proxy.mp4", "offline com proxy");
  assert(r.items.every((i) => i.dur > 0), "duração na timeline");
  console.log("ok: leitura (títulos, clipes repetidos, offline, proxy, qps)");
}

// ---------------------------------------------------------------- 2) clipe que o motor não devolveu não some
{
  const P = makePremiere(basic.concat(["/m/CAM A/SEM_RESPOSTA.mov"]));
  P.dumpAll();
  const read = P.call("MegaSinc.readTimeline()");
  const res = fakeResult(basic);
  setDurations(P, res);
  const plan = Engine.buildTimelinePlan(res, read.items, null, { fps: read.fps });
  assert.strictEqual(plan.items.length, 4, "o plano inclui o clipe fora do resultado");
  const lost = plan.items.find((i) => /SEM_RESPOSTA/.test(i.name));
  assert(lost.unsynced && lost.time >= plan.unsyncedAt - 1e-9, "vai para o fim, marcado");
  const r = P.apply(plan, false);
  assert(r.ok, r.error);
  for (const pi of P.projectItems) {
    assert(P.allItems().some((it) => it.projectItem === pi), pi.name + " sumiu da sequência");
  }
  assert(P.allItems().some((it) => /NÃO SINCRONIZADO.*SEM_RESPOSTA/.test(it.name)));
  assert.deepStrictEqual(Array.from(r.mismatches), []);
  console.log("ok: clipe fora do resultado do motor continua na sequência, marcado no fim");
}

// ---------------------------------------------------------------- 3) navalha que não corta não apaga nada
{
  const P = makePremiere(basic, { razorBroken: true });
  P.dumpAll();
  const read = P.call("MegaSinc.readTimeline()");
  const res = fakeResult(basic);
  setDurations(P, res);
  const plan = Engine.buildTimelinePlan(res, read.items, null, { fps: read.fps });
  plan.trimAudio = true;
  const r = P.apply(plan, false);
  assert(r.ok, r.error);
  assert.strictEqual(r.trimmed, null, "corte ao vídeo indisponível");
  assert(P.razorCalls.length > 0, "tentou cortar");
  const rec = P.allItems().filter((it) => /R001/.test(it.projectItem.name));
  assert.strictEqual(rec.length, 1, "o áudio do gravador continua inteiro");
  assert(Math.abs(rec[0].end.seconds - rec[0].start.seconds - 200) < 1e-6);
  // com a navalha funcionando: sobram só os trechos com vídeo
  const Q = makePremiere(basic);
  Q.dumpAll();
  setDurations(Q, res);
  const plan2 = Engine.buildTimelinePlan(res, Q.call("MegaSinc.readTimeline()").items, null, { fps: 25 });
  plan2.trimAudio = true;
  const r2 = Q.apply(plan2, false);
  assert(r2.ok && r2.trimmed === 3, "3 pedaços sem vídeo removidos: " + r2.trimmed);
  const pieces = Q.allItems().filter((it) => /R001/.test(it.projectItem.name))
    .map((it) => [it.start.seconds, it.end.seconds]).sort((x, y) => x[0] - y[0]);
  assert.deepStrictEqual(pieces, [[10, 40], [100, 140]], "gravador só onde há vídeo");
  console.log("ok: corte ao vídeo só apaga quando o corte foi feito");
}

// ---------------------------------------------------------------- 4) trilha com clipes removida pelo QE é detectada
{
  const P = makePremiere(basic, { removeEmptyBug: true });
  P.dumpAll();
  const res = fakeResult(basic);
  setDurations(P, res);
  const plan = Engine.buildTimelinePlan(res, P.call("MegaSinc.readTimeline()").items, null, { fps: 25 });
  const r = P.apply(plan, false);
  assert(r.ok, r.error);
  assert(r.lost >= 1, "clipes perdidos na limpeza de trilhas são avisados: " + r.lost);
  console.log("ok: perda de clipes na limpeza de trilhas é detectada (" + r.lost + ")");
}

// ---------------------------------------------------------------- 5) nomes das trilhas (API somente leitura)
{
  const res = fakeResult(basic);
  const run = (opts) => {
    const P = makePremiere(basic, opts);
    P.dumpAll();
    setDurations(P, res);
    const plan = Engine.buildTimelinePlan(res, P.call("MegaSinc.readTimeline()").items, null, { fps: 25 });
    const r = P.apply(plan, false);
    assert(r.ok, r.error);
    return { P, r };
  };
  const a = run({ readOnlyNames: true, qeSetName: true });
  assert.strictEqual(a.r.named, true, "nomes aplicados pelo QE");
  assert.deepStrictEqual(a.P.seq.videoTracksArr.map((t) => t.name), ["CAM A", "CAM B"]);
  assert.strictEqual(a.P.seq.audioTracksArr[8].name, "REC");
  const b = run({ readOnlyNames: true });
  assert.strictEqual(b.r.named, false, "sem como dar nome: avisa, não quebra");
  assert.deepStrictEqual(Array.from(b.r.mismatches), []);
  console.log("ok: nomes das trilhas pela API oficial ou pelo QE; sem suporte, segue sem nomes");
}

// ---------------------------------------------------------------- 6) timecode para a navalha
{
  const tcs = (P, sec) => JSON.parse(vm.runInContext(
    "MegaSinc.json(MegaSinc._timecodes(app.project.activeSequence," + sec + "))", P.ctx));
  const df = makePremiere([], { fps: 30000 / 1001, displayFormat: 102 });
  assert.deepStrictEqual(tcs(df, 1800 * 1001 / 30000), ["00;01;00;02"], "29,97 drop-frame: quadro 1800");
  assert.deepStrictEqual(tcs(df, 600), ["00;10;00;00"], "29,97 drop-frame: 10 min");
  const dfz = makePremiere([], { fps: 30000 / 1001, displayFormat: 102, zeroFrames: 107892 });
  assert.deepStrictEqual(tcs(dfz, 0), ["01;00;00;00"], "sequência que começa em 01:00:00:00");
  const pal = makePremiere([], { fps: 25 });
  assert.deepStrictEqual(tcs(pal, 3661.2), ["01:01:01:05", "01;01;01;05"]);
  const ndf = makePremiere([], { fps: 30000 / 1001, displayFormat: 103 });
  assert.deepStrictEqual(tcs(ndf, 1800 * 1001 / 30000)[0], "00:01:00:00", "29,97 non-drop");
  const unk = makePremiere([], { fps: 30000 / 1001 });
  unk.seq.videoDisplayFormat = 0;
  assert.deepStrictEqual(tcs(unk, 60), [], "29,97 sem saber se é drop: não corta");
  const film = makePremiere([], { fps: 24000 / 1001, displayFormat: 110 });
  assert.strictEqual(tcs(film, 3600 * 1001 / 1000)[0], "01:00:00:00", "23,976: 86400 quadros");
  console.log("ok: timecode (drop-frame, início da sequência, 23,976/25/29,97)");
}

// ---------------------------------------------------------------- 7) posição exata no quadro
{
  // (quadro × ticks + 1/4 de tick) / ticks-por-segundo tem de voltar ao tick exato tanto
  // truncando quanto arredondando (não sabemos qual o Premiere usa)
  for (const fps of [24000 / 1001, 25, 30000 / 1001, 50, 60000 / 1001]) {
    const tpf = Math.round(TICKS / fps);
    for (let frame = 0; frame < 110000; frame += 37) {            // ~1 h a 29,97
      const sec = (frame * tpf + 0.25) / TICKS;
      const back = sec * TICKS;
      assert.strictEqual(Math.floor(back), frame * tpf, `truncando: qps ${fps} quadro ${frame}`);
      assert.strictEqual(Math.round(back), frame * tpf, `arredondando: qps ${fps} quadro ${frame}`);
    }
  }
  const P = makePremiere(basic, { fps: 24000 / 1001, displayFormat: 110 });
  P.dumpAll();
  const res = fakeResult(basic);
  res.timeline[0].start = 10.0137; res.timeline[1].start = 100.0333;
  setDurations(P, res);
  const read = P.call("MegaSinc.readTimeline()");
  assert(Math.abs(read.fps - 24000 / 1001) < 1e-9);
  const plan = Engine.buildTimelinePlan(res, read.items, null, { fps: read.fps });
  const r = P.apply(plan, false);
  assert(r.ok, r.error);
  const tpf = Number(P.seq.timebase);
  for (const it of P.allItems()) {
    const ticks = it.start.seconds * TICKS;
    assert(Math.abs(ticks / tpf - Math.round(ticks / tpf)) < 1e-6, "fora do quadro: " + it.name);
  }
  const a = P.allItems().find((it) => /A001/.test(it.projectItem.name));
  assert(Math.abs(a.start.seconds - 10.0137) <= 0.5 / read.fps + 1e-9, "erro máximo de meio quadro");
  console.log("ok: clipes exatamente nos quadros da sequência (23,976 a 59,94 qps)");
}

// ---------------------------------------------------------------- 8) marcas de entrada/saída e cópia nova
{
  // A001 com marcas (5 s a 15 s): o Premiere colocaria só 10 s, fora de sincronia
  const P = makePremiere([{ path: basic[0], inMark: 5, outMark: 15 }, basic[1], basic[2]]);
  const res = fakeResult(basic);
  setDurations(P, res);
  P.dumpAll();
  const read = P.call("MegaSinc.readTimeline()");
  assert(Math.abs(read.items.find((i) => /A001/.test(i.name)).dur - 10) < 1e-6, "na timeline só o trecho marcado");
  const plan = Engine.buildTimelinePlan(res, read.items, null, { fps: 25 });
  const r = P.apply(plan, true, true);
  assert(r.ok, r.error);
  assert.strictEqual(r.marksCleared, 1, "marcas limpas antes de colocar");
  assert.deepStrictEqual(Array.from(r.partial), [], "todos entraram inteiros");
  const a = P.allItems().find((it) => it.projectItem === P.projectItems[0] && Math.abs(it.start.seconds - 10) < 1e-6);
  assert(a && Math.abs(a.end.seconds - a.start.seconds - 30) < 1e-6, "A001 inteiro (30 s) na posição certa");
  assert(/\(original\)$/.test(r.backup), r.backup);
  // sincronizar de novo com itens que não voltam: guarda o estado de AGORA numa cópia nova
  const r2 = P.apply(plan, true, true);
  assert(/\(original 2\)$/.test(r2.backup) && r2.backupId !== r.backupId, "cópia nova: " + r2.backup);
  const r3 = P.apply(plan, true, false);
  assert(/\(original\)$/.test(r3.backup) && r3.backupId === r.backupId, "sem pedir cópia nova, reaproveita");
  // subclipe / marcas que não saem: o clipe entra cortado e isso é avisado
  const Q = makePremiere([{ path: basic[0], inMark: 5, outMark: 15, stubbornMarks: true }, basic[1], basic[2]]);
  setDurations(Q, res);
  Q.dumpAll();
  const rq = Q.apply(Engine.buildTimelinePlan(res, Q.call("MegaSinc.readTimeline()").items, null, { fps: 25 }), false);
  assert.deepStrictEqual(Array.from(rq.partial), ["A001.mov"], "clipe que entrou cortado é avisado");
  console.log("ok: marcas de entrada/saída limpas, clipe cortado avisado, cópia nova quando há o que perder");
}

// ---------------------------------------------------------------- 8b) modo Projeto: nada é importado de novo
{
  const P = makePremiere(basic);
  P.app.getCurrentProjectViewSelection = () => P.projectItems;
  const kidsBefore = P.app.project.rootItem.children.numItems;
  const sel = P.call("MegaSinc.getSelection()");
  assert.deepStrictEqual(sel.items.map((i) => i.ach), [4, 4, 1], "trilhas de áudio informadas pelo Premiere");
  const res = fakeResult(basic);
  setDurations(P, res);
  const ids = JSON.stringify(["n0", "n1", "n2"]);
  const cr = P.call("MegaSinc.createSequenceFor(" + JSON.stringify(ids) + ", \"Show sincronizado\", \"Mega Sinc\")");
  assert(cr.ok, cr.error);
  assert.strictEqual(cr.fps, 25);
  const ns = P.sequences.find((x) => x.sequenceID === cr.sequenceId);
  assert(ns && ns.name === "Show sincronizado" && ns.bin === "Mega Sinc", "sequência nova na pasta Mega Sinc");
  assert.strictEqual(P.app.project.activeSequence, ns, "a sequência nova fica aberta");
  const plan = Engine.buildTimelinePlan(res, sel.items, null, { fps: cr.fps });
  P.collisions = 0;
  const r = P.apply(plan, false, false);
  assert(r.ok, r.error);
  assert.strictEqual(r.sequenceId, cr.sequenceId);
  assert.deepStrictEqual(r.failed, []);
  assert.strictEqual(P.collisions, 0, "nenhum clipe por cima de outro");
  const items = ns.videoTracksArr.concat(ns.audioTracksArr).reduce((a, tr) => a.concat(tr.items), []);
  for (const pi of P.projectItems) {
    assert(items.some((it) => it.projectItem === pi), pi.name + " não entrou na sequência nova");
  }
  const vA = ns.videoTracksArr.reduce((a, tr) => a.concat(tr.items), []).find((it) => it.projectItem.name === "A001.mov");
  const vB = ns.videoTracksArr.reduce((a, tr) => a.concat(tr.items), []).find((it) => it.projectItem.name === "B001.mov");
  assert(Math.abs((vB.start.seconds - vA.start.seconds) - 90) < 0.05, "sincronia mantida (B 90 s depois de A)");
  // o projeto não ganhou clipes: só a pasta "Mega Sinc"
  assert.strictEqual(P.importedFiles, undefined, "nada foi importado");
  assert.strictEqual(P.app.project.rootItem.children.numItems, kidsBefore + 1);
  assert.strictEqual(P.seq.videoTracksArr.reduce((n, tr) => n + tr.items.length, 0), 0, "sequência aberta antes intacta");
  // Premiere sem a função: o painel volta para o XML (avisando das cópias)
  const Q = makePremiere(basic, { noCreateFromClips: true });
  const cq = Q.call("MegaSinc.createSequenceFor(" + JSON.stringify(ids) + ", \"x\", \"Mega Sinc\")");
  assert(!cq.ok && cq.unsupported, JSON.stringify(cq));
  // Premiere que não informa os canais: -1 (o painel usa o que o motor leu do arquivo)
  const R = makePremiere(basic, { noChannelMapping: true });
  R.app.getCurrentProjectViewSelection = () => R.projectItems;
  assert.deepStrictEqual(R.call("MegaSinc.getSelection()").items.map((i) => i.ach), [-1, -1, -1]);
  console.log("ok: modo Projeto monta a sequência com os clipes do projeto, sem importar cópias");
}

// ---------------------------------------------------------------- 9) ponta a ponta: offline e extensão desconhecida
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "megasinc-rev-"));
const odd = path.join(tmp, "CAMB_9999.xyz");
fs.copyFileSync(path.join(media, "camB", "CAMB_0001.mov"), odd);
const real = [path.join(media, "camA", "CAMA_0001.mov"), path.join(media, "camB", "CAMB_0001.mov"),
              path.join(media, "recorder", "REC_0001.wav")];
const P8 = makePremiere(real.concat([{ path: path.join(media, "camB", "NAO_EXISTE.mov"), offline: true },
                                     { path: odd, video: true }]));
P8.dumpAll();
const read8 = P8.call("MegaSinc.readTimeline()");
Engine.runSync({ command: ["python3", "-m", "megasinc"], files: read8.items.map((i) => i.path),
                 name: "x", method: "audio", noClock: true }).promise.then((res) => {
  assert(res.version, "o motor informa a versão");
  assert.strictEqual(res.clips.length, 5, "o motor devolve os 5 arquivos, inclusive o offline");
  const off = res.clips.find((c) => /NAO_EXISTE/.test(c.name));
  assert(off && !off.synced && /offline/.test(off.message), "offline explicado: " + (off && off.message));
  setDurations(P8, res);
  const plan = Engine.buildTimelinePlan(res, read8.items, null, { fps: read8.fps });
  assert.deepStrictEqual(plan.missing, []);
  const r = P8.apply(plan, true);
  assert(r.ok, r.error);
  for (const pi of P8.projectItems) {
    assert(P8.allItems().some((it) => it.projectItem === pi), pi.name + " sumiu da sequência");
  }
  assert(P8.allItems().some((it) => /NÃO SINCRONIZADO.*NAO_EXISTE/.test(it.name)), "offline marcado no fim");
  assert.strictEqual(r.lost, 0);
  console.log("ok: mídia offline e extensão desconhecida continuam na sequência depois de sincronizar");
  fs.rmSync(tmp, { recursive: true, force: true });
}).catch((e) => { console.error("FALHOU:", e); process.exit(1); });
