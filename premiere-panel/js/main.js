/* Mega Sinc — lógica do painel (roda no Chromium do CEP). */
(function () {
  "use strict";
  var Engine = window.MegaSincEngine;
  var $ = function (id) { return document.getElementById(id); };
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem("megasinc." + k); return v === null ? d : v; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem("megasinc." + k, v); } catch (e) { /* ignora */ } }
  };

  var state = { engine: null, items: [], job: null, lastFiles: [], mode: "timeline",
                sequence: "" };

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

  /* -------------------------------------------------------------- motor */
  function refreshEngine() {
    state.engine = Engine.findEngine(store.get("engine", ""));
    var el = $("engineStatus");
    if (state.engine) {
      el.className = "engine";
      el.textContent = "Motor: " + state.engine[0];
      el.title = state.engine[0];
      $("btnLocate").classList.add("hidden");
    } else {
      el.className = "engine missing";
      el.textContent = "✖ App Mega Sinc não encontrado. Instale o Mega Sinc ou indique onde ele está.";
      $("btnLocate").classList.remove("hidden");
    }
    updateButtons();
  }

  function locateEngine() {
    if (!window.cep || !window.cep.fs) { return; }
    var mac = navigator.platform.indexOf("Mac") === 0;
    var r = window.cep.fs.showOpenDialog(false, mac, "Onde está o Mega Sinc?",
      mac ? "/Applications" : "C:\\Program Files", mac ? [] : ["exe"]);
    if (r && r.data && r.data.length) {
      store.set("engine", r.data[0]);
      refreshEngine();
    }
  }

  /* ---------------------------------------------------------- seleção */
  function readSelection() {
    var call = state.mode === "timeline" ? "MegaSinc.readTimeline()" : "MegaSinc.getSelection()";
    return host(call).then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      state.items = r.items;
      state.sequence = r.sequence || "";
      renderSelection();
      updateButtons();
      return r.items;
    });
  }

  /* Grupo (faixa) de cada clipe: a bin no modo Projeto; no modo timeline, a trilha
     onde o clipe está — só se as câmeras foram separadas em trilhas diferentes. */
  function groupOf(it) { return state.mode === "timeline" ? it.track : (it.bin || "(raiz)"); }

  function groups(items) {
    var map = {};
    items.forEach(function (it) { var g = groupOf(it); (map[g] = map[g] || []).push(it); });
    return map;
  }

  function useGroups(items) {
    if (state.mode !== "timeline") { return Object.keys(groups(items)).length > 1; }
    var v = {}, a = {};
    items.forEach(function (it) { (it.track.charAt(0) === "V" ? v : a)[it.track] = true; });
    return Object.keys(v).length > 1 || Object.keys(a).length > 1;
  }

  function renderSelection() {
    var box = $("selection");
    if (!state.items.length) {
      box.className = "selection empty";
      box.textContent = state.mode === "timeline"
        ? "Nenhum clipe na sequência aberta. Jogue os clipes na timeline e leia de novo."
        : "Nenhuma mídia na seleção. Selecione clipes ou bins no painel Projeto.";
      return;
    }
    var tl = state.mode === "timeline";
    var split = useGroups(state.items);
    var g = groups(state.items);
    if (tl && !split) {          // aparelhos pela pasta: mostra as pastas
      g = {};
      state.items.forEach(function (it) {
        var parts = String(it.path).split(/[\\/]/);
        var folder = parts.length > 1 ? parts[parts.length - 2] : "(pasta)";
        (g[folder] = g[folder] || []).push(it);
      });
    }
    var names = Object.keys(g);
    box.className = "selection";
    box.innerHTML = "<div><b>" + state.items.length + " arquivo(s)</b>" +
      (tl ? " na sequência “" + escapeHtml(state.sequence) + "”" : "") +
      (split ? (tl ? " — cada trilha vira um aparelho" : " em " + names.length +
        " bins — cada bin vira uma faixa") : (tl ? " — aparelhos detectados pela pasta/nome"
        : "")) + "</div>";
    names.forEach(function (n) {
      var d = document.createElement("div");
      d.className = "bin";
      d.innerHTML = "▸ " + escapeHtml(n) + " <span>(" + g[n].length + ")</span>";
      box.appendChild(d);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c];
    });
  }

  function updateButtons() {
    $("btnSync").disabled = !state.engine || !!state.job;
  }

  /* ------------------------------------------------------- sincronizar */
  function setProgress(f, msg) {
    var pct = Math.round((f || 0) * 100);
    $("bar").style.width = pct + "%";
    $("pct").textContent = pct + "%";
    if (msg) { $("progressMsg").textContent = msg; }
  }

  function showError(msg) {
    $("resultBox").classList.remove("hidden");
    var s = $("summary");
    s.className = "summary fail";
    s.textContent = "✖ " + msg;
    $("clipList").innerHTML = "";
  }

  function sync() {
    if (!state.engine || state.job) { return; }
    var start = state.items.length ? Promise.resolve(state.items) : readSelection();
    start.then(function (items) {
      if (!items.length) {
        throw new Error(state.mode === "timeline" ? "A sequência aberta não tem clipes."
          : "Selecione clipes ou bins no painel Projeto.");
      }
      saveOptions();
      var byGroup = useGroups(items);
      var files = items.map(function (it) {
        var g = groupOf(it);
        if (state.mode === "timeline") { g = "Trilha " + g; }
        return byGroup ? g + "\t" + it.path : it.path;
      });
      state.lastFiles = items.map(function (it) { return it.path; });
      $("resultBox").classList.add("hidden");
      $("progressBox").classList.remove("hidden");
      setProgress(0, "Preparando…");
      state.job = Engine.runSync({
        command: state.engine,
        files: files,
        name: $("seqName").value || "Mega Sinc",
        method: $("method").value,
        muteCameraAudio: $("mute").checked,
        includeUnsynced: state.mode === "project" && $("unsynced").checked,
        noClock: !$("clock").checked,
        onProgress: setProgress
      });
      updateButtons();
      return state.job.promise;
    }).then(function (res) {
      if (state.mode === "timeline") {
        setProgress(1, "Reorganizando a sequência no Premiere…");
        var plan = Engine.buildTimelinePlan(res, state.items);
        plan.muteCameraAudio = $("mute").checked;
        return host("MegaSinc.applyTimeline(" + q(JSON.stringify(plan)) + "," +
          ($("backup").checked ? "true" : "false") + ")").then(function (r) {
          if (!r.ok) { throw new Error(r.error); }
          renderResult(res, r);
        });
      }
      setProgress(1, "Criando a sequência no Premiere…");
      return host("MegaSinc.importSequence(" + q(res.xml) + "," + q($("seqName").value || "Mega Sinc") +
        "," + q("Mega Sinc") + ")").then(function (imp) {
        if (!imp.ok) { throw new Error(imp.error); }
        renderResult(res, imp);
      });
    }).catch(function (e) {
      showError(e.message || String(e));
    }).then(function () {
      state.job = null;
      $("progressBox").classList.add("hidden");
      updateButtons();
    });
  }

  function renderResult(res, imp) {
    $("resultBox").classList.remove("hidden");
    var bad = res.clips.filter(function (c) { return !c.synced; });
    var est = res.clips.filter(function (c) { return c.synced && c.estimated; });
    var s = $("summary");
    var where = state.mode === "timeline" ? " — sequência “" + imp.sequence + "” reorganizada"
      : " na sequência “" + imp.sequence + "”";
    if (bad.length) {
      s.className = "summary fail";
      s.textContent = "✖ " + bad.length + " clipe(s) NÃO sincronizado(s) — " + res.synced + "/" +
        res.total + where + (state.mode === "timeline" ? " (os que falharam estão no fim, com ✖)" : "");
    } else {
      s.className = "summary ok";
      s.textContent = "✔ " + res.synced + "/" + res.total + " clipes sincronizados" + where +
        (est.length ? " (" + est.length + " em blocos separados — sem áudio em comum com o resto)" : "");
    }
    if (imp.backup) { s.textContent += " · cópia guardada: “" + imp.backup + "”"; }
    if (imp.mismatches && imp.mismatches.length) {
      s.className = "summary fail";
      s.textContent += " · ✖ " + imp.mismatches.length + " clipe(s) fora da trilha esperada: " +
        imp.mismatches.slice(0, 3).join("; ") + (imp.mismatches.length > 3 ? "…" : "");
    }
    if (imp.failed && imp.failed.length) {
      s.className = "summary fail";
      s.textContent += " · ✖ " + imp.failed.length + " clipe(s) não puderam ser colocados na timeline";
    }
    var ul = $("clipList");
    ul.innerHTML = "";
    var order = bad.concat(res.clips.filter(function (c) { return c.synced; }));
    order.forEach(function (c) {
      var li = document.createElement("li");
      li.className = !c.synced ? "bad" : (c.estimated ? "est" : "ok");
      var icon = !c.synced ? "✖" : (c.estimated ? "◩" : "✔");
      var blk = /^bloco \d+/.exec(c.message || "");
      var meta = !c.synced ? (c.message || c.status) :
        (c.track + " · " + formatTime(c.position) +
         (c.estimated ? (blk ? " · " + blk[0] + " (separado)" : " · pelo horário") : ""));
      li.innerHTML = "<span class='icon'>" + icon + "</span><span class='name'>" + escapeHtml(c.name) +
        "</span><span class='meta'>" + escapeHtml(meta) + "</span>";
      li.title = c.path + (c.message ? "\n" + c.message : "");
      ul.appendChild(li);
    });
  }

  function formatTime(sec) {
    if (sec === null || sec === undefined) { return "—"; }
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (h ? h + ":" : "") + (h ? String(m).padStart(2, "0") : m) + ":" + s.toFixed(2).padStart(5, "0");
  }

  /* ------------------------------------------------------------ opções */
  function setMode(mode) {
    state.mode = mode;
    store.set("mode", mode);
    document.body.className = "mode-" + mode;
    $("tabTimeline").classList.toggle("active", mode === "timeline");
    $("tabProject").classList.toggle("active", mode === "project");
    $("btnRead").textContent = mode === "timeline" ? "Ler timeline" : "Ler seleção do Projeto";
    state.items = [];
    $("selection").className = "selection empty";
    $("selection").textContent = "Nada lido ainda.";
  }

  function saveOptions() {
    store.set("backup", $("backup").checked ? "1" : "0");
    store.set("method", $("method").value);
    store.set("mute", $("mute").checked ? "1" : "0");
    store.set("unsynced", $("unsynced").checked ? "1" : "0");
    store.set("clock", $("clock").checked ? "1" : "0");
  }
  function loadOptions() {
    $("method").value = store.get("method", "audio");
    $("mute").checked = store.get("mute", "0") === "1";
    $("unsynced").checked = store.get("unsynced", "1") === "1";
    $("clock").checked = store.get("clock", "0") === "1";
    $("backup").checked = store.get("backup", "1") === "1";
    var d = new Date();
    $("seqName").value = "Mega Sinc " + d.toLocaleDateString("pt-BR") + " " +
      String(d.getHours()).padStart(2, "0") + "h" + String(d.getMinutes()).padStart(2, "0");
  }

  /* ------------------------------------------------------------- início */
  document.addEventListener("DOMContentLoaded", function () {
    loadOptions();
    setMode(store.get("mode", "timeline"));
    refreshEngine();
    $("tabTimeline").addEventListener("click", function () { setMode("timeline"); });
    $("tabProject").addEventListener("click", function () { setMode("project"); });
    $("btnRead").addEventListener("click", function () {
      readSelection().catch(function (e) { showError(e.message); });
    });
    $("btnSync").addEventListener("click", sync);
    $("btnCancel").addEventListener("click", function () { if (state.job) { state.job.cancel(); } });
    $("btnLocate").addEventListener("click", locateEngine);
    $("btnOpenApp").addEventListener("click", function () {
      if (state.engine && state.lastFiles.length) { Engine.openInApp(state.engine, state.lastFiles); }
    });
    $("btnMulticam").addEventListener("click", function () {
      $("multicamHelp").classList.toggle("hidden");
    });
    host("MegaSinc.ping()").then(function (r) {
      if (r.ok && !r.project) { showError("Abra ou crie um projeto no Premiere."); }
    }).catch(function () { /* fora do Premiere (prévia) */ });
  });
})();
