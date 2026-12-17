// Fluxos da interface do painel (index.html + main.js) num Chromium de verdade, com o
// Premiere (evalScript) e o motor simulados. Precisa do Playwright; sem ele o teste é
// pulado (no GitHub Actions não há navegador).
// Uso: node tests/panel/test_ui.js
const assert = require("assert");
const path = require("path");

let chromium;
try { ({ chromium } = require("playwright")); } catch (e) {
  console.log("pulado: Playwright não instalado");
  process.exit(0);
}

const INDEX = "file://" + path.join(__dirname, "../../premiere-panel/index.html");

/* roda dentro da página, antes dos scripts do painel */
function bootstrap(cfg) {
  window.__cfg = cfg;
  window.__calls = [];
  const calls = window.__calls;
  window.process = { platform: "win32", env: {} };
  const stubs = {
    fs: { existsSync: () => false, mkdirSync() {}, readdirSync: () => [], writeFileSync() {}, unlinkSync() {},
          statSync: () => ({ isDirectory: () => false, mtimeMs: Date.now() }) },
    os: { tmpdir: () => "/tmp", homedir: () => "/home/x" },
    path: { join: (...a) => a.join("/"), dirname: (p) => String(p).replace(/[\\/][^\\/]*$/, "") },
    child_process: { spawn() { throw new Error("sem processos no teste"); } },
  };
  window.cep_node = { require: (n) => stubs[n] || {} };
  Object.keys(cfg.store || {}).forEach((k) => localStorage.setItem("megasinc." + k, cfg.store[k]));

  window.__adobe_cep__ = { evalScript(script, cb) {
    const name = /^MegaSinc\.(\w+)/.exec(script)[1];
    const entry = { host: name };
    let out = { ok: true }, delay = 5;
    if (name === "timelineStamp") { out = { ok: true, stamp: window.__cfg.stamp || "s1|V3,|A3,", pos: window.__cfg.pos || 0 }; }
    else if (name === "readTimeline") { out = Object.assign({ ok: true }, window.__cfg.timeline); }
    else if (name === "applyTimeline") {
      const m = /^MegaSinc\.applyTimeline\(([\s\S]*),(true|false),(true|false)\)$/.exec(script) ||
                /^MegaSinc\.applyTimeline\(([\s\S]*),(true|false)\)$/.exec(script);
      entry.plan = JSON.parse(JSON.parse(m[1]));
      entry.backup = m[2] === "true";
      entry.fresh = m[3] === "true";
      delay = window.__cfg.applyMs || 5;
      out = Object.assign({ ok: true, sequence: "Show", sequenceId: "s1", backup: entry.backup ? "Show (original)" : "",
                            backupId: entry.backup ? "s2" : "", placed: entry.plan.items.length, failed: [],
                            mismatches: [], tracksOk: true, compacted: true, trimmed: null, lost: 0,
                            named: true, appVersion: "25.1" }, window.__cfg.applyResult || {});
    } else if (name === "openSequenceById") { out = { ok: true, sequence: "Show" }; }
    else if (name === "importSequence") { out = { ok: true, sequence: "Mega Sinc", sequenceId: "s9" }; }
    else if (name === "getSelection") { out = { ok: true, items: window.__cfg.selection || [], selected: 1 }; }
    else if (name === "selectionStamp") { out = { ok: true, stamp: "sel1" }; }
    else if (name === "createSequenceFor") {
      entry.ids = JSON.parse(JSON.parse(/^MegaSinc\.createSequenceFor\(("(?:[^"\\]|\\.)*")/.exec(script)[1]));
      out = window.__cfg.createResult || { ok: true, sequence: "Mega Sinc", sequenceId: "s7", fps: 25 };
    }
    else { out = { ok: true, items: [], stamp: "" }; }
    calls.push(entry);
    setTimeout(() => cb(JSON.stringify(out)), delay);
  } };

  let real;
  Object.defineProperty(window, "MegaSincEngine", {
    configurable: true,
    get() { return real; },
    set(E) {
      real = E;
      E.findEngine = () => (window.__cfg.noEngine ? null : ["C:/Program Files/Mega Sinc/megasinc-cli.exe"]);
      E.engineVersion = () => Promise.resolve(window.__cfg.engineVersion || E.VERSION);
      E.updatePanel = () => { calls.push({ engine: "updatePanel" }); return Promise.resolve({ updated: true, panel: "9.9.9" }); };
      E.checkUpdate = () => Promise.resolve({ latest: E.VERSION, url: "x", newer: false });
      E.cacheInfo = () => Promise.resolve({ bytes: 0 });
      E.openUrl = (u) => { calls.push({ engine: "openUrl", url: u }); };
      E.runPrepare = function (cmd, files) {
        calls.push({ engine: "prepare", files: files.slice(), speed: arguments[3] });
        window.__prepProgress = arguments[2];         // o teste manda mais eventos do motor
        // o motor informa a leitura real de cada arquivo pronto
        setTimeout(() => arguments[2] && arguments[2](1 / files.length, files[0],
          { type: "progress", read_bytes: 59200000, read_seconds: 5.4, read_rate: 10962963, network: true }), 30);
        let reject;
        const promise = new Promise((res, rej) => {
          reject = rej;
          if (window.__cfg.prepareFails) { setTimeout(() => rej(new Error("erro do motor")), 20); }
          else { setTimeout(() => res({ prepared: files.length }), window.__cfg.prepareMs || 60000); }
        });
        return { promise, cancel() { calls.push({ engine: "prepareCancel" }); reject(new Error("Cancelado.")); } };
      };
      E.runSync = (opts) => {
        calls.push({ engine: "sync", files: opts.files.slice(), noClock: opts.noClock });
        return { promise: Promise.resolve(JSON.parse(JSON.stringify(window.__cfg.result))), cancel() {} };
      };
    },
  });
}

const A = "//srv/JOB/CAM A/A001.mov", B = "//srv/JOB/CAM B/B001.mov", R = "//srv/JOB/REC/R001.wav";
const timeline = {
  sequence: "Show", sequenceId: "s1", fps: 25, foreign: 0, foreignNames: [], pieces: 0, appVersion: "25.1",
  items: [{ name: "A001.mov", path: A, nodeId: "n1", track: "V1", ach: 4, dur: 30 },
          { name: "B001.mov", path: B, nodeId: "n2", track: "V1", ach: 4, dur: 40 },
          { name: "R001.wav", path: R, nodeId: "n3", track: "A5", ach: 1, dur: 50 }],
};
const mk = (p, track, start, duration, video) => ({ path: p, track, lane: 0, start, duration, has_video: video });
const result = {
  type: "result", version: "1.8.0", synced: 3, total: 3, unsynced: 0, errors: 0, warnings: [],
  tracks: [{ name: "CAM A", is_video: true, lanes: 1 }, { name: "CAM B", is_video: true, lanes: 1 },
           { name: "REC", is_video: false, lanes: 1 }],
  // o gravador só cobre a CAM A: a CAM B fica num grupo separado (dá para "fechar o espaço")
  timeline: [mk(A, "CAM A", 10.013, 30, true), mk(B, "CAM B", 100.027, 40, true), mk(R, "REC", 0, 50, false)],
  clips: [A, B, R].map((p, i) => ({ path: p, name: p.split("/").pop(), track: ["CAM A", "CAM B", "REC"][i],
    status: "sincronizado", message: "", synced: true, estimated: false, position: [10.013, 100.027, 0][i],
    duration: [30, 40, 50][i], has_video: i < 2, confidence: 30 })),
};
const none = JSON.parse(JSON.stringify(result));
none.synced = 0; none.timeline = [];
none.clips.forEach((c) => { c.synced = false; c.status = "não sincronizado"; c.message = "nenhuma correspondência encontrada"; });

(async () => {
  let browser;
  try { browser = await chromium.launch(); } catch (e) {
    console.log("pulado: não foi possível abrir o Chromium (" + String(e.message).split("\n")[0] + ")");
    return;
  }
  const open = async (cfg) => {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 760 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.addInitScript(bootstrap, cfg);
    await page.goto(INDEX);
    await page.waitForTimeout(150);
    return { page, ctx, errors, calls: (f) => page.evaluate((src) => window.__calls.filter(new Function("c", "return " + src)), f) };
  };
  const visible = (page, id) => page.evaluate((i) => !document.getElementById(i).classList.contains("hidden"), id);
  const text = (page, id) => page.evaluate((i) => document.getElementById(i).textContent, id);

  // ---- 1) itens que não são mídia + cópia desligada: a cópia é feita assim mesmo, com aviso
  {
    const tl = Object.assign({}, timeline, { foreign: 2, foreignNames: ["Título", "Camada de ajuste"], pieces: 1 });
    const t = await open({ timeline: tl, result, store: { backup: "0", auto: "0" } });
    await t.page.click("#btnSync");
    await t.page.waitForSelector("#viewReport:not(.hidden)");
    const ap = await t.calls("c.host === 'applyTimeline'");
    assert.strictEqual(ap.length, 1);
    assert.strictEqual(ap[0].backup, true, "cópia (original) obrigatória quando há itens que não voltam");
    assert.strictEqual(ap[0].fresh, true, "e é uma cópia nova, do estado de agora");
    assert.strictEqual(ap[0].plan.fps, 25);
    assert(ap[0].plan.items.every((i) => Number.isInteger(i.frame)), "posições em quadros inteiros");
    assert.strictEqual(ap[0].plan.items.find((i) => i.name === "A001.mov").frame, 250, "10,013 s -> quadro 250");
    const notes = await t.page.$$eval("#notes li", (ls) => ls.map((l) => l.textContent));
    assert.strictEqual(notes.length, 3, notes.join(" | "));
    assert(/2 item\(ns\)/.test(notes[0]) && /Show \(original\)/.test(notes[0]));
    assert(/^1 clipe\(s\) estavam cortados, repetidos/.test(notes[1]) && /mesmo com a opção desligada/.test(notes[2]));
    assert((await text(t.page, "summary")).startsWith("✔ Tudo sincronizado"));
    if (process.env.MEGASINC_SHOTS) { await t.page.screenshot({ path: process.env.MEGASINC_SHOTS + "/relatorio.png", fullPage: true }); }
    // ---- 2) dois ajustes seguidos: o segundo espera o primeiro terminar (antes era ignorado)
    await t.page.evaluate(() => { window.__cfg.applyMs = 250; });
    await t.page.selectOption("#camAudio", "muted");
    await t.page.selectOption("#gaps", "real");
    await t.page.waitForFunction(() => window.__calls.filter((c) => c.host === "applyTimeline").length === 3);
    await t.page.waitForFunction(() => document.getElementById("liveStatus").textContent === "✔ atualizado");
    const all = await t.calls("c.host === 'applyTimeline'");
    assert.strictEqual(all[1].backup, false);
    assert.strictEqual(all[2].plan.cameraAudio, "muted", "o último ajuste leva as duas mudanças");
    const tB = (pl) => pl.items.find((i) => i.name === "B001.mov").time;
    assert(Math.abs(tB(all[1].plan) - 52) < 0.021, "espaços fechados: CAM B encostada (52 s): " + tB(all[1].plan));
    assert(Math.abs(tB(all[2].plan) - 100.027) < 0.021, "tempo real: CAM B volta para os 100 s: " + tB(all[2].plan));
    assert.deepStrictEqual(t.errors, []);
    await t.ctx.close();
    console.log("ok: cópia obrigatória com avisos, quadros inteiros e fila de ajustes ao vivo");
  }

  // ---- 2b) clipe aparado (10 s na timeline, 30 s no arquivo) e avisos do Premiere
  {
    const tl = JSON.parse(JSON.stringify(timeline));
    tl.items[0].dur = 10;
    const t = await open({ timeline: tl, result, store: { auto: "0" },
                           applyResult: { marksCleared: 1, partial: ["B001.mov"], lost: 2 } });
    await t.page.click("#btnSync");
    await t.page.waitForSelector("#viewReport:not(.hidden)");
    const ap = await t.calls("c.host === 'applyTimeline'");
    assert(ap[0].backup && ap[0].fresh, "clipe aparado: cópia nova obrigatória");
    const notes = await t.page.$$eval("#notes li", (ls) => ls.map((l) => [l.className, l.textContent]));
    assert(notes.some((n) => n[0] === "bad" && /removeu 2 clipe/.test(n[1])), "trilha com clipes removida");
    assert(notes.some((n) => n[0] === "bad" && /entraram cortados/.test(n[1]) && /B001\.mov/.test(n[1])));
    assert(notes.some((n) => /^1 clipe\(s\) estavam cortados/.test(n[1])));
    assert(notes.some((n) => /marcas de entrada\/saída de 1 clipe/.test(n[1])));
    assert.deepStrictEqual(t.errors, []);
    await t.ctx.close();
    console.log("ok: clipe aparado detectado pela duração; avisos de marcas, cortes e trilhas");
  }

  // ---- 3) nada sincronizou: não mexe na sequência
  {
    const t = await open({ timeline, result: none, store: { auto: "0" } });
    await t.page.click("#btnSync");
    await t.page.waitForSelector("#errorBox:not(.hidden)");
    assert.strictEqual((await t.calls("c.host === 'applyTimeline'")).length, 0, "sequência intacta");
    const msg = await text(t.page, "errorBox");
    assert(/Nenhum clipe sincronizou/.test(msg) && /3× nenhuma correspondência encontrada/.test(msg), msg);
    assert(await visible(t.page, "viewMain"));
    assert.deepStrictEqual(t.errors, []);
    await t.ctx.close();
    console.log("ok: nada sincronizou -> aviso com o motivo e sequência intacta");
  }

  // ---- 3b) modo Projeto: sequência nova com os clipes do projeto, sem importar cópias
  {
    const selection = [{ name: "A001.mov", path: A, nodeId: "n1", bin: "CAM A", ach: 4 },
                       { name: "B001.mov", path: B, nodeId: "n2", bin: "CAM B", ach: -1 },
                       { name: "R001.wav", path: R, nodeId: "n3", bin: "REC", ach: 1 }];
    const res = JSON.parse(JSON.stringify(result));
    res.clips[1].audio_tracks = 4;                 // o Premiere não informou: usa o que o motor leu
    const t = await open({ selection, result: res, store: { auto: "0" } });
    await t.page.click("#tabProject");
    await t.page.click("#btnSync");
    await t.page.waitForSelector("#viewReport:not(.hidden)");
    assert.strictEqual((await t.calls("c.host === 'importSequence'")).length, 0, "nada é importado");
    const cr = await t.calls("c.host === 'createSequenceFor'");
    assert.strictEqual(cr.length, 1);
    assert.strictEqual(cr[0].ids[0], "n1", "a sequência nasce com as configurações da 1ª câmera");
    const ap = await t.calls("c.host === 'applyTimeline'");
    assert.strictEqual(ap.length, 1);
    assert.strictEqual(ap[0].backup, false, "sequência nova: não precisa de cópia (original)");
    const byId = {};
    ap[0].plan.items.forEach((r) => { byId[r.nodeId] = r; });
    assert.deepStrictEqual([byId.n1.ach, byId.n2.ach, byId.n3.ach], [4, 4, 1]);
    assert.strictEqual(byId.n2.atrack, 4, "o áudio da CAM B começa depois dos 4 canais da CAM A");
    assert.strictEqual(byId.n3.atrack, 8, "o gravador vem depois das duas câmeras");
    assert(await visible(t.page, "liveBox"), "ajustes ao vivo também no modo Projeto");
    await t.page.selectOption("#gaps", "real");
    await t.page.waitForFunction(() => window.__calls.filter((c) => c.host === "applyTimeline").length === 2);
    assert.deepStrictEqual(t.errors, []);
    await t.ctx.close();

    // Premiere sem a função: volta para o XML e avisa das cópias
    const f = await open({ selection, result: res, store: { auto: "0" },
                           createResult: { ok: false, unsupported: true, error: "sem suporte" } });
    await f.page.click("#tabProject");
    await f.page.click("#btnSync");
    await f.page.waitForSelector("#viewReport:not(.hidden)");
    assert.strictEqual((await f.calls("c.host === 'importSequence'")).length, 1);
    assert(/cópias dos clipes/.test(await text(f.page, "notes")), "avisa das cópias");
    assert(!(await visible(f.page, "liveBox")));
    assert.deepStrictEqual(f.errors, []);
    await f.ctx.close();
    console.log("ok: modo Projeto sem importar cópias (e aviso quando o Premiere não deixa)");
  }

  // ---- 4) app mais antigo que o painel: aviso e sem escuta em segundo plano
  {
    const t = await open({ timeline, result, engineVersion: "1.7.0" });
    await t.page.waitForSelector("#noticeBar:not(.hidden)");
    assert(/Atualize o app/.test(await text(t.page, "noticeText")));
    if (process.env.MEGASINC_SHOTS) { await t.page.screenshot({ path: process.env.MEGASINC_SHOTS + "/aviso.png", fullPage: true }); }
    await t.page.click("#btnNotice");
    assert.strictEqual((await t.calls("c.engine === 'openUrl'")).length, 1);
    await t.page.waitForTimeout(5200);
    assert.strictEqual((await t.calls("c.engine === 'prepare'")).length, 0, "sem escuta com o app antigo");
    await t.ctx.close();
    console.log("ok: app antigo -> aviso com link e sem escuta em segundo plano");
  }

  // ---- 5) app mais novo que o painel: o painel se atualiza e pede para reabrir o Premiere
  {
    const t = await open({ timeline, result, engineVersion: "9.9.9", store: { auto: "0" } });
    await t.page.waitForSelector("#noticeBar:not(.hidden)");
    assert.strictEqual((await t.calls("c.engine === 'updatePanel'")).length, 1);
    assert(/Painel atualizado para a versão 9\.9\.9/.test(await text(t.page, "noticeText")));
    await t.ctx.close();
    console.log("ok: app mais novo -> painel atualizado sozinho");
  }

  // ---- 6) escuta em segundo plano: proxy no lugar do original offline, pausa no play, recuo após falha
  {
    const tl = JSON.parse(JSON.stringify(timeline));
    tl.items[1].offline = true; tl.items[1].proxy = "D:/proxies/B001_Proxy.mp4";
    tl.items.push({ name: "LOGO.png", path: "//srv/JOB/LOGO.png", nodeId: "n9", track: "V2", ach: 0, dur: 5 });
    const t = await open({ timeline: tl, result });
    await t.page.waitForFunction(() => window.__calls.some((c) => c.engine === "prepare"), null, { timeout: 12000 });
    const prep = await t.calls("c.engine === 'prepare'");
    assert.deepStrictEqual(prep[0].files, [A, "D:/proxies/B001_Proxy.mp4", R], "proxy analisado; imagem fora");
    assert.strictEqual(prep[0].speed, "normal", "velocidade padrão da escuta");
    assert.strictEqual((await t.calls("c.host === 'readTimeline'")).length, 1, "timeline lida uma vez só");
    await t.page.waitForFunction(() => /lendo 11,0 MB\/s da rede/.test(document.getElementById("bgStatus").textContent));
    if (process.env.MEGASINC_SHOTS) { await t.page.screenshot({ path: process.env.MEGASINC_SHOTS + "/ouvindo.png", fullPage: true }); }
    // servidor no limite: o motor reduziu o ritmo sozinho e o painel explica
    await t.page.evaluate((b) => window.__prepProgress(2 / 3, b, { type: "progress", read_bytes: 3100000,
      read_seconds: 1, read_rate: 3100000, network: true, paced: true }), B);
    assert.strictEqual(await text(t.page, "bgStatus"),
      "Ouvindo em segundo plano… 67% · lendo 3,1 MB/s da rede (ritmo reduzido: o servidor está no limite)");
    if (process.env.MEGASINC_SHOTS) { await t.page.screenshot({ path: process.env.MEGASINC_SHOTS + "/ritmo.png", fullPage: true }); }
    // servidor lento com saltos: o motor passou a ler o arquivo inteiro em sequência
    await t.page.evaluate((r) => window.__prepProgress(1, r, { type: "progress", read_bytes: 409000000,
      read_seconds: 4.6, read_rate: 88400000, network: true, sequential: true }), R);
    assert.strictEqual(await text(t.page, "bgStatus"),
      "Ouvindo em segundo plano… 100% · lendo 88,4 MB/s da rede (arquivo inteiro, em sequência)");
    await t.page.evaluate(() => { window.__cfg.pos = 12.5; });          // usuário deu play
    await t.page.waitForFunction(() => window.__calls.some((c) => c.engine === "prepareCancel"), null, { timeout: 9000 });
    assert(/Pausado/.test(await text(t.page, "bgStatus")));
    await t.ctx.close();

    const v = await open({ timeline, result, store: { bgSpeed: "fast" } });
    await v.page.waitForFunction(() => window.__calls.some((c) => c.engine === "prepare"), null, { timeout: 12000 });
    assert.strictEqual((await v.calls("c.engine === 'prepare'"))[0].speed, "fast", "velocidade das configurações");
    await v.page.click("#btnSettings");
    assert.strictEqual(await v.page.inputValue("#bgSpeed"), "fast");
    if (process.env.MEGASINC_SHOTS) { await v.page.screenshot({ path: process.env.MEGASINC_SHOTS + "/config.png", fullPage: true }); }
    await v.page.selectOption("#bgSpeed", "light");
    await v.page.click("#btnSettingsDone");
    await v.page.waitForFunction(() => window.__calls.filter((c) => c.engine === "prepare").length === 2, null, { timeout: 15000 });
    const again = await v.calls("c.engine === 'prepare'");
    assert.strictEqual(again[1].speed, "light", "trocar a velocidade recomeça a escuta com o novo limite");
    assert.strictEqual((await v.calls("c.engine === 'prepareCancel'")).length, 1);
    assert.deepStrictEqual(v.errors, []);
    await v.ctx.close();

    const f = await open({ timeline, result, prepareFails: true });
    await f.page.waitForFunction(() => window.__calls.some((c) => c.engine === "prepare"), null, { timeout: 12000 });
    await f.page.waitForTimeout(9000);
    assert.strictEqual((await f.calls("c.engine === 'prepare'")).length, 1, "falha do motor: não fica insistindo");
    assert.deepStrictEqual(f.errors, []);
    await f.ctx.close();
    console.log("ok: escuta em segundo plano (proxy, leitura real, velocidade, pausa no play, sem insistir após falha)");
  }

  await browser.close();
})().catch((e) => { console.error("FALHOU:", e); process.exit(1); });
