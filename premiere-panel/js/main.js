/* Mega Sinc — lógica do painel (roda no Chromium do CEP). */
(function () {
  "use strict";
  var Engine = window.MegaSincEngine;
  var $ = function (id) { return document.getElementById(id); };
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem("megasinc." + k); return v === null ? d : v; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem("megasinc." + k, v); } catch (e) { /* ignora */ } }
  };

  /* cores de rótulo do Premiere (índice → cor aproximada) */
  var LABELS = [
    ["Violeta", "#a17fde"], ["Íris", "#6f88db"], ["Caribe", "#1fbfa0"], ["Lavanda", "#d48cd6"],
    ["Cerúleo", "#22a7de"], ["Floresta", "#4f9a3a"], ["Rosa", "#e5507a"], ["Manga", "#ef8c34"],
    ["Roxo", "#8f4fc1"], ["Azul", "#2d5fd4"], ["Azul-petróleo", "#1d8a8a"], ["Magenta", "#c8358f"],
    ["Bege", "#c8a57a"], ["Verde", "#4cb848"], ["Marrom", "#8a5a2b"], ["Amarelo", "#e2d532"]
  ];
  var CAM_COLORS = [4, 6, 7, 8, 10, 11, 1, 3], REC_COLORS = [13, 5, 2, 12];

  var state = {
    engine: null, mode: "timeline", items: [], sequence: "", job: null, bgJob: null,
    prepared: {}, result: null, resultItems: [], opts: { order: [], colors: {} },
    plan: null, syncedId: "", backupId: "", lastFiles: [], applying: false
  };

  /* ---------------------------------------------------- ponte com o Premiere */
  function host(script) {
    return new Promise(function (resolve, reject) {
      if (!window.__adobe_cep__) { reject(new Error("Abra este painel dentro do Premiere Pro.")); return; }
      window.__adobe_cep__.evalScript(script, function (res) {
        if (res === "EvalScript error.") { reject(new Error("Erro no script do Premiere.")); return; }
        try { resolve(JSON.parse(res)); } catch (e) { reject(new Error(String(res))); }
      });
    });
  }
  function q(s) {
    return JSON.stringify(String(s)).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c];
    });
  }
  function show(view) {
    ["viewMain", "viewReport", "viewSettings"].forEach(function (v) {
      $(v).classList.toggle("hidden", v !== view);
    });
  }

  /* -------------------------------------------------------------- motor */
  function refreshEngine() {
    state.engine = Engine.findEngine(store.get("engine", ""));
    var el = $("engineStatus");
    if (state.engine) {
      el.className = "engine";
      el.textContent = state.engine[0];
      el.title = state.engine[0];
    } else {
      el.className = "engine missing";
      el.textContent = "✖ App Mega Sinc não encontrado";
      setBg("✖ Instale o app Mega Sinc ou indique onde ele está em ⚙ Configurações.", "missing");
    }
    updateButtons();
  }
  function locateEngine() {
    if (!window.cep || !window.cep.fs) { return; }
    var mac = navigator.platform.indexOf("Mac") === 0;
    var r = window.cep.fs.showOpenDialog(false, mac, "Onde está o Mega Sinc?",
      mac ? "/Applications" : "C:\\Program Files", mac ? [] : ["exe"]);
    if (r && r.data && r.data.length) { store.set("engine", r.data[0]); refreshEngine(); }
  }
  function updateButtons() {
    $("btnSync").disabled = !state.engine || !!state.job;
  }

  /* ------------------------------------------------------ modo e leitura */
  function setMode(mode) {
    state.mode = mode;
    store.set("mode", mode);
    document.body.className = "mode-" + mode;
    $("tabTimeline").classList.toggle("active", mode === "timeline");
    $("tabProject").classList.toggle("active", mode === "project");
    $("hint").textContent = mode === "timeline"
      ? "Jogue todos os clipes numa sequência, deixe-a aberta e clique."
      : "Selecione os clipes ou as bins no painel Projeto e clique.";
    state.items = [];
    setBg("", "");
  }

  function readSource() {
    var call = state.mode === "timeline" ? "MegaSinc.readTimeline()" : "MegaSinc.getSelection()";
    return host(call).then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      state.items = r.items;
      state.sequence = r.sequence || "";
      return r.items;
    });
  }

  function groupOf(it) { return state.mode === "timeline" ? it.track : (it.bin || "(raiz)"); }
  function useGroups(items) {
    if (state.mode !== "timeline") {
      var g = {};
      items.forEach(function (it) { g[groupOf(it)] = true; });
      return Object.keys(g).length > 1;
    }
    var v = {}, a = {};
    items.forEach(function (it) { (it.track.charAt(0) === "V" ? v : a)[it.track] = true; });
    return Object.keys(v).length > 1 || Object.keys(a).length > 1;
  }

  /* ------------------------------------------- análise em segundo plano */
  function setBg(text, cls) {
    var el = $("bgStatus");
    el.textContent = text;
    el.className = "bgstatus " + (cls || "");
    $("logoBars").classList.toggle("busy", cls === "busy" || !!state.job);
  }

  function readyText(n) { return "✔ " + n + " clipe(s) prontos — a sincronização vai ser rápida."; }

  /* Leve de propósito: a cada ciclo só pede ao Premiere uma assinatura barata (contagem
     de clipes por trilha). A timeline só é lida por inteiro quando a assinatura mudou e
     ficou parada por um ciclo (o usuário parou de mexer). */
  var bg = { pending: null, scanned: null, pos: null, quietAt: 0 };
  var PLAY_PAUSE_MS = 8000;      // depois do play/arrasto, espera isso antes de voltar a ouvir
  function resetBackground() { bg.pending = null; bg.scanned = null; }
  function backgroundTick() {
    if (store.get("auto", "1") !== "1" || state.job || !state.engine ||
        document.hidden || $("viewMain").classList.contains("hidden")) { return; }
    var call = state.mode === "timeline" ? "MegaSinc.timelineStamp()" : "MegaSinc.selectionStamp()";
    host(call).then(function (r) {
      if (!r.ok || state.job) { return; }
      // play ou agulha arrastada: pausa a escuta para não disputar disco/rede com o Premiere
      var pos = r.pos === undefined ? null : r.pos;
      if (pos !== null && pos >= 0 && bg.pos !== null && Math.abs(pos - bg.pos) > 0.01) {
        bg.quietAt = Date.now() + PLAY_PAUSE_MS;
        if (state.bgJob) {
          state.bgJob.cancel();
          state.bgJob = null;
          bg.scanned = null;               // retoma depois, do arquivo onde parou
          setBg("Pausado enquanto você reproduz a timeline…", "");
        }
      }
      bg.pos = pos;
      if (state.bgJob || Date.now() < bg.quietAt) { return; }
      var stamp = state.mode + ":" + r.stamp;
      if (stamp === bg.scanned) { return; }                       // nada mudou
      if (stamp !== bg.pending) { bg.pending = stamp; return; }   // mudou: espera estabilizar
      bg.scanned = stamp;
      scanAndPrepare();
    }, function () { /* sem projeto/sequência: tenta de novo depois */ });
  }
  function scanAndPrepare() {
    readSource().then(function (items) {
      if (state.job || state.bgJob) { return; }
      if (!items.length) {
        setBg(state.mode === "timeline" ? "Sequência aberta sem clipes." : "Nada selecionado no Projeto.", "");
        return;
      }
      var todo = items.map(function (it) { return it.path; })
        .filter(function (p) { return !state.prepared[p]; });
      if (!todo.length) { setBg(readyText(items.length), "ready"); return; }
      setBg("Ouvindo " + todo.length + " clipe(s) em segundo plano…", "busy");
      var job = state.bgJob = Engine.runPrepare(state.engine, todo, function (f, file) {
        if (file) { state.prepared[file] = true; }          // cada arquivo pronto fica guardado
        setBg("Ouvindo em segundo plano… " + Math.round(f * 100) + "%", "busy");
      });
      job.promise.then(function () {
        todo.forEach(function (p) { state.prepared[p] = true; });
        setBg(readyText(items.length), "ready");
      }, function () { bg.scanned = null; }).then(function () { if (state.bgJob === job) { state.bgJob = null; } });
    }, function () { bg.scanned = null; });
  }

  /* ------------------------------------------------------- sincronizar */
  function setProgress(f, msg) {
    var pct = Math.round((f || 0) * 100);
    $("bar").style.width = pct + "%";
    $("pct").textContent = pct + "%";
    if (msg) { $("progressMsg").textContent = msg; }
  }
  function showError(msg) {
    var e = $("errorBox");
    e.textContent = "✖ " + msg;
    e.classList.remove("hidden");
  }

  function planFor(result, items) {
    state.opts.closeGaps = $("gaps").value !== "real";
    var first = Engine.buildTimelinePlan(result, items, null, state.opts);
    var ci = 0, ri = 0;                       // cores padrão para aparelhos novos
    first.devices.forEach(function (d) {
      if (state.opts.colors[d.name] === undefined) {
        state.opts.colors[d.name] = d.video ? CAM_COLORS[ci++ % CAM_COLORS.length]
                                            : REC_COLORS[ri++ % REC_COLORS.length];
      }
    });
    var plan = Engine.buildTimelinePlan(result, items, null, state.opts);
    plan.cameraAudio = $("camAudio").value;
    plan.trimAudio = $("trimAudio").value === "1";
    plan.cameraChannels = +$("camChannels").value || 0;
    return plan;
  }

  function sync() {
    if (!state.engine || state.job) { return; }
    if (state.bgJob) { state.bgJob.cancel(); state.bgJob = null; }
    $("errorBox").classList.add("hidden");
    var t0 = Date.now();
    readSource().then(function (items) {
      if (!items.length) {
        throw new Error(state.mode === "timeline" ? "A sequência aberta não tem clipes."
          : "Selecione clipes ou bins no painel Projeto.");
      }
      var byGroup = useGroups(items);
      var files = items.map(function (it) {
        var g = groupOf(it);
        if (state.mode === "timeline") { g = "Trilha " + g; }
        return byGroup ? g + "\t" + it.path : it.path;
      });
      state.lastFiles = items.map(function (it) { return it.path; });
      state.resultItems = items;
      state.opts = { order: [], colors: {} };
      $("progressBox").classList.remove("hidden");
      setProgress(0, "Preparando…");
      state.job = Engine.runSync({
        command: state.engine, files: files,
        name: $("seqName").value || "Mega Sinc",
        method: store.get("method", "audio"),
        muteCameraAudio: $("camAudio").value !== "kept",
        includeUnsynced: state.mode === "project" && store.get("unsynced", "1") === "1",
        noClock: store.get("clock", "0") !== "1",
        onProgress: setProgress
      });
      setBg("Sincronizando…", "busy");
      updateButtons();
      return state.job.promise;
    }).then(function (res) {
      state.result = res;
      state.lastFiles.forEach(function (p) { state.prepared[p] = true; });
      if (state.mode === "timeline") {
        setProgress(1, "Reorganizando a sequência no Premiere…");
        state.plan = planFor(res, state.resultItems);
        return host("MegaSinc.applyTimeline(" + q(JSON.stringify(state.plan)) + "," +
          (store.get("backup", "1") === "1" ? "true" : "false") + ")").then(function (r) {
          if (!r.ok) { throw new Error(r.error); }
          state.syncedId = r.sequenceId || "";
          state.backupId = r.backupId || "";
          renderReport(res, r, (Date.now() - t0) / 1000);
        });
      }
      setProgress(1, "Criando a sequência no Premiere…");
      return host("MegaSinc.importSequence(" + q(res.xml) + "," + q($("seqName").value || "Mega Sinc") +
        "," + q("Mega Sinc") + ")").then(function (imp) {
        if (!imp.ok) { throw new Error(imp.error); }
        state.syncedId = imp.sequenceId || "";
        state.backupId = "";
        renderReport(res, imp, (Date.now() - t0) / 1000);
      });
    }).catch(function (e) {
      showError(e.message || String(e));
    }).then(function () {
      state.job = null;
      $("progressBox").classList.add("hidden");
      setBg("", "");
      updateButtons();
    });
  }

  /* ----------------------------------------------------------- relatório */
  function formatTime(sec) {
    if (sec === null || sec === undefined) { return "—"; }
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (h ? h + ":" : "") + (h ? String(m).padStart(2, "0") : m) + ":" + s.toFixed(2).padStart(5, "0");
  }

  function renderReport(res, imp, secs) {
    var bad = res.clips.filter(function (c) { return !c.synced; });
    var est = res.clips.filter(function (c) { return c.synced && c.estimated; });
    $("stSynced").textContent = res.synced;
    $("stTime").textContent = secs < 10 ? secs.toFixed(1) + "s" : Math.round(secs) + "s";
    $("stFailed").textContent = bad.length;
    $("stFailBox").classList.toggle("zero", !bad.length);
    var s = $("summary");
    var name = imp.sequence;
    if (bad.length) {
      s.className = "summary fail";
      s.textContent = "✖ " + bad.length + " clipe(s) não sincronizado(s) — " +
        (state.mode === "timeline" ? "estão no fim de “" + name + "”, com ✖" : "sequência “" + name + "”");
    } else {
      s.className = "summary ok";
      s.textContent = "✔ Tudo sincronizado em “" + name + "”" +
        (est.length ? " (" + est.length + " em blocos separados)" : "");
    }
    if (imp.mismatches && imp.mismatches.length) {
      s.className = "summary fail";
      s.textContent += " · ✖ " + imp.mismatches.length + " fora da trilha esperada: " +
        imp.mismatches.slice(0, 2).join("; ");
    }
    if (imp.failed && imp.failed.length) {
      s.className = "summary fail";
      s.textContent += " · ✖ " + imp.failed.length + " não puderam ser colocados";
    }
    if (imp.tracksOk === false) {
      s.className = "summary fail";
      s.textContent += " · O Premiere não deixou criar as trilhas que faltavam: adicione trilhas " +
        "vazias à sequência (botão direito no cabeçalho das trilhas › Adicionar trilhas) e " +
        "sincronize de novo.";
    }
    renderList(res);
    $("clipList").classList.toggle("hidden", !bad.length);
    $("lnkList").textContent = bad.length ? "esconder lista" : "mostrar lista";
    $("btnShowOriginal").disabled = !state.backupId;
    $("btnShowSynced").classList.add("active");
    $("btnShowOriginal").classList.remove("active");
    $("multicamMsg").classList.add("hidden");
    $("liveStatus").textContent = "";
    if (state.mode === "timeline") { renderDevices(); }
    show("viewReport");
  }

  function renderList(res) {
    var ul = $("clipList");
    ul.innerHTML = "";
    var bad = res.clips.filter(function (c) { return !c.synced; });
    bad.concat(res.clips.filter(function (c) { return c.synced; })).forEach(function (c) {
      var li = document.createElement("li");
      li.className = !c.synced ? "bad" : (c.estimated ? "est" : "ok");
      var blk = /^bloco \d+/.exec(c.message || "");
      var meta = !c.synced ? (c.message || c.status) :
        (c.track + " · " + formatTime(c.position) +
         (c.estimated ? (blk ? " · " + blk[0] + " (separado)" : " · pelo horário") : ""));
      li.innerHTML = "<span class='icon'>" + (!c.synced ? "✖" : (c.estimated ? "◩" : "✔")) +
        "</span><span class='name'>" + escapeHtml(c.name) + "</span><span class='meta'>" +
        escapeHtml(meta) + "</span>";
      li.title = c.path + (c.message ? "\n" + c.message : "");
      ul.appendChild(li);
    });
  }

  function trackLabel(d) {
    var deleted = $("camAudio").value === "deleted";
    var nch = +$("camChannels").value || 0;
    var kept = function (size) { return deleted ? 0 : (nch ? Math.min(nch, size) : size); };
    // posição depois de o Premiere remover as trilhas que ficaram vazias
    var a0 = 0;
    (state.plan.camBlocks || []).forEach(function (b) { if (b.start < d.atrack) { a0 += kept(b.size); } });
    if (!d.video) { a0 += d.atrack - state.plan.camAudioTracks; }
    var n = d.video ? kept(d.ach) : d.ach;
    var aud = "A" + (a0 + 1) + (n > 1 ? "–A" + (a0 + n) : "");
    if (d.video) {
      var vi = state.plan.devices.filter(function (x) { return x.video; }).indexOf(d);
      return "V" + (vi + 1) + (n ? " + " + aud : "");
    }
    return aud;
  }

  function renderDevices() {
    var ul = $("devList");
    ul.innerHTML = "";
    state.plan.devices.forEach(function (d) {
      var li = document.createElement("li");
      var color = state.opts.colors[d.name];
      li.innerHTML = "<span class='dot'></span>" +
        "<span class='dname'>" + (d.video ? "🎥 " : "🎙 ") + escapeHtml(d.name) +
        (d.synced ? "" : " <span style='color:#ff4d4d'>(só falhas)</span>") + "</span>" +
        "<span class='tracks'>" + trackLabel(d) + "</span>" +
        "<button class='up' title='Subir'>▲</button><button class='down' title='Descer'>▼</button>";
      var dot = li.querySelector(".dot");
      dot.style.background = color !== undefined ? LABELS[color][1] : "#555";
      dot.title = "Cor: " + (color !== undefined ? LABELS[color][0] : "—") + " (clique para trocar)";
      dot.addEventListener("click", function () {
        state.opts.colors[d.name] = ((color === undefined ? -1 : color) + 1) % LABELS.length;
        reapply();
      });
      li.querySelector(".up").addEventListener("click", function () { move(d, -1); });
      li.querySelector(".down").addEventListener("click", function () { move(d, +1); });
      ul.appendChild(li);
    });
  }

  function move(d, dir) {
    var same = state.plan.devices.filter(function (x) { return x.video === d.video; })
      .map(function (x) { return x.name; });
    var i = same.indexOf(d.name), j = i + dir;
    if (j < 0 || j >= same.length) { return; }
    same[i] = same[j];
    same[j] = d.name;
    var other = state.plan.devices.filter(function (x) { return x.video !== d.video; })
      .map(function (x) { return x.name; });
    state.opts.order = d.video ? same.concat(other) : other.concat(same);
    reapply();
  }

  /* reaplica o plano na sequência sincronizada (ajustes ao vivo) */
  function reapply() {
    if (state.applying || !state.result || state.mode !== "timeline") { return; }
    state.applying = true;
    $("liveStatus").textContent = "atualizando…";
    store.set("camAudio", $("camAudio").value);
    store.set("gaps", $("gaps").value);
    store.set("camChannels", $("camChannels").value);
    state.plan = planFor(state.result, state.resultItems);
    var open = state.syncedId ? host("MegaSinc.openSequenceById(" + q(state.syncedId) + ")") : Promise.resolve();
    open.then(function () {
      return host("MegaSinc.applyTimeline(" + q(JSON.stringify(state.plan)) + ",false)");
    }).then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      $("btnShowSynced").classList.add("active");
      $("btnShowOriginal").classList.remove("active");
      $("liveStatus").textContent = r.trimmed === null && state.plan.trimAudio
        ? "✖ corte ao vídeo não suportado nesta versão" : "✔ atualizado";
      renderDevices();
    }).catch(function (e) {
      $("liveStatus").textContent = "✖ " + (e.message || e);
    }).then(function () { state.applying = false; });
  }

  function showSequence(original) {
    var id = original ? state.backupId : state.syncedId;
    if (!id) { return; }
    host("MegaSinc.openSequenceById(" + q(id) + ")").then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      $("btnShowOriginal").classList.toggle("active", original);
      $("btnShowSynced").classList.toggle("active", !original);
    }).catch(function (e) { $("liveStatus").textContent = "✖ " + e.message; });
  }

  function createMulticam() {
    var msg = $("multicamMsg");
    msg.classList.remove("hidden");
    if (!state.syncedId) { msg.textContent = "Sincronize primeiro."; return; }
    msg.textContent = "Criando multicâmera…";
    host("MegaSinc.createMulticam(" + q(state.syncedId) + "," +
         q((state.sequence || "Mega Sinc") + " — multicâmera") + ")").then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      msg.textContent = r.enabled
        ? "✔ Multicâmera “" + r.sequence + "” criada e aberta. Abra o monitor multicâmera para cortar."
        : "✔ Sequência “" + r.sequence + "” criada e aberta. Falta 1 clique: botão direito no clipe › " +
          "Multicâmera › Ativar.";
    }).catch(function (e) { msg.textContent = "✖ " + (e.message || e); });
  }

  /* -------------------------------------------------------- configurações */
  function openSettings() {
    $("method").value = store.get("method", "audio");
    $("backup").checked = store.get("backup", "1") === "1";
    $("auto").checked = store.get("auto", "1") === "1";
    $("clock").checked = store.get("clock", "0") === "1";
    $("unsynced").checked = store.get("unsynced", "1") === "1";
    $("cacheSize").textContent = "…";
    if (state.engine) {
      Engine.cacheInfo(state.engine).then(function (r) {
        $("cacheSize").textContent = (r.bytes / 1e6).toFixed(1) + " MB";
      }, function () { $("cacheSize").textContent = "—"; });
    }
    show("viewSettings");
  }
  function closeSettings() {
    store.set("method", $("method").value);
    store.set("backup", $("backup").checked ? "1" : "0");
    store.set("auto", $("auto").checked ? "1" : "0");
    store.set("clock", $("clock").checked ? "1" : "0");
    store.set("unsynced", $("unsynced").checked ? "1" : "0");
    show("viewMain");
  }
  function clearCache() {
    if (!state.engine) { return; }
    $("cacheSize").textContent = "limpando…";
    Engine.cacheInfo(state.engine, true).then(function (r) {
      state.prepared = {};
      $("cacheSize").textContent = (r.bytes / 1e6).toFixed(1) + " MB";
    }, function (e) { $("cacheSize").textContent = "✖ " + e.message; });
  }

  /* ------------------------------------------------- aviso de versão nova */
  var UPDATE_EVERY = 6 * 3600 * 1000;          // consulta o GitHub no máximo a cada 6 h
  function showUpdate(info, manual) {
    var vs = $("verStatus");
    if (info.newer) {
      vs.className = "engine";
      vs.textContent = Engine.VERSION + " → " + info.latest + " disponível";
      var dismissed = store.get("updDismissed", "") === info.latest;
      $("updVer").textContent = info.latest;
      $("updateBar").classList.toggle("hidden", dismissed && !manual);
      $("btnUpdate").onclick = function () { Engine.openUrl(info.url); };
      $("btnUpdClose").onclick = function () {
        store.set("updDismissed", info.latest);
        $("updateBar").classList.add("hidden");
      };
    } else {
      vs.className = "engine";
      vs.textContent = Engine.VERSION + " (a mais recente)";
      $("updateBar").classList.add("hidden");
    }
  }
  function checkForUpdate(manual) {
    var vs = $("verStatus");
    var cached = null;
    try { cached = JSON.parse(store.get("updInfo", "null")); } catch (e) { cached = null; }
    var fresh = cached && Date.now() - (+store.get("updAt", "0")) < UPDATE_EVERY;
    if (cached && cached.latest) {             // recalcula: o painel pode ter sido atualizado
      cached.newer = Engine.compareVersions(cached.latest, Engine.VERSION) > 0;
    }
    if (fresh && !manual) { showUpdate(cached, false); return; }
    vs.textContent = Engine.VERSION + " — procurando…";
    Engine.checkUpdate(Engine.VERSION).then(function (info) {
      store.set("updInfo", JSON.stringify({ latest: info.latest, url: info.url }));
      store.set("updAt", String(Date.now()));
      showUpdate(info, manual);
    }, function () {
      if (cached && cached.latest && !manual) { showUpdate(cached, false); return; }
      vs.className = manual ? "engine missing" : "engine";
      vs.textContent = Engine.VERSION + (manual ? " — ✖ sem conexão com o GitHub" : "");
    });
  }

  /* ------------------------------------------------------------- início */
  document.addEventListener("DOMContentLoaded", function () {
    var d = new Date();
    $("seqName").value = "Mega Sinc " + d.toLocaleDateString("pt-BR") + " " +
      String(d.getHours()).padStart(2, "0") + "h" + String(d.getMinutes()).padStart(2, "0");
    $("camAudio").value = store.get("camAudio", "kept");
    $("gaps").value = store.get("gaps", "closed");
    $("camChannels").value = store.get("camChannels", "0");
    setMode(store.get("mode", "timeline"));
    refreshEngine();
    $("tabTimeline").addEventListener("click", function () { setMode("timeline"); show("viewMain"); });
    $("tabProject").addEventListener("click", function () { setMode("project"); show("viewMain"); });
    $("btnSync").addEventListener("click", sync);
    $("btnCancel").addEventListener("click", function () { if (state.job) { state.job.cancel(); } });
    $("btnSettings").addEventListener("click", openSettings);
    $("btnSettingsDone").addEventListener("click", closeSettings);
    $("btnClearCache").addEventListener("click", clearCache);
    $("btnLocate").addEventListener("click", locateEngine);
    $("btnCheckUpdate").addEventListener("click", function () { checkForUpdate(true); });
    $("verStatus").textContent = Engine.VERSION;
    setTimeout(function () { checkForUpdate(false); }, 1500);
    $("btnDone").addEventListener("click", function () { show("viewMain"); });
    $("lnkList").addEventListener("click", function (e) {
      e.preventDefault();
      var hidden = $("clipList").classList.toggle("hidden");
      $("lnkList").textContent = hidden ? "mostrar lista" : "esconder lista";
    });
    $("camAudio").addEventListener("change", reapply);
    $("trimAudio").addEventListener("change", reapply);
    $("gaps").addEventListener("change", reapply);
    $("camChannels").addEventListener("change", reapply);
    $("btnShowSynced").addEventListener("click", function () { showSequence(false); });
    $("btnShowOriginal").addEventListener("click", function () { showSequence(true); });
    $("btnMulticam").addEventListener("click", createMulticam);
    $("btnOpenApp").addEventListener("click", function () {
      if (state.engine && state.lastFiles.length) { Engine.openInApp(state.engine, state.lastFiles); }
    });
    setInterval(backgroundTick, 4000);
    setTimeout(backgroundTick, 800);
  });
})();
