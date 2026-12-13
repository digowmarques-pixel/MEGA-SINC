// Testa a ponte do painel (premiere-panel/js/engine.js) chamando o motor real.
// Uso: node tests/panel/test_engine.js <pasta_com_midia>
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Engine = require("../../premiere-panel/js/engine.js");

const media = process.argv[2];
const files = [];
for (const sub of ["recorder", "camA", "camB"]) {
  for (const f of fs.readdirSync(path.join(media, sub)).sort()) {
    // força faixas pelo formato "FAIXA<tab>caminho" (como as bins do Premiere)
    files.push(`${sub === "recorder" ? "Gravador" : sub}\t${path.join(media, sub, f)}`);
  }
}
let progressEvents = 0, lastF = 0;
const job = Engine.runSync({
  command: ["python3", "-m", "megasinc"],
  files, name: "Teste painel", method: "audio", muteCameraAudio: true,
  includeUnsynced: true,
  onProgress: (f) => { progressEvents++; assert(f >= lastF - 1e-9); lastF = f; },
});
job.promise.then((res) => {
  assert.strictEqual(res.type, "result");
  assert.strictEqual(res.total, 5);
  assert.strictEqual(res.synced, 5);
  const tracks = new Set(res.clips.map((c) => c.track));
  assert.deepStrictEqual([...tracks].sort(), ["Gravador", "camA", "camB"]);
  assert(fs.existsSync(res.xml), "XML gerado");
  const xml = fs.readFileSync(res.xml, "utf8");
  assert(xml.includes("<name>Teste painel</name>"));
  assert(progressEvents > 5, "recebeu progresso");
  const camb = res.clips.find((c) => c.name.startsWith("CAMB"));
  assert(Math.abs(camb.position - 5.55) < 0.01, "posição da CAMB");
  console.log(`ok: ${res.synced}/${res.total} sincronizados, ${progressEvents} eventos de progresso, XML ${res.xml}`);
  // cancelamento
  const j2 = Engine.runSync({ command: ["python3", "-m", "megasinc"], files, name: "x" });
  setTimeout(() => j2.cancel(), 150);
  return j2.promise.then(() => { throw new Error("deveria cancelar"); },
                         (e) => { assert.strictEqual(e.message, "Cancelado."); console.log("ok: cancelamento"); });
}).catch((e) => { console.error("FALHOU:", e); process.exit(1); });
