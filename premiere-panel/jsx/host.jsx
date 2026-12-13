/*
 * Mega Sinc — lado ExtendScript (roda dentro do Premiere Pro).
 * ExtendScript é ES3: sem let/const, sem arrow functions, sem JSON nativo.
 */
var MegaSinc = MegaSinc || {};

MegaSinc.json = function (v) {
    var t = typeof v;
    if (v === null || v === undefined) { return "null"; }
    if (t === "number") { return isFinite(v) ? String(v) : "null"; }
    if (t === "boolean") { return v ? "true" : "false"; }
    if (t === "string") {
        var s = "\"";
        for (var i = 0; i < v.length; i++) {
            var c = v.charAt(i), code = v.charCodeAt(i);
            if (c === "\"") { s += "\\\""; }
            else if (c === "\\") { s += "\\\\"; }
            else if (c === "\n") { s += "\\n"; }
            else if (c === "\r") { s += "\\r"; }
            else if (c === "\t") { s += "\\t"; }
            else if (code < 32) { s += "\\u" + ("0000" + code.toString(16)).slice(-4); }
            else { s += c; }
        }
        return s + "\"";
    }
    if (v instanceof Array) {
        var parts = [];
        for (var k = 0; k < v.length; k++) { parts.push(MegaSinc.json(v[k])); }
        return "[" + parts.join(",") + "]";
    }
    var out = [];
    for (var key in v) {
        if (v.hasOwnProperty(key)) { out.push(MegaSinc.json(String(key)) + ":" + MegaSinc.json(v[key])); }
    }
    return "{" + out.join(",") + "}";
};

MegaSinc.ok = function (data) { data.ok = true; return MegaSinc.json(data); };
MegaSinc.fail = function (msg) { return MegaSinc.json({ ok: false, error: String(msg) }); };

MegaSinc.ping = function () {
    try {
        return MegaSinc.ok({
            version: app.version,
            project: app.project ? app.project.name : "",
            projectPath: app.project ? app.project.path : ""
        });
    } catch (e) { return MegaSinc.fail(e); }
};

/* tipos de ProjectItem: CLIP=1, BIN=2, ROOT=3, FILE=4 */
MegaSinc._collect = function (item, binName, out, seen) {
    if (!item) { return; }
    if (item.type === 2 || item.type === 3) {               // bin: entra recursivamente
        for (var i = 0; i < item.children.numItems; i++) {
            MegaSinc._collect(item.children[i], item.name, out, seen);
        }
        return;
    }
    if (item.type !== 1 && item.type !== 4) { return; }
    try { if (item.isSequence && item.isSequence()) { return; } } catch (e1) {}
    var path = "";
    try { path = item.getMediaPath(); } catch (e2) { path = ""; }
    if (!path || seen[path]) { return; }
    seen[path] = true;
    out.push({ name: item.name, path: path, nodeId: item.nodeId, bin: binName || "" });
};

/* Itens selecionados no painel Projeto (clipes ou bins). */
MegaSinc.getSelection = function () {
    try {
        if (!app.project) { return MegaSinc.fail("Nenhum projeto aberto."); }
        var sel = null;
        if (app.getCurrentProjectViewSelection) { sel = app.getCurrentProjectViewSelection(); }
        var out = [], seen = {};
        if (sel && sel.length) {
            for (var i = 0; i < sel.length; i++) { MegaSinc._collect(sel[i], "", out, seen); }
        }
        return MegaSinc.ok({ items: out, selected: sel ? sel.length : 0 });
    } catch (e) { return MegaSinc.fail(e); }
};

MegaSinc._findBin = function (parent, name) {
    for (var i = 0; i < parent.children.numItems; i++) {
        var c = parent.children[i];
        if (c.type === 2 && c.name === name) { return c; }
    }
    return null;
};

/* Importa o XML gerado pelo motor, renomeia e abre a sequência criada. */
MegaSinc.importSequence = function (xmlPath, seqName, binName) {
    try {
        var proj = app.project;
        var before = {};
        var i;
        for (i = 0; i < proj.sequences.numSequences; i++) {
            before[proj.sequences[i].sequenceID] = true;
        }
        var bin = MegaSinc._findBin(proj.rootItem, binName);
        if (!bin) {
            proj.rootItem.createBin(binName);
            bin = MegaSinc._findBin(proj.rootItem, binName);
        }
        var target = bin || proj.rootItem;
        var imported = proj.importFiles([xmlPath], true, target, false);
        var seq = null;
        for (i = 0; i < proj.sequences.numSequences; i++) {
            var s = proj.sequences[i];
            if (!before[s.sequenceID]) { seq = s; }
        }
        if (!seq) { return MegaSinc.fail("O Premiere não criou a sequência a partir do XML."); }
        if (seqName) { try { seq.name = seqName; } catch (e3) {} }
        proj.openSequence(seq.sequenceID);
        return MegaSinc.ok({ sequence: seq.name, imported: !!imported, bin: target.name });
    } catch (e) { return MegaSinc.fail(e); }
};

/* ======================================================================
 * MODO TIMELINE — sincroniza os clipes da sequência aberta, nela mesma.
 * ==================================================================== */

