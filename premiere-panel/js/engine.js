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

  var VERSION = "1.8.4";                 // igual ao ExtensionBundleVersion do manifest
  var RELEASES_API = "https://api.github.com/repos/digowmarques-pixel/MEGA-SINC/releases/latest";
  var RELEASES_PAGE = "https://github.com/digowmarques-pixel/MEGA-SINC/releases/latest";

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
      // no Windows o motor é o megasinc-cli.exe; o MegaSinc.exe é a janela do app e não
      // conversa com o painel: se escolheram ele, usa o vizinho certo
      if (IS_WIN && /megasinc\.exe$/i.test(c)) {
        var sib = path.join(path.dirname(c), "megasinc-cli.exe");
        if (fs.existsSync(sib)) { c = sib; }
      }
      if (fs.existsSync(c)) { return [c]; }
    }
    var list = candidates();
    for (var i = 0; i < list.length; i++) {
      if (fs.existsSync(list[i])) { return [list[i]]; }
    }
    return null;
  }

  var tempCleaned = false;
  function tempDir() {
    var d = path.join(os.tmpdir(), "megasinc-panel");
    if (!fs.existsSync(d)) { fs.mkdirSync(d, { recursive: true }); }
    if (!tempCleaned) {                  // uma vez por sessão: apaga restos com mais de 1 dia
      tempCleaned = true;
      try {
        fs.readdirSync(d).forEach(function (f) {
          var fp = path.join(d, f);
          try { if (Date.now() - fs.statSync(fp).mtimeMs > 86400000) { fs.unlinkSync(fp); } } catch (e) { /* ignora */ }
        });
      } catch (e2) { /* ignora */ }
    }
    return d;
  }

  /* Encerra o motor E o que ele abriu (ffmpeg). No Windows, matar só o processo pai
     deixava o ffmpeg lendo a mídia sozinho. */
  function killTree(child) {
    if (!child || child.exitCode !== null) { return; }
    if (IS_WIN && child.pid) {
      try {
        var tk = childProcess.spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore" });
        tk.on("error", function () { try { child.kill(); } catch (e) { /* ignora */ } });
        return;
      } catch (e2) { /* cai no kill simples */ }
    }
    try { child.kill(); } catch (e3) { /* ignora */ }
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
      cancel: function () { cancelled = true; killTree(child); }
    };
  }

  /* Roda um subcomando do motor em modo --machine e devolve o evento "result". */
  function runMachine(command, args, onEvent) {
    var child = childProcess.spawn(command[0], command.slice(1).concat(args), { windowsHide: true });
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
          if (ev.type === "result") { result = ev; }
          else if (ev.type === "error") { engineError = ev.msg; }
          if (onEvent) { onEvent(ev); }
        });
      });
      child.stderr.on("data", function (chunk) { errTail = (errTail + chunk).slice(-4000); });
      child.on("error", function (e) { reject(new Error("Não foi possível iniciar o Mega Sinc: " + e.message)); });
      child.on("close", function (code) {
        if (cancelled) { reject(new Error("Cancelado.")); return; }
        if (result) { resolve(result); return; }
        var last = errTail.trim().split("\n").pop() || "";
        reject(new Error(engineError || last || ("O motor terminou com código " + code)));
      });
    });
    return { promise: promise,
             cancel: function () { cancelled = true; killTree(child); } };
  }

  /* Análise em segundo plano: prepara o áudio (cache) sem sincronizar. */
  function runPrepare(command, files, onProgress, speed) {
    var listFile = path.join(tempDir(), "preparar-" + Date.now() + ".txt");
    fs.writeFileSync(listFile, files.join("\n"), "utf8");
    var args = ["prepare", "--list", listFile, "--machine", "--background"];
    if (speed === "light" || speed === "fast") { args.push("--speed", speed); }   // normal é o padrão
    var job = runMachine(command, args, function (ev) {
      if (ev.type === "progress" && onProgress) { onProgress(ev.f, ev.file, ev); }
    });
    job.promise.then(cleanup, cleanup);
    function cleanup() { try { fs.unlinkSync(listFile); } catch (e) { /* ignora */ } }
    return job;
  }

  function cacheInfo(command, clear) {
    return runMachine(command, ["cache", "--machine"].concat(clear ? ["--clear"] : [])).promise;
  }

  /* Abre o app Mega Sinc com os arquivos (para ajustes manuais e player). */
  function openInApp(command, files) {
    var child;
    if (IS_MAC) {
      var app = command[0].replace(/\/Contents\/MacOS\/[^/]+$/, "");
      child = childProcess.spawn("open", ["-a", app, "--args"].concat(files),
        { detached: true, stdio: "ignore" });
    } else {
      var exe = command[0].replace(/megasinc-cli\.exe$/i, "MegaSinc.exe");
      child = childProcess.spawn(exe, files, { detached: true, stdio: "ignore", windowsHide: false });
    }
    child.on("error", function () { /* app não encontrado: nada a fazer */ });
    child.unref();
  }

  /* Versão do motor instalado ("1.8.0"); rejeita se não der para perguntar. */
  function engineVersion(command) {
    return new Promise(function (resolve, reject) {
      var out = "";
      var child = childProcess.spawn(command[0], command.slice(1).concat(["--version"]), { windowsHide: true });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", function (c) { out += c; });
      child.on("error", reject);
      child.on("close", function () {
        var m = /(\d+\.\d+(?:\.\d+)?)/.exec(out);
        if (m) { resolve(m[1]); } else { reject(new Error("versão do motor desconhecida")); }
      });
    });
  }

  /* Pede ao motor para atualizar o painel instalado (quando o app é mais novo). */
  function updatePanel(command) {
    return runMachine(command, ["install-panel", "--if-outdated", "--machine"]).promise;
  }

  var STILL_EXT = /\.(png|jpe?g|tiff?|psd|ai|eps|gif|bmp|tga|exr|dpx|webp|heic|svg|pdf)$/i;
  function isStill(p) { return STILL_EXT.test(String(p)); }

  function keyOf(p) { return String(p).replace(/\\/g, "/").toLowerCase(); }

  /*
   * Modo timeline: transforma o resultado do motor num plano de montagem.
   *   result  objeto "result" do motor (tracks, timeline, clips)
   *   items   clipes lidos da sequência: [{path, nodeId, name, ach}]
   *           (ach = trilhas de áudio que o clipe ocupa no Premiere, ex.: 4 canais = 4)
   * Cada câmera/gravador ganha um bloco de trilhas de áudio do tamanho do seu maior
   * clipe. O vídeo da câmera vai para V(início do bloco) — o Premiere põe o áudio na
   * trilha de mesmo número — e as trilhas de vídeo vazias são removidas no fim.
   * Não sincronizados vão para o fim, na trilha do seu aparelho, marcados.
   */
  function buildTimelinePlan(result, items, gap, opts) {
    gap = gap === undefined || gap === null ? 2 : gap;
    opts = opts || {};
    var info = {};
    items.forEach(function (it) { info[keyOf(it.path)] = it; });
    var cam = [], rec = [];
    (result.tracks || []).forEach(function (t) {
      for (var l = 0; l < t.lanes; l++) { (t.is_video ? cam : rec).push(t.name + "#" + l); }
    });
    var camSynced = cam.length, recSynced = rec.length;   // aparelhos com algo sincronizado
    function laneOf(track, lane, isVideo) {
      var key = track + "#" + lane, list = isVideo ? cam : rec;
      var i = list.indexOf(key);
      if (i < 0) { list.push(key); i = list.length - 1; }
      return i;
    }
    var raw = [];
    var end = 0;
    (result.timeline || []).forEach(function (t) {
      end = Math.max(end, t.start + t.duration);
      raw.push({ path: t.path, video: !!t.has_video, lane: laneOf(t.track, t.lane, t.has_video),
                 time: t.start, duration: t.duration, unsynced: false });
    });
    // Espaços vazios fechados: cada grupo de clipes que gravou junto (se sobrepõe no
    // tempo) é encostado no anterior com um respiro de `gap` segundos. A sincronia
    // dentro do grupo não muda; só some o tempo em que nenhum aparelho gravava.
    if (opts.closeGaps && raw.length) {
      var order = raw.slice().sort(function (x, y) { return x.time - y.time; });
      var curEnd = -Infinity, outEnd = 0, shift = 0;
      order.forEach(function (r) {
        var origEnd = r.time + r.duration;
        if (r.time > curEnd) {
          var newStart = curEnd === -Infinity ? 0 : outEnd + Math.min(gap, r.time - curEnd);
          shift = r.time - newStart;
        }
        curEnd = Math.max(curEnd, origEnd);
        r.time -= shift;
        outEnd = Math.max(outEnd, r.time + r.duration);
      });
      end = outEnd;
    }
    var unsyncedAt = end > 0 ? end + gap : 0;
    var cursor = unsyncedAt;
    var covered = {};
    raw.forEach(function (r) { covered[keyOf(r.path)] = true; });
    (result.clips || []).forEach(function (c) {
      if (c.synced) { return; }
      var it0 = info[keyOf(c.path)];
      var dur = c.duration || (it0 && it0.dur) || 1;
      covered[keyOf(c.path)] = true;
      raw.push({ path: c.path, video: !!c.has_video, lane: laneOf(c.track, 0, c.has_video),
                 time: cursor, duration: dur, unsynced: true,
                 message: c.message || c.status, name: c.name });
      cursor += dur + gap;
    });
    // Clipes da sequência que o motor não devolveu (não deveria acontecer): nunca somem.
    // Voltam no fim, marcados, na trilha "Fora da análise".
    items.forEach(function (it) {
      if (covered[keyOf(it.path)]) { return; }
      covered[keyOf(it.path)] = true;
      var isVideo = String(it.track || "V").charAt(0) === "V";
      var dur = it.dur || 5;
      raw.push({ path: it.path, video: isVideo, lane: laneOf("Fora da análise", 0, isVideo),
                 time: cursor, duration: dur, unsynced: true,
                 message: "o motor não analisou este arquivo", name: it.name });
      cursor += dur + gap;
    });
    // câmeras e gravadores em ordem de nome (CAM 01, CAM 02...), sub-faixas juntas
    function sortLanes(list, nSynced) {
      var cmp = function (x, y) {
        return x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" });
      };
      // primeiro os aparelhos com clipes sincronizados, depois os só com falhas;
      // a ordem escolhida pelo usuário no relatório (opts.order) tem prioridade
      var sorted = list.slice(0, nSynced).sort(cmp).concat(list.slice(nSynced).sort(cmp));
      if (opts.order && opts.order.length) {
        var pos = function (k) {
          var i = opts.order.indexOf(k.replace(/#\d+$/, ""));
          return i < 0 ? 1e6 + sorted.indexOf(k) : i * 100 + (+k.replace(/^.*#/, ""));
        };
        sorted.sort(function (x, y) { return pos(x) - pos(y); });
      }
      return list.map(function (k) { return sorted.indexOf(k); }).concat([sorted]);
    }
    var cm = sortLanes(cam, camSynced), rm = sortLanes(rec, recSynced);
    raw.forEach(function (r) { r.lane = (r.video ? cm : rm)[r.lane]; });
    cam = cm[cm.length - 1];
    rec = rm[rm.length - 1];
    // Tudo cai exatamente num quadro da sequência (arredondado: erro máximo de meio
    // quadro, igual ao XML). Sem isso os clipes podiam ficar "entre quadros".
    var fps = opts.fps > 0 ? opts.fps : 0;
    var snap = function (t) { return fps ? Math.round(t * fps) / fps : t; };
    var plan = { items: [], missing: [], unsyncedAt: snap(unsyncedAt), fps: fps };
    raw.forEach(function (r) {
      var it = info[keyOf(r.path)];
      if (!it) { plan.missing.push(r.path); return; }
      r.nodeId = it.nodeId;
      r.name = it.name || r.name || "";
      r.ach = it.ach === undefined ? 1 : it.ach;
      if (fps) { r.frame = Math.round(r.time * fps); r.time = r.frame / fps; }
      plan.items.push(r);
    });
    // tamanho do bloco de áudio de cada câmera/gravador
    function blocks(list, isVideo) {
      return list.map(function (key, lane) {
        var n = 0;
        plan.items.forEach(function (r) { if (r.video === isVideo && r.lane === lane) { n = Math.max(n, r.ach); } });
        return Math.max(1, n);
      });
    }
    var camBlocks = blocks(cam, true), recBlocks = blocks(rec, false);
    var camStart = [], recStart = [], a = 0;
    camBlocks.forEach(function (b) { camStart.push(a); a += b; });
    var camAudio = a;
    recBlocks.forEach(function (b) { recStart.push(a); a += b; });
    plan.items.forEach(function (r) {
      if (r.video) { r.kind = "video"; r.atrack = camStart[r.lane]; r.track = camStart[r.lane]; }
      else { r.kind = "audio"; r.atrack = recStart[r.lane]; r.track = r.atrack; }
    });
    function label(k) {
      return k.replace(/#0$/, "").replace(/#(\d+)$/, function (m, n) { return " (" + (+n + 1) + ")"; });
    }
    plan.videoTracks = camStart.length ? camStart[camStart.length - 1] + 1 : 0;
    plan.audioTracks = a;
    plan.camAudioTracks = camAudio;
    plan.camBlocks = camStart.map(function (st, i) { return { start: st, size: camBlocks[i] }; });
    plan.cameraChannels = opts.cameraChannels || 0;   // 0 = todos os canais
    plan.videoNames = cam.map(label);              // depois de remover as trilhas vazias
    plan.devices = cam.concat(rec).filter(function (k) { return /#0$/.test(k); })
      .map(function (k) {
        var video = cam.indexOf(k) >= 0, lane = (video ? cam : rec).indexOf(k);
        var its = plan.items.filter(function (r) { return r.video === video && r.lane === lane; });
        var ach = its.reduce(function (m, r) { return Math.max(m, r.ach); }, 0);
        return { name: label(k), video: video, lane: lane,
                 atrack: video ? camStart[lane] : recStart[lane], ach: Math.max(1, ach),
                 synced: its.some(function (r) { return !r.unsynced; }) };
      });
    if (opts.colors) {                     // {aparelho: índice de cor do Premiere}
      plan.colors = {};
      plan.items.forEach(function (r) {
        var dev = (r.video ? cam : rec)[r.lane];
        var c = opts.colors[label(dev.replace(/#\d+$/, "#0"))];
        if (c !== undefined && c !== null) { plan.colors[r.nodeId] = c; }
      });
    }
    // todas as trilhas do bloco ganham nome ("CAM 01", "CAM 01 · 2"...), para não
    // sobrar nome antigo quando o plano é reaplicado com outra arrumação
    plan.audioTrackNames = [];
    function nameBlock(k, start, size) {
      for (var c = 0; c < size; c++) { plan.audioTrackNames[start + c] = label(k) + (c ? " · " + (c + 1) : ""); }
    }
    cam.forEach(function (k, i) { nameBlock(k, camStart[i], camBlocks[i]); });
    rec.forEach(function (k, i) { nameBlock(k, recStart[i], recBlocks[i]); });
    return plan;
  }

  /* "1.10.0" > "1.9.2"; aceita "v1.7.1". Retorna -1, 0 ou 1. */
  function compareVersions(a, b) {
    var pa = String(a).replace(/^v/i, "").split("."), pb = String(b).replace(/^v/i, "").split(".");
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = parseInt(pa[i] || "0", 10) || 0, y = parseInt(pb[i] || "0", 10) || 0;
      if (x !== y) { return x > y ? 1 : -1; }
    }
    return 0;
  }

  /* Procura versão nova no GitHub. Resolve {latest, url, newer, notes}; rejeita sem rede. */
  function checkUpdate(current, apiUrl) {
    current = current || VERSION;
    apiUrl = apiUrl || RELEASES_API;
    var mod = nodeRequire(/^http:/.test(apiUrl) ? "http" : "https");
    return new Promise(function (resolve, reject) {
      var req = mod.get(apiUrl, {
        headers: { "User-Agent": "MegaSinc-Panel", "Accept": "application/vnd.github+json" },
        timeout: 8000
      }, function (res) {
        var body = "";
        res.setEncoding("utf8");
        res.on("data", function (c) { body += c; });
        res.on("end", function () {
          if (res.statusCode !== 200) { reject(new Error("GitHub respondeu " + res.statusCode)); return; }
          try {
            var j = JSON.parse(body), latest = String(j.tag_name || "").replace(/^v/i, "");
            if (!latest) { throw new Error("sem versão"); }
            resolve({ latest: latest, url: j.html_url || RELEASES_PAGE,
                      newer: compareVersions(latest, current) > 0,
                      notes: String(j.body || "") });
          } catch (e) { reject(e); }
        });
      });
      req.on("timeout", function () { req.destroy(new Error("tempo esgotado")); });
      req.on("error", reject);
    });
  }

  /* Abre um link no navegador padrão. */
  function openUrl(url) {
    if (typeof window !== "undefined" && window.cep && window.cep.util &&
        window.cep.util.openURLInDefaultBrowser) {
      window.cep.util.openURLInDefaultBrowser(url);
      return;
    }
    if (IS_MAC) { childProcess.spawn("open", [url], { detached: true }); }
    else if (IS_WIN) { childProcess.spawn("cmd", ["/c", "start", "", url], { detached: true, windowsHide: true }); }
    else { childProcess.spawn("xdg-open", [url], { detached: true }); }
  }

  var api = { findEngine: findEngine, runSync: runSync, openInApp: openInApp,
              candidates: candidates, buildTimelinePlan: buildTimelinePlan,
              runMachine: runMachine, runPrepare: runPrepare, cacheInfo: cacheInfo,
              keyOf: keyOf, killTree: killTree, engineVersion: engineVersion,
              updatePanel: updatePanel, isStill: isStill,
              VERSION: VERSION, RELEASES_PAGE: RELEASES_PAGE, compareVersions: compareVersions,
              checkUpdate: checkUpdate, openUrl: openUrl };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; }
  if (typeof window !== "undefined") { window.MegaSincEngine = api; }
  else { root.MegaSincEngine = api; }
})(this);
