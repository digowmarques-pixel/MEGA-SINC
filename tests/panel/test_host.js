// Testa premiere-panel/jsx/host.jsx (ExtendScript ES3) com um Premiere simulado.
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");
const src = fs.readFileSync(__dirname + "/../../premiere-panel/jsx/host.jsx", "utf8");

// ES3: nada de let/const/arrow/template/class no script do Premiere
for (const bad of [/\blet\s/, /\bconst\s/, /=>/, /`/, /\bclass\s/]) {
  assert(!bad.test(src), "sintaxe não-ES3 encontrada: " + bad);
}

function item(name, type, extra) { return Object.assign({ name, type, nodeId: name, children: { numItems: 0 } }, extra); }
function bin(name, kids) { const b = item(name, 2); b.children = Object.assign({ numItems: kids.length }, kids); return b; }
function clip(name, path) { return item(name, 1, { getMediaPath: () => path, isSequence: () => false }); }
const seqItem = item("Seq", 1, { getMediaPath: () => "", isSequence: () => true });

const camA = bin("CAM A", [clip("A1.mov", "/m/A1.mov"), clip("A2.mov", "/m/A2.mov")]);
const camB = bin("CAM B", [clip("B1.mov", "/m/B1.mov"), seqItem]);
const root = bin("root", [camA, camB]);
root.type = 3;
root.createBin = (n) => { const b = bin(n, []); root.children[root.children.numItems] = b; root.children.numItems++; return b; };
const sequences = [{ sequenceID: "s1", name: "Antiga" }];
const project = {
  name: "Job.prproj", path: "/p/Job.prproj", rootItem: root,
  sequences: { get numSequences() { return sequences.length; } },
  importFiles(paths, suppress, target) {
    this.lastImport = { paths, target: target.name };
    sequences.push({ sequenceID: "s2", name: "MegaSinc" });
    return true;
  },
  openSequence(id) { this.opened = id; },
};
Object.defineProperty(project.sequences, 0, { get: () => sequences[0] });
Object.defineProperty(project.sequences, 1, { get: () => sequences[1] });
const app = { version: "25.0.0", project, getCurrentProjectViewSelection: () => [camA, camB, clip("A1 dup", "/m/A1.mov")] };

const ctx = vm.createContext({ app });
vm.runInContext(src, ctx);
const ping = JSON.parse(vm.runInContext("MegaSinc.ping()", ctx));
assert(ping.ok && ping.project === "Job.prproj");
const sel = JSON.parse(vm.runInContext("MegaSinc.getSelection()", ctx));
assert(sel.ok);
assert.deepStrictEqual(sel.items.map((i) => [i.bin, i.path]),
  [["CAM A", "/m/A1.mov"], ["CAM A", "/m/A2.mov"], ["CAM B", "/m/B1.mov"]]);
const imp = JSON.parse(vm.runInContext('MegaSinc.importSequence("/tmp/x \\"q\\".xml", "Minha seq", "Mega Sinc")', ctx));
assert(imp.ok && imp.sequence === "Minha seq" && imp.bin === "Mega Sinc");
assert.strictEqual(project.opened, "s2");
assert.deepStrictEqual(Array.from(project.lastImport.paths), ['/tmp/x "q".xml']);
// serializador JSON com caracteres especiais
const j = vm.runInContext('MegaSinc.json({a:"çã\\n\\"x\\"\\\\", b:[1,true,null]})', ctx);
assert.deepStrictEqual(JSON.parse(j), { a: 'çã\n"x"\\', b: [1, true, null] });
console.log("ok: host.jsx (ping, seleção com bins e sem duplicatas, importar/abrir sequência, JSON)");