/* Clipes (únicos por arquivo) da sequência ativa, com a trilha onde estão. */
MegaSinc.readTimeline = function () {
    try {
        var seq = app.project ? app.project.activeSequence : null;
        if (!seq) { return MegaSinc.fail("Abra a sequência com os clipes (jogue todos na timeline)."); }
        var out = [], seen = {};
        var kinds = [["V", seq.videoTracks], ["A", seq.audioTracks]];
        for (var k = 0; k < kinds.length; k++) {
            var tracks = kinds[k][1];
            for (var i = 0; i < tracks.numTracks; i++) {
                var clips = tracks[i].clips;
                for (var j = 0; j < clips.numItems; j++) {
                    var pi = clips[j].projectItem;
                    if (!pi) { continue; }
                    var path = "";
                    try { path = pi.getMediaPath(); } catch (e1) { path = ""; }
                    if (!path || seen[path]) { continue; }
                    seen[path] = true;
                    out.push({ name: pi.name, path: path, nodeId: pi.nodeId,
                               track: kinds[k][0] + (i + 1) });
                }
            }
        }
        return MegaSinc.ok({ sequence: seq.name, items: out });
    } catch (e) { return MegaSinc.fail(e); }
};

MegaSinc._indexItems = function (item, map) {
    if (!item) { return; }
    if (item.type === 2 || item.type === 3) {
        for (var i = 0; i < item.children.numItems; i++) { MegaSinc._indexItems(item.children[i], map); }
        return;
    }
    map[item.nodeId] = item;
};

MegaSinc._clearTracks = function (tracks) {
    var removed = 0;
    for (var i = tracks.numTracks - 1; i >= 0; i--) {
        var clips = tracks[i].clips;
        for (var j = clips.numItems - 1; j >= 0; j--) {
            try { clips[j].remove(false, false); removed++; } catch (e) { /* segue */ }
        }
    }
    return removed;
};

MegaSinc._ensureTracks = function (seq, nVideo, nAudio) {
    var addV = Math.max(0, nVideo - seq.videoTracks.numTracks);
    var addA = Math.max(0, nAudio - seq.audioTracks.numTracks);
    if (!addV && !addA) { return true; }
    try {
        app.enableQE();
        var qs = qe.project.getActiveSequence();
        /* (vídeo, após vídeo, áudio, tipo de áudio 1=estéreo, após áudio, submix, tipo, após) */
        qs.addTracks(addV, seq.videoTracks.numTracks, addA, 1, seq.audioTracks.numTracks, 0, 0, 0);
    } catch (e) { /* conferido abaixo */ }
    return seq.videoTracks.numTracks >= nVideo && seq.audioTracks.numTracks >= nAudio;
};

MegaSinc._findPlaced = function (track, nodeId, time) {
    for (var j = 0; j < track.clips.numItems; j++) {
        var c = track.clips[j];
        if (c.projectItem && c.projectItem.nodeId === nodeId && Math.abs(c.start.seconds - time) < 0.25) {
            return c;
        }
    }
    return null;
};

/* Reorganiza a sequência ativa segundo o plano do painel (JSON). */
MegaSinc.applyTimeline = function (planJson, keepBackup) {
    try {
        var plan = eval("(" + planJson + ")");
        var proj = app.project;
        var seq = proj.activeSequence;
        if (!seq) { return MegaSinc.fail("Nenhuma sequência aberta."); }
        var backup = "";
        if (keepBackup) {
            try { if (seq.clone()) { backup = seq.name + " (cópia)"; } } catch (e0) { backup = ""; }
        }
        var items = {};
        MegaSinc._indexItems(proj.rootItem, items);
        MegaSinc._clearTracks(seq.videoTracks);
        MegaSinc._clearTracks(seq.audioTracks);
        var tracksOk = MegaSinc._ensureTracks(seq, plan.videoTracks, plan.audioTracks);
        var placed = 0, failed = [], i;
        for (i = 0; i < plan.items.length; i++) {
            var p = plan.items[i];
            var pi = items[p.nodeId];
            var tracks = p.kind === "video" ? seq.videoTracks : seq.audioTracks;
            if (!pi || p.track >= tracks.numTracks) { failed.push(p.name); continue; }
            try {
                tracks[p.track].overwriteClip(pi, p.time);
                placed++;
                if (p.unsynced) {
                    var ti = MegaSinc._findPlaced(tracks[p.track], p.nodeId, p.time);
                    if (ti) { try { ti.name = "✖ NÃO SINCRONIZADO — " + p.name; } catch (e2) {} }
                }
            } catch (e1) { failed.push(p.name); }
        }
        /* silenciar o áudio das câmeras: desativa os clipes de A1..An (n = câmeras) */
        if (plan.muteCameraAudio) {
            for (i = 0; i < plan.videoTracks && i < seq.audioTracks.numTracks; i++) {
                var cl = seq.audioTracks[i].clips;
                for (var j = 0; j < cl.numItems; j++) { try { cl[j].disabled = true; } catch (e6) {} }
            }
        }
        /* nomes das trilhas (quando a versão do Premiere permite) */
        var names = [[seq.videoTracks, plan.videoNames || []], [seq.audioTracks, plan.audioNames || []]];
        for (i = 0; i < names.length; i++) {
            for (var k = 0; k < names[i][1].length && k < names[i][0].numTracks; k++) {
                try { names[i][0][k].name = names[i][1][k]; } catch (e3) {}
            }
        }
        var unsynced = 0;
        for (i = 0; i < plan.items.length; i++) { if (plan.items[i].unsynced) { unsynced++; } }
        if (unsynced && plan.unsyncedAt > 0) {
            try {
                var m = seq.markers.createMarker(plan.unsyncedAt);
                m.name = "✖ Não sincronizados (" + unsynced + ")";
                m.comments = "Clipes que o Mega Sinc não conseguiu sincronizar.";
                try { m.setColorByIndex(1); } catch (e4) {}
            } catch (e5) {}
        }
        return MegaSinc.ok({ sequence: seq.name, placed: placed, failed: failed, backup: backup,
                             tracksOk: tracksOk });
    } catch (e) { return MegaSinc.fail(e); }
};
