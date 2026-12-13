/*
 * Mega Sinc — ponte entre o painel e o motor de sincronização (app Mega Sinc
 * instalado). Funciona dentro do Premiere (CEP com Node) e em Node puro (testes).
 */
(function (root) {
  "use strict";
  var nodeRequire = (typeof window !== "undefined" && window.cep_node)
    ? window.cep_node.require : require;
  var fs = nodeRequire("fs");
  var os = nodeRequire("os");
  var path = nodeRequire("path");
  var childProcess = nodeRequire("child_process");

  var IS_WIN = process.platform === "win32";
  var IS_MAC = process.platform === "darwin";

  /* Caminhos onde o app costuma estar instalado. */
  function candidates() {
    var list = [];
    if (IS_MAC) {
      list.push("/Applications/Mega Sinc.app/Contents/MacOS/MegaSinc");
      list.push(path.join(os.homedir(), "Applications/Mega Sinc.app/Contents/MacOS/MegaSinc"));
    } else if (IS_WIN) {
      var pf = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")];
      pf.forEach(function (d) {
        if (d) { list.push(path.join(d, "Mega Sinc", "megasinc-cli.exe")); }
      });
    }
    return list;
  }

  /* Resolve o comando do motor: caminho escolhido pelo usuário ou instalação padrão.
     Retorna [executável, ...argumentos iniciais] ou null. */
  function findEngine(custom) {
    if (custom) {
      var c = custom;
      if (IS_MAC && /\.app\/?$/.test(c)) { c = path.join(c, "Contents/MacOS/MegaSinc"); }
      if (IS_WIN && fs.existsSync(c) && fs.statSync(c).isDirectory()) {
        c = path.join(c, "megasinc-cli.exe");
      }
      if (fs.existsSync(c)) { return [c]; }
    }
    var list = candidates();
    for (var i = 0; i < list.length; i++) {
      if (fs.existsSync(list[i])) { return [list[i]]; }
    }
    return null;
  }

  function tempDir() {
    var d = path.join(os.tmpdir(), "megasinc-panel");
    if (!fs.existsSync(d)) { fs.mkdirSync(d, { recursive: true }); }
    return d;
  }

  /*
   * Roda a sincronização.
   *   opts.command  [exe, ...args]   (de findEngine)
   *   opts.files    caminhos de mídia
   *   opts.name     nome da sequência
   *   opts.method   "audio" | "hybrid" | "timecode"
   *   opts.muteCameraAudio, opts.includeUnsynced, opts.driftDir (opcional)
   *   opts.onProgress(f, msg), opts.onLog(msg)
   * Retorna { promise, cancel }. A promise resolve com o objeto "result" do motor.
   */
  function runSync(opts) {
    var dir = tempDir();
    var stamp = Date.now();
    var listFile = path.join(dir, "arquivos-" + stamp + ".txt");
    var xmlFile = path.join(dir, "sequencia-" + stamp + ".xml");
    fs.writeFileSync(listFile, opts.files.join("\n"), "utf8");
    var args = opts.command.slice(1).concat([
      "sync", "--list", listFile, "--machine", "--xml", xmlFile,
      "--name", opts.name || "Mega Sinc", "--method", opts.method || "audio"
    ]);
    if (opts.muteCameraAudio) { args.push("--mute-camera-audio"); }
    if (opts.includeUnsynced) { args.push("--include-unsynced"); }
    if (opts.driftDir) { args.push("--drift-fix", opts.driftDir); }
    if (opts.noClock) { args.push("--no-clock"); }

    var child = childProcess.spawn(opts.command[0], args, { windowsHide: true });
    var cancelled = false;
    var promise = new Promise(function (resolve, reject) {
      var buf = "", errTail = "", result = null, engineError = null;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", function (chunk) {
        buf += chunk;
        var lines = buf.split("\n");
        buf = lines.pop();
        lines.forEach(function (ln) {
          ln = ln.trim();
          if (!ln) { return; }
          var ev;
          try { ev = JSON.parse(ln); } catch (e) { return; }
          if (ev.type === "progress" && opts.onProgress) { opts.onProgress(ev.f, ev.msg); }
          else if (ev.type === "log" && opts.onLog) { opts.onLog(ev.msg); }
          else if (ev.type === "error") { engineError = ev.msg; }
          else if (ev.type === "result") { result = ev; }
        });
      });
      child.stderr.on("data", function (chunk) { errTail = (errTail + chunk).slice(-4000); });
      child.on("error", function (e) { reject(new Error("Não foi possível iniciar o Mega Sinc: " + e.message)); });
      child.on("close", function (code) {
        try { fs.unlinkSync(listFile); } catch (e) { /* ignora */ }
        if (cancelled) { reject(new Error("Cancelado.")); return; }
        if (result) { result.xml = xmlFile; resolve(result); return; }
        var last = errTail.trim().split("\n").pop() || "";
        reject(new Error(engineError || last || ("O motor terminou com código " + code)));
      });
    });
    return {
      promise: promise,
      cancel: function () { cancelled = true; try { child.kill(); } catch (e) { /* ignora */ } }
    };
  }

  /* Abre o app Mega Sinc com os arquivos (para ajustes manuais e player). */
  function openInApp(command, files) {
    if (IS_MAC) {
      var app = command[0].replace(/\/Contents\/MacOS\/[^/]+$/, "");
      childProcess.spawn("open", ["-a", app, "--args"].concat(files), { detached: true });
    } else {
      var exe = command[0].replace(/megasinc-cli\.exe$/i, "MegaSinc.exe");
      childProcess.spawn(exe, files, { detached: true, windowsHide: false });
    }
  }

  function keyOf(p) { return String(p).replace(/\\/g, "/").toLowerCase(); }

  /*
   * Modo timeline: transforma o resultado do motor num plano de montagem.
   *   result  objeto "result" do motor (tracks, timeline, clips)
   *   items   clipes lidos da sequência: [{path, nodeId, name}]
   * Câmeras ocupam V1..Vn e A1..An (o áudio vinculado vai para a trilha de mesmo
   * número); gravadores vêm depois, em A(n+1)... Não sincronizados vão para o fim,
   * na trilha do seu aparelho, marcados.
   */
  function buildTimelinePlan(result, items, gap) {
    gap = gap === undefined ? 2 : gap;
    var node = {}, name = {};
    items.forEach(function (it) { node[keyOf(it.path)] = it.nodeId; name[keyOf(it.path)] = it.name; });
    var cam = [], rec = [];
    (result.tracks || []).forEach(function (t) {
      for (var l = 0; l < t.lanes; l++) { (t.is_video ? cam : rec).push(t.name + "#" + l); }
    });
    function laneOf(track, lane, isVideo) {
      var key = track + "#" + lane, list = isVideo ? cam : rec;
      var i = list.indexOf(key);
      if (i < 0) { list.push(key); i = list.length - 1; }
      return i;
    }
    var plan = { items: [], missing: [] };
    var end = 0;
    (result.timeline || []).forEach(function (t) {
      end = Math.max(end, t.start + t.duration);
      plan.items.push({ path: t.path, nodeId: node[keyOf(t.path)], name: name[keyOf(t.path)] || "",
                        video: !!t.has_video, lane: laneOf(t.track, t.lane, t.has_video),
                        time: t.start, duration: t.duration, unsynced: false });
    });
    plan.unsyncedAt = end > 0 ? end + gap : 0;
    var cursor = plan.unsyncedAt;
    (result.clips || []).forEach(function (c) {
      if (c.synced) { return; }
      plan.items.push({ path: c.path, nodeId: node[keyOf(c.path)], name: c.name, video: !!c.has_video,
                        lane: laneOf(c.track, 0, c.has_video), time: cursor,
                        duration: c.duration || 1, unsynced: true, message: c.message || c.status });
      cursor += (c.duration || 1) + gap;
    });
    // índices finais das trilhas do Premiere
    plan.items.forEach(function (it) {
      if (it.video) { it.kind = "video"; it.track = it.lane; }
      else { it.kind = "audio"; it.track = cam.length + it.lane; }
    });
    plan.missing = plan.items.filter(function (it) { return !it.nodeId; }).map(function (it) { return it.path; });
    plan.items = plan.items.filter(function (it) { return !!it.nodeId; });
    plan.videoTracks = cam.length;
    plan.audioTracks = cam.length + rec.length;
    plan.videoNames = cam.map(function (k) { return k.replace(/#0$/, "").replace(/#(\d+)$/, function (m, n) { return " (" + (+n + 1) + ")"; }); });
    plan.audioNames = plan.videoNames.concat(rec.map(function (k) {
      return k.replace(/#0$/, "").replace(/#(\d+)$/, function (m, n) { return " (" + (+n + 1) + ")"; });
    }));
    return plan;
  }

  var api = { findEngine: findEngine, runSync: runSync, openInApp: openInApp,
              candidates: candidates, buildTimelinePlan: buildTimelinePlan };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; }
  if (typeof window !== "undefined") { window.MegaSincEngine = api; }
  else { root.MegaSincEngine = api; }
})(this);
