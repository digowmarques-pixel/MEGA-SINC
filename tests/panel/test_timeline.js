// Modo timeline de ponta a ponta com um Premiere simulado e o motor real.
// Uso: node tests/panel/test_timeline.js <pasta_com_midia_de_teste>
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Engine = require("../../premiere-panel/js/engine.js");

const media = process.argv[2];
const files = [];
for (const sub of ["recorder", "camA", "camB", "other"]) {
  for (const f of fs.readdirSync(path.join(media, sub)).sort()) files.push(path.join(media, sub, f));
}

// ------------------------------------------------------ Premiere simulado
const projectItems = files.map((p, i) => ({
  name: path.basename(p), type: 1, nodeId: "n" + i, getMediaPath: () => p,
  setColorLabel(c) { this.color = c; },
  isSequence: () => false, isVideo: /\.mov$/i.test(p), duration: 60,
  channels: /\.mov$/i.test(p) ? 4 : 1,
}));
let clipReads = 0;          // acessos a clipes individuais (o que pesa no Premiere)
function collection(arr) {
  const c = { get numItems() { return arr.length; }, get numTracks() { return arr.length; },
              get numSequences() { return arr.length; } };
  return new Proxy(c, { get: (t, k) => {
    if (typeof k === "string" && /^\d+$/.test(k)) { if (arr[+k] && arr[+k].projectItem) clipReads++; return arr[+k]; }
    return t[k];
  } });
}
let collisions = 0;
function makeTrack(kind, seqRef) {
  const items = [];
  const track = { kind, items, name: "", clips: collection(items) };
  track.overwriteClip = (pi, time) => {
    const dur = pi.duration;
    const place = (tr) => {
      for (const it of tr.items) {
        if (Math.min(it.start.seconds + it.dur, time + dur) - Math.max(it.start.seconds, time) > 0.01) collisions++;
      }
      const ti = { projectItem: pi, start: { seconds: time }, end: { seconds: time + dur }, dur,
                   name: pi.name, disabled: false };
      ti.remove = () => { tr.items.splice(tr.items.indexOf(ti), 1); return 0; };
      tr.items.push(ti);
    };
    if (kind === "V") {
      place(track);
      // regra do Premiere: áudio vinculado começa na trilha de áudio de mesmo número,
      // um canal por trilha
      const k = seqRef.videoTracksArr.indexOf(track);
      for (let c = 0; c < pi.channels; c++) {
        const at = seqRef.audioTracksArr[k + c];
        if (!at) throw new Error("faltam trilhas de áudio para " + pi.name);
        place(at);
      }
    } else {
      const k = seqRef.audioTracksArr.indexOf(track);
      for (let c = 0; c < pi.channels; c++) place(seqRef.audioTracksArr[k + c]);
    }
  };
  return track;
}
const seq = { name: "Carnatal", videoTracksArr: [], audioTracksArr: [], cloned: false, markers: [] };
seq.videoTracks = collection(seq.videoTracksArr);
seq.playhead = 0;
seq.getPlayerPosition = () => ({ seconds: seq.playhead });
seq.audioTracks = collection(seq.audioTracksArr);
seq.videoTracksArr.push(makeTrack("V", seq));
for (let i = 0; i < 4; i++) seq.audioTracksArr.push(makeTrack("A", seq));
const sequences = [seq];
seq.sequenceID = "s1";
seq.getSettings = () => ({ videoFrameRate: { seconds: 1 / 25 } });
seq.clone = () => {
  seq.cloned = (seq.cloned || 0) + 1;
  const c = { sequenceID: "s" + (sequences.length + 1), name: "Cópia de " + seq.name,
              videoTracksArr: [makeTrack("V", null)], audioTracksArr: [makeTrack("A", null)] };
  c.projectItem = { moveBin(b) { c.bin = b.name; } };
  sequences.push(c);
  app.project.activeSequence = c;           // no Premiere do usuário a cópia fica ativa
  return true;
};
seq.markers = { list: [], createMarker(t) { const m = { t, setColorByIndex() {} }; this.list.push(m); return m; } };
// usuário jogou tudo em V1/A1, em ordem qualquer
let t = 0;
for (const pi of projectItems.slice().reverse()) {
  if (pi.isVideo) seq.videoTracksArr[0].overwriteClip(pi, t); else seq.audioTracksArr[0].overwriteClip(pi, t);
  t += 70;
}
collisions = 0;
const rootKids = projectItems.slice();
const root = { type: 3, name: "root", children: collection(rootKids),
  createBin(n) { const b = { type: 2, name: n, children: collection([]) }; rootKids.push(b); return b; } };
