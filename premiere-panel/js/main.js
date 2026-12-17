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
    plan: null, syncedId: "", backupId: "", lastFiles: [], applying: false,
    pendingReapply: false, seqInfo: {}, runInfo: {}, engineVer: "", engineOld: false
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
    checkEngine();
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
    var timeline = state.mode === "timeline";
    var call = timeline ? "MegaSinc.readTimeline()" : "MegaSinc.getSelection()";
    return host(call).then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      var items = r.items || [];
      var info = { fps: r.fps || 0, foreign: r.foreign || 0, foreignNames: r.foreignNames || [],
                   pieces: r.pieces || 0, appVersion: r.appVersion || "", proxies: 0, offline: 0 };
      if (timeline) {
        var kept = [];
        items.forEach(function (it) {
          // imagem parada não tem áudio para sincronizar: conta como "não é mídia"
          if (Engine.isStill(it.path)) { info.foreign++; return; }
          // original offline com proxy anexado: o áudio é analisado pelo proxy
          if (it.offline && it.proxy) { it.original = it.path; it.path = it.proxy; info.proxies++; }
          else if (it.offline) { info.offline++; }
          kept.push(it);
        });
        items = kept;
      }
      state.items = items;
      state.sequence = r.sequence || "";
      state.seqInfo = info;
      return items;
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
  var bg = { pending: null, scanned: null, pos: null, quietAt: 0, retryAt: 0 };
  var BG_RETRY_MS = 5 * 60 * 1000;   // depois de uma falha, só tenta de novo em 5 min
  function isPrepared(p) { return !!state.prepared[Engine.keyOf(p)]; }
  function markPrepared(p) { state.prepared[Engine.keyOf(p)] = true; }
  var PLAY_PAUSE_MS = 8000;      // depois do play/arrasto, espera isso antes de voltar a ouvir
  function resetBackground() { bg.pending = null; bg.scanned = null; }
  function backgroundTick() {
    if (store.get("auto", "1") !== "1" || state.job || !state.engine || state.engineOld ||
        document.hidden || $("viewMain").classList.contains("hidden")) { return; }
    if (Date.now() < bg.retryAt) { return; }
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
        .filter(function (p) { return !isPrepared(p); });
      if (!todo.length) { setBg(readyText(items.length), "ready"); return; }
      setBg("Ouvindo " + todo.length + " clipe(s) em segundo plano…", "busy");
      var reading = "";
      var job = state.bgJob = Engine.runPrepare(state.engine, todo, function (f, file, ev) {
        if (file) { markPrepared(file); }                   // cada arquivo pronto fica guardado
        // leitura real dos últimos arquivos, medida pelo motor (bytes por segundo)
        if (ev && ev.read_rate > 0) {
          reading = " · lendo " + (ev.read_rate / 1e6).toFixed(1).replace(".", ",") +
            " MB/s" + (ev.network ? " da rede" : "") +
            // o servidor/disco não acompanhava o limite: o motor reduziu o ritmo sozinho
            (ev.sequential ? " (arquivo inteiro, em sequência)" : "") +
            (ev.paced ? " (ritmo reduzido: " + (ev.network ? "o servidor" : "o disco") + " está no limite)" : "");
        }
        setBg("Ouvindo em segundo plano… " + Math.round(f * 100) + "%" + reading, "busy");
      }, store.get("bgSpeed", "normal"));
      job.promise.then(function () {
        todo.forEach(markPrepared);
        setBg(readyText(items.length), "ready");
      }, function (e) {
        bg.scanned = null;
        if (!e || e.message !== "Cancelado.") {         // falha de verdade: não fica insistindo
          bg.retryAt = Date.now() + BG_RETRY_MS;
          if (state.bgJob === job) { setBg("", ""); }
        }
      }).then(function () { if (state.bgJob === job) { state.bgJob = null; } });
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

  function savedColors() {
    try { return JSON.parse(store.get("colors", "{}")) || {}; } catch (e) { return {}; }
  }
  function rememberColor(name, color) {
    var c = savedColors();
    c[name] = color;
    store.set("colors", JSON.stringify(c));
  }

  function planFor(result, items) {
    state.opts.closeGaps = $("gaps").value !== "real";
    state.opts.fps = state.runInfo.fps || 0;       // posições exatas nos quadros da sequência
    var first = Engine.buildTimelinePlan(result, items, null, state.opts);
    var ci = 0, ri = 0, saved = savedColors();     // cor lembrada do aparelho, senão a padrão
    first.devices.forEach(function (d) {
      if (state.opts.colors[d.name] === undefined) {
        var def = d.video ? CAM_COLORS[ci++ % CAM_COLORS.length] : REC_COLORS[ri++ % REC_COLORS.length];
        var mine = saved[d.name];
        state.opts.colors[d.name] = (typeof mine === "number" && mine >= 0 && mine < LABELS.length) ? mine : def;
      }
    });
    var plan = Engine.buildTimelinePlan(result, items, null, state.opts);
    plan.cameraAudio = $("camAudio").value;
    plan.trimAudio = $("trimAudio").value === "1";
    plan.cameraChannels = +$("camChannels").value || 0;
    // modo Projeto com a opção desligada: os não sincronizados ficam fora da sequência nova
    if (state.mode === "project" && store.get("unsynced", "1") !== "1") {
      plan.items = plan.items.filter(function (r) { return !r.unsynced; });
    }
    return plan;
  }

  /* Nada sincronizou: explica o motivo mais comum em vez de bagunçar a sequência. */
  function nothingSynced(res) {
    var counts = {}, order = [];
    (res.clips || []).forEach(function (c) {
      var m = c.message || c.status || "sem motivo informado";
      if (!counts[m]) { counts[m] = 0; order.push(m); }
      counts[m]++;
    });
    order.sort(function (a, b) { return counts[b] - counts[a]; });
    return "Nenhum clipe sincronizou, então nada foi alterado no Premiere. Motivo: " +
      order.slice(0, 3).map(function (m) { return counts[m] + "× " + m; }).join("; ") + ".";
  }

  function sync() {
    if (!state.engine || state.job) { return; }
    if (state.bgJob) { state.bgJob.cancel(); state.bgJob = null; }
    $("errorBox").classList.add("hidden");
    var t0 = Date.now();
    state.planned = false;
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
      state.runInfo = JSON.parse(JSON.stringify(state.seqInfo || {}));
      state.runSeq = state.seqInfo || {};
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
      state.lastFiles.forEach(markPrepared);
      // nada sincronizou: avisa e não mexe em nada (nem reorganiza nem cria sequência)
      if (!res.synced) { state.result = null; throw new Error(nothingSynced(res)); }
      state.result = res;
      if (state.mode === "timeline") {
        setProgress(1, "Reorganizando a sequência no Premiere…");
        state.plan = planFor(res, state.resultItems);
        // Clipes aparados ou com velocidade alterada: duração na timeline diferente da
        // duração real do arquivo (cada arquivo volta inteiro, na velocidade normal).
        var realDur = {}, changed = 0;
        (res.clips || []).forEach(function (c) { realDur[Engine.keyOf(c.path)] = c.duration || 0; });
        state.resultItems.forEach(function (it) {
          var d = realDur[Engine.keyOf(it.path)];
          // folga de 1 s / 5%: diferenças pequenas entre o Premiere e o ffprobe não contam
          if (d > 0 && it.dur > 0 && Math.abs(it.dur - d) > Math.max(1, d * 0.05)) { changed++; }
        });
        state.runInfo.pieces = (state.runSeq.pieces || 0) + changed;
        // Itens que o painel não consegue recolocar (títulos, gráficos, clipes cortados):
        // a cópia "(original)" é feita mesmo com a opção desligada — e é uma cópia nova,
        // do estado de agora —, para nada se perder.
        var wantBackup = store.get("backup", "1") === "1";
        var mustBackup = (state.runInfo.foreign || 0) > 0 || (state.runInfo.pieces || 0) > 0;
        state.runInfo.forcedBackup = mustBackup && !wantBackup;
        return host("MegaSinc.applyTimeline(" + q(JSON.stringify(state.plan)) + "," +
          ((wantBackup || mustBackup) ? "true" : "false") + "," + (mustBackup ? "true" : "false") +
          ")").then(function (r) {
          if (!r.ok) { throw new Error(r.error); }
          state.planned = true;
          state.syncedId = r.sequenceId || "";
          state.backupId = r.backupId || "";
          renderReport(res, r, (Date.now() - t0) / 1000);
        });
      }
      // Modo Projeto: sequência nova com os clipes que JÁ estão no projeto (nada é
      // importado: importar o XML criava cópias de todos os arquivos no projeto).
      setProgress(1, "Criando a sequência no Premiere…");
      var seqName = $("seqName").value || "Mega Sinc";
      var known = {};
      (res.clips || []).forEach(function (c) { known[Engine.keyOf(c.path)] = c; });
      state.resultItems.forEach(function (it) {
        // trilhas de áudio que o clipe ocupa: o Premiere informa; senão, o padrão do arquivo
        if (!(it.ach >= 0)) {
          var c = known[Engine.keyOf(it.path)];
          it.ach = c && c.audio_tracks !== undefined ? c.audio_tracks : 1;
        }
      });
      // a sequência nasce com as configurações do 1º clipe de câmera sincronizado
      var firstIds = [], seen = {};
      (res.timeline || []).filter(function (t) { return t.has_video; })
        .concat(res.timeline || []).forEach(function (t) {
          var it = state.resultItems.filter(function (x) { return Engine.keyOf(x.path) === Engine.keyOf(t.path); })[0];
          if (it && !seen[it.nodeId]) { seen[it.nodeId] = true; firstIds.push(it.nodeId); }
        });
      return host("MegaSinc.createSequenceFor(" + q(JSON.stringify(firstIds)) + "," + q(seqName) +
        "," + q("Mega Sinc") + ")").then(function (cr) {
        if (!cr.ok && cr.unsupported) {
          // Premiere sem a função: jeito antigo (o XML cria cópias dos clipes no projeto)
          return host("MegaSinc.importSequence(" + q(res.xml) + "," + q(seqName) +
            "," + q("Mega Sinc") + ")").then(function (imp) {
            if (!imp.ok) { throw new Error(imp.error); }
            state.syncedId = imp.sequenceId || "";
            state.backupId = "";
            state.planned = false;
            imp.importedCopies = true;
            renderReport(res, imp, (Date.now() - t0) / 1000);
          });
        }
        if (!cr.ok) { throw new Error(cr.error); }
        state.runInfo.fps = cr.fps || 0;
        state.plan = planFor(res, state.resultItems);
        return host("MegaSinc.applyTimeline(" + q(JSON.stringify(state.plan)) + ",false,false)").then(function (r) {
          if (!r.ok) { throw new Error(r.error); }
          state.syncedId = r.sequenceId || cr.sequenceId || "";
          state.backupId = "";
          state.planned = true;
          renderReport(res, r, (Date.now() - t0) / 1000);
        });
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
        (state.planned ? "estão no fim de “" + name + "”, com ✖" : "sequência “" + name + "”");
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
    renderNotes(imp);
    renderList(res);
    $("clipList").classList.toggle("hidden", !bad.length);
    $("lnkList").textContent = bad.length ? "esconder lista" : "mostrar lista";
    $("btnShowOriginal").disabled = !state.backupId;
    $("btnShowSynced").classList.add("active");
    $("btnShowOriginal").classList.remove("active");
    $("multicamMsg").classList.add("hidden");
    $("liveStatus").textContent = "";
    $("liveBox").classList.toggle("hidden", !state.planned);    // ajustes ao vivo: sequência montada pelo painel
    if (state.planned) { renderDevices(); }
    show("viewReport");
  }

  /* Avisos do que mudou além da sincronia (nada some sem o usuário saber). */
  function renderNotes(imp) {
    var info = state.mode === "timeline" ? (state.runInfo || {}) : {};
    var notes = [];
    var orig = imp.backup ? "“" + imp.backup + "”" : "a cópia (original)";
    if (imp.importedCopies) {
      notes.push(["bad", "Este Premiere não deixou o painel montar a sequência com os clipes do " +
        "projeto, então ela foi importada de um XML: o Premiere criou cópias dos clipes na pasta " +
        "“Mega Sinc”. Se não quiser as cópias, apague essa pasta depois de conferir."]);
    }
    if (imp.lost > 0) {
      notes.push(["bad", "O Premiere removeu " + imp.lost + " clipe(s) ao limpar as trilhas vazias. " +
        "Desfaça (Ctrl+Z) ou use " + orig + " e sincronize de novo."]);
    }
    if (imp.partial && imp.partial.length) {
      notes.push(["bad", imp.partial.length + " clipe(s) entraram cortados (subclipe ou marcas de " +
        "entrada/saída que não puderam ser limpas) e a sincronia deles pode estar errada: " +
        imp.partial.slice(0, 3).join(", ") + (imp.partial.length > 3 ? "…" : "") + "."]);
    }
    if (imp.mismatches && imp.mismatches.length && /^24\.2(\.|$)/.test(imp.appVersion || "")) {
      notes.push(["bad", "O Premiere 24.2 tem um defeito conhecido ao colocar clipes por script " +
        "(corrigido na 24.3). Atualize o Premiere e sincronize de novo."]);
    }
    if (info.foreign > 0) {
      notes.push(["", info.foreign + " item(ns) que não são arquivos de áudio/vídeo (títulos, gráficos, " +
        "imagens, sequências aninhadas) não voltaram para a sequência. Estão em " + orig + "."]);
    }
    if (info.pieces > 0) {
      notes.push(["", info.pieces + " clipe(s) estavam cortados, repetidos ou com a velocidade " +
        "alterada: cada arquivo voltou inteiro, uma vez só. O estado anterior está em " + orig + "."]);
    }
    if (info.forcedBackup) {
      notes.push(["", "A cópia (original) foi criada mesmo com a opção desligada, para não perder esses itens."]);
    }
    if (imp.marksCleared > 0) {
      notes.push(["", "As marcas de entrada/saída de " + imp.marksCleared + " clipe(s) foram " +
        "removidas para eles entrarem inteiros."]);
    }
    if (info.proxies > 0) {
      notes.push(["", info.proxies + " clipe(s) com a mídia original offline foram analisados pelo proxy."]);
    }
    var ul = $("notes");
    ul.innerHTML = "";
    notes.forEach(function (n) {
      var li = document.createElement("li");
      li.className = n[0];
      li.textContent = n[1];
      ul.appendChild(li);
    });
    ul.classList.toggle("hidden", !notes.length);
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
        rememberColor(d.name, state.opts.colors[d.name]);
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
    if (!state.result || !state.planned) { return; }
    // ajuste pedido enquanto outro ainda está sendo aplicado: fica na fila (antes era
    // ignorado e a tela mostrava uma opção que a sequência não tinha)
    if (state.applying) { state.pendingReapply = true; return; }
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
        ? "✖ corte ao vídeo não disponível nesta sequência" : "✔ atualizado";
      if (r.lost > 0) { $("liveStatus").textContent = "✖ o Premiere removeu " + r.lost + " clipe(s): desfaça (Ctrl+Z)"; }
      renderDevices();
    }).catch(function (e) {
      $("liveStatus").textContent = "✖ " + (e.message || e);
    }).then(function () {
      state.applying = false;
      if (state.pendingReapply) { state.pendingReapply = false; reapply(); }
    });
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
    $("bgSpeed").value = store.get("bgSpeed", "normal");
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
    if ($("bgSpeed").value !== store.get("bgSpeed", "normal")) {
      store.set("bgSpeed", $("bgSpeed").value);
      // velocidade nova: a escuta em andamento recomeça com ela
      if (state.bgJob) { state.bgJob.cancel(); state.bgJob = null; }
      resetBackground();
    }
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

  /* ---------------------------------------------- app e painel na mesma versão */
  function notice(text, button, onClick) {
    $("noticeText").textContent = text;
    var b = $("btnNotice");
    b.classList.toggle("hidden", !button);
    b.textContent = button || "";
    b.onclick = onClick || null;
    $("noticeBar").classList.remove("hidden");
  }
  function checkEngine() {
    state.engineOld = false;
    $("noticeBar").classList.add("hidden");
    if (!state.engine) { return; }
    Engine.engineVersion(state.engine).then(function (v) {
      state.engineVer = v;
      var cmp = Engine.compareVersions(v, Engine.VERSION);
      if (cmp < 0) {
        // painel mais novo que o app: a escuta em segundo plano fica desligada
        state.engineOld = true;
        notice("O app Mega Sinc instalado é o " + v + " e este painel é o " + Engine.VERSION +
               ". Atualize o app.", "Baixar", function () { Engine.openUrl(Engine.RELEASES_PAGE); });
      } else if (cmp > 0) {
        // app mais novo que o painel (comum no Mac): o próprio app atualiza o painel
        Engine.updatePanel(state.engine).then(function (r) {
          if (r && r.updated) {
            notice("Painel atualizado para a versão " + (r.panel || v) + ". Feche e abra o Premiere.");
          }
        }, function () { /* sem permissão: segue como está e tenta na próxima vez */ });
      }
    }, function () { /* não deu para perguntar a versão: segue */ });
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
    // confere a cada 4 s; enquanto está ouvindo, a cada 1,5 s (para pausar logo no play)
    var lastTick = 0;
    setInterval(function () {
      if (state.bgJob || Date.now() - lastTick >= 3900) { lastTick = Date.now(); backgroundTick(); }
    }, 1500);
    setTimeout(function () { lastTick = Date.now(); backgroundTick(); }, 800);
  });
})();
