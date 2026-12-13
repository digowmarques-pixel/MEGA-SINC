/* Mega Sinc — lógica do painel (roda no Chromium do CEP). */
(function () {
  "use strict";
  var Engine = window.MegaSincEngine;
  var $ = function (id) { return document.getElementById(id); };
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem("megasinc." + k); return v === null ? d : v; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem("megasinc." + k, v); } catch (e) { /* ignora */ } }
  };

  var state = { engine: null, items: [], job: null, lastFiles: [] };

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
  function q(s) { return JSON.stringify(String(s)); }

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
    return host("MegaSinc.getSelection()").then(function (r) {
      if (!r.ok) { throw new Error(r.error); }
      state.items = r.items;
      renderSelection();
      updateButtons();
      return r.items;
    });
  }

  function groups(items) {
    var map = {};
    items.forEach(function (it) { (map[it.bin || "(raiz)"] = map[it.bin || "(raiz)"] || []).push(it); });
    return map;
  }

  function renderSelection() {
    var box = $("selection");
    if (!state.items.length) {
      box.className = "selection empty";
      box.textContent = "Nenhuma mídia na seleção. Selecione clipes ou bins no painel Projeto.";
      return;
    }
    var g = groups(state.items);
    var names = Object.keys(g);
    box.className = "selection";
    box.innerHTML = "<div><b>" + state.items.length + " arquivo(s)</b>" +
      (names.length > 1 ? " em " + names.length + " bins — cada bin vira uma faixa" : "") + "</div>";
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
      if (!items.length) { throw new Error("Selecione clipes ou bins no painel Projeto."); }
      saveOptions();
      var g = groups(items);
      var byBin = Object.keys(g).length > 1;
      var files = items.map(function (it) {
        return byBin ? (it.bin || "Faixa") + "\t" + it.path : it.path;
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
        includeUnsynced: $("unsynced").checked,
        noClock: !$("clock").checked,
        onProgress: setProgress
      });
      updateButtons();
      return state.job.promise;
    }).then(function (res) {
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
    if (bad.length) {
      s.className = "summary fail";
      s.textContent = "✖ " + bad.length + " clipe(s) NÃO sincronizado(s) — " + res.synced + "/" +
        res.total + " na sequência “" + imp.sequence + "”";
    } else {
      s.className = "summary ok";
      s.textContent = "✔ " + res.synced + "/" + res.total + " clipes sincronizados — sequência “" +
        imp.sequence + "”" + (est.length ? " (" + est.length + " pelo horário)" : "");
    }
    var ul = $("clipList");
    ul.innerHTML = "";
    var order = bad.concat(res.clips.filter(function (c) { return c.synced; }));
    order.forEach(function (c) {
      var li = document.createElement("li");
      li.className = !c.synced ? "bad" : (c.estimated ? "est" : "ok");
      var icon = !c.synced ? "✖" : (c.estimated ? "◩" : "✔");
      var meta = !c.synced ? (c.message || c.status) :
        (c.track + " · " + formatTime(c.position) + (c.estimated ? " · pelo horário" : ""));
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
  function saveOptions() {
    store.set("method", $("method").value);
    store.set("mute", $("mute").checked ? "1" : "0");
    store.set("unsynced", $("unsynced").checked ? "1" : "0");
    store.set("clock", $("clock").checked ? "1" : "0");
  }
  function loadOptions() {
    $("method").value = store.get("method", "audio");
    $("mute").checked = store.get("mute", "0") === "1";
    $("unsynced").checked = store.get("unsynced", "1") === "1";
    $("clock").checked = store.get("clock", "1") === "1";
    var d = new Date();
    $("seqName").value = "Mega Sinc " + d.toLocaleDateString("pt-BR") + " " +
      String(d.getHours()).padStart(2, "0") + "h" + String(d.getMinutes()).padStart(2, "0");
  }

  /* ------------------------------------------------------------- início */
  document.addEventListener("DOMContentLoaded", function () {
    loadOptions();
    refreshEngine();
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