seq.projectItem = { getBin: () => root };
const app = {
  version: "25.1", enableQE() {},
  project: { name: "Job", rootItem: root, activeSequence: seq, sequences: collection(sequences),
    openSequence(id) { this.opened = id; this.activeSequence = sequences.find((x) => x.sequenceID === id) || this.activeSequence; },
    createNewSequenceFromClips(name, its) {
      const nested = { setMulticam(v) { this.mc = v; } };
      const ns = { sequenceID: "s3", name, nestedOf: its[0], videoTracks: collection([{ clips: collection([nested]) }]) };
      sequences.push(ns); this.multicam = ns; return ns;
    } },
};
const qe = { project: { getActiveSequence: () => { const seq = app.project.activeSequence; return {
  addTracks(nv, av, na) {
    for (let i = 0; i < nv; i++) seq.videoTracksArr.push(makeTrack("V", seq));
    for (let i = 0; i < na; i++) seq.audioTracksArr.push(makeTrack("A", seq));
  },
  removeEmptyVideoTracks() { for (let i = seq.videoTracksArr.length - 1; i >= 0; i--) if (!seq.videoTracksArr[i].items.length) seq.videoTracksArr.splice(i, 1); },
  removeEmptyAudioTracks() { for (let i = seq.audioTracksArr.length - 1; i >= 0; i--) if (!seq.audioTracksArr[i].items.length) seq.audioTracksArr.splice(i, 1); },
  getAudioTrackAt(t) { return { razor(tc) {              // navalha: corta o clipe no timecode
    const [h, m, sec, f] = tc.split(/[:;]/).map(Number);
    const x = h * 3600 + m * 60 + sec + f / 25;
    const tr = seq.audioTracksArr[t];
    const it = tr.items.find((c) => c.start.seconds < x - 1e-6 && c.end.seconds > x + 1e-6);
    if (!it) return;
    const b = Object.assign({}, it, { start: { seconds: x }, dur: it.end.seconds - x });
    b.end = { seconds: it.end.seconds };
    b.remove = () => { tr.items.splice(tr.items.indexOf(b), 1); return 0; };
    it.end = { seconds: x }; it.dur = x - it.start.seconds;
    tr.items.push(b);
  } }; },
}; } } };
const ctx = vm.createContext({ app, qe });
vm.runInContext(fs.readFileSync(__dirname + "/../../premiere-panel/jsx/host.jsx", "utf8"), ctx);

// ----------------------------------------------------------- fluxo do painel
// assinatura barata: não toca em nenhum clipe e só muda quando a timeline muda
const stamp = () => JSON.parse(vm.runInContext("MegaSinc.timelineStamp()", ctx));
clipReads = 0;
const st1 = stamp();
assert(st1.ok && st1.stamp, "assinatura");
assert.strictEqual(clipReads, 0, "a assinatura não lê clipes um a um");
assert.strictEqual(stamp().stamp, st1.stamp, "assinatura estável sem mudanças");
seq.playhead = 12.5;                      // play: a agulha anda, a timeline não muda
const st2 = stamp();
assert.strictEqual(st2.stamp, st1.stamp, "play não muda a assinatura");
assert.strictEqual(st2.pos, 12.5, "posição da agulha para detectar o play");
const read = JSON.parse(vm.runInContext("MegaSinc.readTimeline()", ctx));
assert(clipReads > 0);
assert(read.ok, read.error);
assert.strictEqual(read.items.length, files.length);

