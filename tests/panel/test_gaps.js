// Testa "Espaços vazios: Fechados" no plano de montagem (sem motor, sem Premiere).
// Uso: node tests/panel/test_gaps.js
const assert = require("assert");
const Engine = require("../../premiere-panel/js/engine.js");

// dois grupos que gravaram juntos, separados por 10 min sem ninguém gravando
const result = {
  tracks: [{ name: "CAM 01", is_video: true, lanes: 1 }, { name: "CAM 02", is_video: true, lanes: 1 }],
  timeline: [
    { path: "/a/1.mov", track: "CAM 01", lane: 0, start: 0, duration: 30, has_video: true },
    { path: "/b/1.mov", track: "CAM 02", lane: 0, start: 12.5, duration: 40, has_video: true },
    { path: "/a/2.mov", track: "CAM 01", lane: 0, start: 652.5, duration: 20, has_video: true },
    { path: "/b/2.mov", track: "CAM 02", lane: 0, start: 660, duration: 20, has_video: true },
    // grupo com espaço menor que o respiro: mantém o espaço real (0,5 s)
    { path: "/a/3.mov", track: "CAM 01", lane: 0, start: 680.5, duration: 5, has_video: true },
  ],
  clips: [{ path: "/a/x.mov", track: "CAM 01", synced: false, duration: 4, has_video: true }],
};
const items = ["/a/1.mov", "/b/1.mov", "/a/2.mov", "/b/2.mov", "/a/3.mov", "/a/x.mov"]
  .map((p, i) => ({ path: p, nodeId: "n" + i, name: p, ach: 4 }));
const at = (plan) => Object.fromEntries(plan.items.map((r) => [r.path, r.time]));

const real = at(Engine.buildTimelinePlan(result, items, 2, {}));
assert.strictEqual(real["/a/2.mov"], 652.5);
const plan = Engine.buildTimelinePlan(result, items, 2, { closeGaps: true });
const t = at(plan);
assert.strictEqual(t["/a/1.mov"], 0);
assert.strictEqual(t["/b/1.mov"], 12.5);                // dentro do grupo: sincronia igual
assert.strictEqual(t["/a/2.mov"], 52.5 + 2);            // encosta no grupo anterior + 2 s
assert.strictEqual(t["/b/2.mov"] - t["/a/2.mov"], 7.5);
assert.strictEqual(t["/a/3.mov"] - (t["/b/2.mov"] + 20), 0.5);
assert.strictEqual(plan.unsyncedAt, t["/a/3.mov"] + 5 + 2);   // não sincronizados logo depois
assert.strictEqual(t["/a/x.mov"], plan.unsyncedAt);
console.log("ok: espaços fechados (" + real["/a/3.mov"] + " s -> " + t["/a/3.mov"] + " s)");
