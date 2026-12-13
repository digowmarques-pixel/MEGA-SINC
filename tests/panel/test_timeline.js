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
  isSequence: () => false, isVideo: /\.mov$/i.test(p), duration: 60,
}));
function collection(arr) {
  const c = { get numItems() { return arr.length; }, get numTracks() { return arr.length; } };
  return new Proxy(c, { get: (t, k) => (typeof k === "string" && /^\d+$/.test(k) ? arr[+k] : t[k]) });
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
      const ti = { projectItem: pi, start: { seconds: time }, dur, name: pi.name, disabled: false };
      ti.remove = () => { tr.items.splice(tr.items.indexOf(ti), 1); return 0; };
      tr.items.push(ti);
    };
    place(track);
    if (kind === "V" && pi.isVideo) {           // áudio vinculado vai para a trilha de mesmo número
      const at = seqRef.audioTracks[seqRef.videoTracksArr.indexOf(track)];
      if (at) place(at);
    }
  };
  return track;
}
const seq = { name: "Carnatal", videoTracksArr: [], audioTracksArr: [], cloned: false, markers: [] };
seq.videoTracks = collection(seq.videoTracksArr);
seq.audioTracks = collection(seq.audioTracksArr);
seq.videoTracksArr.push(makeTrack("V", seq));
seq.audioTracksArr.push(makeTrack("A", seq));
seq.clone = () => { seq.cloned = true; return true; };
seq.markers = { list: [], createMarker(t) { const m = { t, setColorByIndex() {} }; this.list.push(m); return m; } };
// usuário jogou tudo em V1/A1, em ordem qualquer
let t = 0;
for (const pi of projectItems.slice().reverse()) {
  if (pi.isVideo) seq.videoTracksArr[0].overwriteClip(pi, t); else seq.audioTracksArr[0].overwriteClip(pi, t);
  t += 70;
}
collisions = 0;
const root = { type: 3, name: "root", children: collection(projectItems) };
const app = {
  version: "25.1", enableQE() {},
  project: { name: "Job", rootItem: root, activeSequence: seq },
};
const qe = { project: { getActiveSequence: () => ({
  addTracks(nv, av, na) {
    for (let i = 0; i < nv; i++) seq.videoTracksArr.push(makeTrack("V", seq));
    for (let i = 0; i < na; i++) seq.audioTracksArr.push(makeTrack("A", seq));
  },
}) } };
const ctx = vm.createContext({ app, qe });
vm.runInContext(fs.readFileSync(__dirname + "/../../premiere-panel/jsx/host.jsx", "utf8"), ctx);

// ----------------------------------------------------------- fluxo do painel
const read = JSON.parse(vm.runInContext("MegaSinc.readTimeline()", ctx));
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
  assert.deepStrictEqual(Array.from(r.failed), []);
  assert.strictEqual(collisions, 0, "nenhum clipe sobreposto na mesma trilha");

  const where = {};
  seq.videoTracksArr.forEach((tr, i) => tr.items.forEach((it) => { where[it.projectItem.name] = { kind: "V", i, t: it.start.seconds, it }; }));
  seq.audioTracksArr.forEach((tr, i) => tr.items.forEach((it) => {
    const n = it.projectItem.name;
    if (!where[n] || where[n].kind !== "V") where[n] = { kind: "A", i, t: it.start.seconds, it };
  }));
  const nCam = plan.videoTracks;
  assert.strictEqual(nCam, 2, "duas câmeras = V1 e V2");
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
  for (let i = 0; i < nCam; i++) {
    for (const it of seq.audioTracksArr[i].items) assert(it.disabled, "áudio da câmera silenciado");
  }
  for (const it of seq.audioTracksArr[nCam].items) assert(!it.disabled, "gravador ativo");
  console.log(`ok: ${r.placed} clipes colocados em V1–V${nCam} / A1–A${plan.audioTracks}; ` +
              `CAMB a ${rel.toFixed(3)} s do gravador; OUTRO marcado no fim; cópia guardada`);
}).catch((e) => { console.error("FALHOU:", e); process.exit(1); });