Engine.runSync({ command: ["python3", "-m", "megasinc"], files: read.items.map((i) => i.path),
                 name: "x", method: "audio" }).promise.then((res) => {
  // durações reais nos itens simulados
  for (const c of res.clips) projectItems.find((p) => p.getMediaPath() === c.path).duration = c.duration;
  const plan = Engine.buildTimelinePlan(res, read.items);
  plan.muteCameraAudio = true;
  assert.deepStrictEqual(plan.missing, []);
  const q = JSON.stringify(JSON.stringify(plan));
  const r = JSON.parse(vm.runInContext(`MegaSinc.applyTimeline(${q}, true)`, ctx));
  assert(r.ok, r.error);
  assert(seq.cloned, "cópia de segurança");
  assert.deepStrictEqual(Array.from(r.mismatches), [], "todos na trilha esperada");
  assert.notStrictEqual(stamp().stamp, st1.stamp, "assinatura muda quando a timeline muda");
  assert(r.compacted, "trilhas vazias removidas");
  assert.strictEqual(read.items.find((i) => i.name === "CAMA_0001.mov").ach, 4, "4 canais lidos");
  assert.deepStrictEqual(Array.from(r.failed), []);
  assert.strictEqual(collisions, 0, "nenhum clipe sobreposto na mesma trilha");

  const where = {};
  seq.videoTracksArr.forEach((tr, i) => tr.items.forEach((it) => { where[it.projectItem.name] = { kind: "V", i, t: it.start.seconds, it }; }));
  seq.audioTracksArr.forEach((tr, i) => tr.items.forEach((it) => {
    const n = it.projectItem.name;
    if (!where[n] || where[n].kind !== "V") where[n] = { kind: "A", i, t: it.start.seconds, it };
  }));
  const nCam = seq.videoTracksArr.length;
  assert.strictEqual(nCam, 2, "duas câmeras = V1 e V2 depois de remover as vazias");
  assert.strictEqual(where["CAMA_0001.mov"].i, 0);
  assert.strictEqual(where["CAMB_0001.mov"].i, 1);
  // áudio: CAMA em A1–A4, CAMB em A5–A8, gravador em A9
  const audioOf = (n) => seq.audioTracksArr.map((tr, i) => tr.items.some((it) => it.projectItem.name === n) ? i : -1).filter((i) => i >= 0);
  assert.deepStrictEqual(audioOf("CAMA_0001.mov"), [0, 1, 2, 3]);
  assert.deepStrictEqual(audioOf("CAMB_0001.mov"), [4, 5, 6, 7]);
  assert.deepStrictEqual(audioOf("REC_0001.wav"), [8]);
  assert.strictEqual(where["CAMA_0001.mov"].i, where["CAMA_0002.mov"].i, "clipes da mesma câmera na mesma trilha");
  assert.notStrictEqual(where["CAMA_0001.mov"].i, where["CAMB_0001.mov"].i);
  assert(where["REC_0001.wav"].kind === "A" && where["REC_0001.wav"].i >= nCam, "gravador depois das câmeras");
  const rel = where["CAMB_0001.mov"].t - where["REC_0001.wav"].t;
  assert(Math.abs(rel - 5.555) < 0.02, "CAMB a 5,555 s do gravador: " + rel);
  const camA2 = where["CAMA_0002.mov"].t - where["REC_0001.wav"].t;
  assert(Math.abs(camA2 - 80.123) < 0.02, "CAMA_0002 a 80,123 s: " + camA2);
  const outro = where["OUTRO_0001.wav"];
  assert(outro.it.name.startsWith("✖ NÃO SINCRONIZADO"), "não sincronizado marcado");
  assert(outro.t >= plan.unsyncedAt - 1e-6, "não sincronizado no fim");
  assert(seq.markers.list.length === 1 && /Não sincronizados/.test(seq.markers.list[0].name));
  for (let i = 0; i < 8; i++) {
    for (const it of seq.audioTracksArr[i].items) assert(it.disabled, "áudio da câmera silenciado");
  }
  for (const it of seq.audioTracksArr[8].items) assert(!it.disabled, "gravador ativo");
  assert.strictEqual(r.backupId, "s2", "cópia identificada");
  assert(/\(original\)$/.test(sequences[1].name), "cópia renomeada (original)");
  assert.strictEqual(sequences[1].bin, "Mega Sinc – originais", "cópia guardada na bin própria");
  assert.strictEqual(app.project.activeSequence, seq, "a sequência sincronizada voltou a ser a ativa");
  // rodar de novo com cópia: reaproveita a mesma "(original)", não cria outra
  const again = JSON.parse(vm.runInContext(`MegaSinc.applyTimeline(${q}, true)`, ctx));
  assert(again.ok && again.backupId === "s2" && seq.cloned === 1, "não acumula cópias");

  // ---- ajustes ao vivo: reaplica com ordem invertida, cores, áudio da câmera apagado e
  //      áudio do gravador cortado ao vídeo
  const devices = plan.devices.map((d) => d.name);
  assert.deepStrictEqual(devices.filter((n) => /CAM/.test(n)), ["CAMA", "CAMB"]);
  const plan2 = Engine.buildTimelinePlan(res, read.items, null,
    { order: ["CAMB", "CAMA"], colors: { CAMA: 5 } });
  plan2.cameraAudio = "deleted";
  plan2.trimAudio = true;
  const r2 = JSON.parse(vm.runInContext(`MegaSinc.applyTimeline(${JSON.stringify(JSON.stringify(plan2))}, false)`, ctx));
  assert(r2.ok, r2.error);
  const vOf = (n) => seq.videoTracksArr.findIndex((tr) => tr.items.some((it) => it.projectItem.name === n));
  assert.strictEqual(vOf("CAMB_0001.mov"), 0, "ordem trocada: CAMB em V1");
  assert.strictEqual(vOf("CAMA_0001.mov"), 1);
  assert.strictEqual(projectItems.find((p) => p.name === "CAMA_0001.mov").color, 5, "cor da CAMA");
  const camAudio = seq.audioTracksArr.flatMap((tr) => tr.items).filter((it) => /CAM/.test(it.projectItem.name));
  assert.strictEqual(camAudio.length, 0, "áudio das câmeras apagado");
  const recPieces = seq.audioTracksArr.flatMap((tr) => tr.items).filter((it) => /REC/.test(it.projectItem.name));
  assert(r2.trimmed >= 2, "pedaços sem vídeo removidos: " + r2.trimmed);
  const camStart = Math.min(...seq.videoTracksArr.flatMap((tr) => tr.items).filter((it) => !/OUTRO/.test(it.projectItem.name)).map((it) => it.start.seconds));
  assert(recPieces.every((it) => it.start.seconds >= camStart - 0.05), "gravador começa junto com o vídeo");
  // ---- só os canais 1 e 2 das câmeras: CAMA em A1–A2, CAMB em A3–A4, gravador em A5,
  //      com os nomes das trilhas acompanhando a compactação
  const plan3 = Engine.buildTimelinePlan(res, read.items, null, { cameraChannels: 2 });
  assert.strictEqual(plan3.cameraChannels, 2);
  const r3 = JSON.parse(vm.runInContext(`MegaSinc.applyTimeline(${JSON.stringify(JSON.stringify(plan3))}, false)`, ctx));
  assert(r3.ok, r3.error);
  assert(r3.channelsRemoved >= 4, "canais 3 e 4 removidos: " + r3.channelsRemoved);
  assert.deepStrictEqual(audioOf("CAMA_0001.mov"), [0, 1], "CAMA só em A1–A2");
  assert.deepStrictEqual(audioOf("CAMB_0001.mov"), [2, 3], "CAMB só em A3–A4");
  assert.deepStrictEqual(audioOf("REC_0001.wav"), [4], "gravador sobe para A5");
  assert.deepStrictEqual(seq.audioTracksArr.map((t) => t.name),
    ["CAMA", "CAMA · 2", "CAMB", "CAMB · 2", "REC", "OUTRO"], "nomes das trilhas");
  assert.strictEqual(seq.audioTracksArr.length, 6, "A1–A4 câmeras, A5 gravador, A6 não sincronizado");
  assert.strictEqual(collisions, 0);
  console.log("ok: só canais 1–2 das câmeras (A1–A2, A3–A4, gravador em A5)");
  // ---- Original / Sincronizada e multicâmera
  assert(JSON.parse(vm.runInContext('MegaSinc.openSequenceById("s2")', ctx)).ok && app.project.opened === "s2");
  const mc = JSON.parse(vm.runInContext('MegaSinc.createMulticam("s1", "Carnatal multicam")', ctx));
  assert(mc.ok && mc.enabled && app.project.opened === "s3", JSON.stringify(mc));
  assert.strictEqual(app.project.multicam.nestedOf, seq.projectItem, "sincronizada aninhada");
  console.log("ok: ajustes ao vivo (ordem, cor, áudio apagado, corte ao vídeo), original/sincronizada, multicâmera");
  console.log(`ok: ${r.placed} clipes em V1–V${nCam}; câmeras com 4 canais em A1–A4 e A5–A8, gravador em A9; ` +
              `CAMB a ${rel.toFixed(3)} s do gravador; OUTRO marcado no fim; cópia guardada`);
}).catch((e) => { console.error("FALHOU:", e); process.exit(1); });
