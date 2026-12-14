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
        return MegaSinc.ok({ sequence: seq.name, sequenceId: seq.sequenceID, imported: !!imported,
                             bin: target.name });
    } catch (e) { return MegaSinc.fail(e); }
};

/* ======================================================================
 * MODO TIMELINE — sincroniza os clipes da sequência aberta, nela mesma.
 * ==================================================================== */

/* Assinatura barata da sequência ativa (só contagens, sem tocar em cada clipe):
   o painel só lê a timeline inteira quando ela muda. */
MegaSinc.timelineStamp = function () {
    try {
        var seq = app.project ? app.project.activeSequence : null;
        if (!seq) { return MegaSinc.ok({ stamp: "" }); }
        var s = seq.sequenceID + "|V", i;
        for (i = 0; i < seq.videoTracks.numTracks; i++) { s += seq.videoTracks[i].clips.numItems + ","; }
        s += "|A";
        for (i = 0; i < seq.audioTracks.numTracks; i++) { s += seq.audioTracks[i].clips.numItems + ","; }
        try { s += "|" + seq.end; } catch (e1) {}
        var pos = -1;      /* agulha: se anda sem a timeline mudar, o usuário está dando play */
        try { pos = seq.getPlayerPosition().seconds; } catch (e2) {}
        return MegaSinc.ok({ stamp: s, pos: pos });
    } catch (e) { return MegaSinc.fail(e); }
};

/* Assinatura barata da seleção no painel Projeto. */
MegaSinc.selectionStamp = function () {
    try {
        if (!app.project || !app.getCurrentProjectViewSelection) { return MegaSinc.ok({ stamp: "" }); }
        var sel = app.getCurrentProjectViewSelection(), s = "";
        if (sel) { for (var i = 0; i < sel.length; i++) { s += sel[i].nodeId + ","; } }
        return MegaSinc.ok({ stamp: s });
    } catch (e) { return MegaSinc.fail(e); }
};

/* Clipes (únicos por arquivo) da sequência ativa, com a trilha onde estão. */
MegaSinc.readTimeline = function () {
    try {
        var seq = app.project ? app.project.activeSequence : null;
        if (!seq) { return MegaSinc.fail("Abra a sequência com os clipes (jogue todos na timeline)."); }
        var out = [], byPath = {}, achTracks = {};
        var i, j;
        /* quantas trilhas de áudio cada arquivo ocupa (ex.: câmera com 4 canais = 4) */
        for (i = 0; i < seq.audioTracks.numTracks; i++) {
            var ac = seq.audioTracks[i].clips;
            for (j = 0; j < ac.numItems; j++) {
                var api = ac[j].projectItem;
                if (!api) { continue; }
                var set = achTracks[api.nodeId] || (achTracks[api.nodeId] = {});
                set[i] = true;
            }
        }
        var kinds = [["V", seq.videoTracks], ["A", seq.audioTracks]];
        for (var k = 0; k < kinds.length; k++) {
            var tracks = kinds[k][1];
            for (i = 0; i < tracks.numTracks; i++) {
                var clips = tracks[i].clips;
                for (j = 0; j < clips.numItems; j++) {
                    var pi = clips[j].projectItem;
                    if (!pi) { continue; }
                    var path = "";
                    try { path = pi.getMediaPath(); } catch (e1) { path = ""; }
                    if (!path || byPath[path]) { continue; }
                    var n = 0;
                    for (var t in (achTracks[pi.nodeId] || {})) { n++; }
                    byPath[path] = true;
                    out.push({ name: pi.name, path: path, nodeId: pi.nodeId,
                               track: kinds[k][0] + (i + 1), ach: n });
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

MegaSinc._activate = function (seq) {
    try {
        if (!app.project.activeSequence || app.project.activeSequence.sequenceID !== seq.sequenceID) {
            app.project.openSequence(seq.sequenceID);
        }
    } catch (e) {}
};

MegaSinc._ensureTracks = function (seq, nVideo, nAudio) {
    MegaSinc._activate(seq);
    var addV = Math.max(0, nVideo - seq.videoTracks.numTracks);
    var addA = Math.max(0, nAudio - seq.audioTracks.numTracks);
    if (!addV && !addA) { return true; }
    try {
        app.enableQE();
        var qs = qe.project.getActiveSequence();
        /* (vídeo, após vídeo, áudio, tipo de áudio 1=estéreo, após áudio, submix, tipo, após) */
        qs.addTracks(addV, seq.videoTracks.numTracks, addA, 1, seq.audioTracks.numTracks, 0, 0, 0);
    } catch (e) { /* conferido abaixo */ }
    if (seq.videoTracks.numTracks < nVideo || seq.audioTracks.numTracks < nAudio) {
        /* 2ª tentativa: vídeo e áudio separados (algumas versões só aceitam assim) */
        try {
            var qs2 = qe.project.getActiveSequence();
            var v2 = Math.max(0, nVideo - seq.videoTracks.numTracks);
            var a2 = Math.max(0, nAudio - seq.audioTracks.numTracks);
            if (v2) { qs2.addTracks(v2, seq.videoTracks.numTracks, 0); }
            if (a2) { qs2.addTracks(0, 0, a2, 1, seq.audioTracks.numTracks); }
        } catch (e2) { /* conferido abaixo */ }
    }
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

MegaSinc._find = function (tracks, idx, nodeId, time) {
    if (idx >= tracks.numTracks) { return null; }
    return MegaSinc._findPlaced(tracks[idx], nodeId, time);
};

MegaSinc._whereIs = function (tracks, nodeId, time) {
    for (var i = 0; i < tracks.numTracks; i++) {
        if (MegaSinc._findPlaced(tracks[i], nodeId, time)) { return i; }
    }
    return -1;
};

/*
 * Reorganiza a sequência ativa segundo o plano do painel (JSON).
 * O Premiere coloca o áudio de um clipe na trilha de áudio de mesmo número da trilha
 * de vídeo, um canal por trilha. Por isso cada câmera k vai para V(a) com a = 1ª
 * trilha do seu bloco de áudio; no fim as trilhas de vídeo vazias são removidas
 * (a câmera 2 sobe de V5 para V2, com o áudio em A5–A8).
 */
MegaSinc.applyTimeline = function (planJson, keepBackup) {
    try {
        var plan = eval("(" + planJson + ")");
        var proj = app.project;
        var seq = proj.activeSequence;
        if (!seq) { return MegaSinc.fail("Nenhuma sequência aberta."); }
        var backup = "", backupId = "";
        if (keepBackup) {
            /* uma única cópia "(original)" por sequência, numa bin própria */
            var origName = seq.name + " (original)", b;
            for (b = 0; b < proj.sequences.numSequences; b++) {
                if (proj.sequences[b].name === origName) {
                    backup = origName; backupId = proj.sequences[b].sequenceID;
                }
            }
            if (!backupId) {
                try {
                    var before = {};
                    for (b = 0; b < proj.sequences.numSequences; b++) { before[proj.sequences[b].sequenceID] = true; }
                    if (seq.clone()) {
                        for (b = 0; b < proj.sequences.numSequences; b++) {
                            var cs = proj.sequences[b];
                            if (!before[cs.sequenceID]) {
                                try { cs.name = origName; } catch (en) {}
                                backup = cs.name; backupId = cs.sequenceID;
                                try {
                                    var ob = MegaSinc._findBin(proj.rootItem, "Mega Sinc \u2013 originais");
                                    if (!ob) { ob = proj.rootItem.createBin("Mega Sinc \u2013 originais") ||
                                               MegaSinc._findBin(proj.rootItem, "Mega Sinc \u2013 originais"); }
                                    if (ob && cs.projectItem) { cs.projectItem.moveBin(ob); }
                                } catch (eb) {}
                            }
                        }
                    }
                } catch (e0) { backup = ""; }
            }
        }
        /* no Premiere a cópia pode virar a sequência ativa: volta para a nossa */
        MegaSinc._activate(seq);
        var items = {};
        MegaSinc._indexItems(proj.rootItem, items);
        /* cores por aparelho (rótulo do item do projeto; vale para os clipes colocados) */
        if (plan.colors) {
            for (var cid in plan.colors) {
                if (plan.colors.hasOwnProperty(cid) && items[cid]) {
                    try { items[cid].setColorLabel(plan.colors[cid]); } catch (ec) {}
                }
            }
        }
        MegaSinc._clearTracks(seq.videoTracks);
        MegaSinc._clearTracks(seq.audioTracks);
        var tracksOk = MegaSinc._ensureTracks(seq, plan.videoTracks, plan.audioTracks + 2);
        var placed = 0, failed = [], mismatches = [], i, p, pi;
        /* 1) vídeo (o áudio vinculado vai junto para A(mesmo número)) */
        for (i = 0; i < plan.items.length; i++) {
            p = plan.items[i];
            pi = items[p.nodeId];
            if (!pi) { failed.push(p.name); continue; }
            var tracks = p.kind === "video" ? seq.videoTracks : seq.audioTracks;
            var idx = p.kind === "video" ? p.track : p.atrack;
            if (idx >= tracks.numTracks) { failed.push(p.name); continue; }
            try { tracks[idx].overwriteClip(pi, p.time); placed++; }
            catch (e1) { failed.push(p.name); }
        }
        /* 2) conferência: cada clipe na trilha e no tempo planejados */
        var failedSet = {};
        for (i = 0; i < failed.length; i++) { failedSet[failed[i]] = true; }
        for (i = 0; i < plan.items.length; i++) {
            p = plan.items[i];
            if (!items[p.nodeId] || failedSet[p.name]) { continue; }
            if (p.kind === "video") {
                if (!MegaSinc._find(seq.videoTracks, p.track, p.nodeId, p.time)) {
                    mismatches.push(p.name + ": vídeo em V" + (MegaSinc._whereIs(seq.videoTracks, p.nodeId, p.time) + 1) +
                                    " (esperado V" + (p.track + 1) + ")");
                } else if (p.ach > 0 && !MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.time)) {
                    mismatches.push(p.name + ": áudio em A" + (MegaSinc._whereIs(seq.audioTracks, p.nodeId, p.time) + 1) +
                                    " (esperado A" + (p.atrack + 1) + ")");
                }
            } else if (!MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.time)) {
                mismatches.push(p.name + ": áudio em A" + (MegaSinc._whereIs(seq.audioTracks, p.nodeId, p.time) + 1) +
                                " (esperado A" + (p.atrack + 1) + ")");
            }
        }
        /* 3) marcar os não sincronizados */
        var unsynced = 0;
        for (i = 0; i < plan.items.length; i++) {
            p = plan.items[i];
            if (!p.unsynced) { continue; }
            unsynced++;
            var ti = p.kind === "video" ? MegaSinc._find(seq.videoTracks, p.track, p.nodeId, p.time)
                                        : MegaSinc._find(seq.audioTracks, p.atrack, p.nodeId, p.time);
            if (ti) { try { ti.name = "\u2716 N\u00c3O SINCRONIZADO \u2014 " + p.name; } catch (e2) {} }
        }
        /* 4) áudio das câmeras: "kept" (mantido), "muted" (mudo) ou "deleted" (apagado) */
        var camMode = plan.cameraAudio || (plan.muteCameraAudio ? "muted" : "kept");
        if (camMode !== "kept") {
            for (i = Math.min(plan.camAudioTracks, seq.audioTracks.numTracks) - 1; i >= 0; i--) {
                var cl = seq.audioTracks[i].clips;
                for (var j = cl.numItems - 1; j >= 0; j--) {
                    try {
                        if (camMode === "deleted") { cl[j].remove(false, false); }
                        else { cl[j].disabled = true; }
                    } catch (e6) {}
                }
            }
        }
        /* 4a) canais das câmeras: plan.cameraChannels = N mantém só os N primeiros
           canais de cada câmera (0 = todos). As trilhas que sobram vazias somem no passo 5. */
        var nch = plan.cameraChannels || 0, chRemoved = 0;
        if (nch > 0 && camMode !== "deleted" && plan.camBlocks) {
            for (var b = 0; b < plan.camBlocks.length; b++) {
                var blk = plan.camBlocks[b];
                for (var tk = blk.start + nch; tk < blk.start + blk.size && tk < seq.audioTracks.numTracks; tk++) {
                    var cc = seq.audioTracks[tk].clips;
                    for (var jj = cc.numItems - 1; jj >= 0; jj--) {
                        try { cc[jj].remove(false, false); chRemoved++; } catch (e9) {}
                    }
                }
            }
        }
        /* 4b) cortar o áudio dos gravadores onde não há vídeo (experimental) */
        var trimmed = null;
        if (plan.trimAudio) { trimmed = MegaSinc._trimToVideo(seq, plan); }
        /* 5) remover trilhas vazias (câmeras sobem para V1, V2...) */
        var compacted = false, emptyA = [];
        for (i = 0; i < seq.audioTracks.numTracks; i++) {
            emptyA.push(seq.audioTracks[i].clips.numItems === 0);
        }
        try {
            MegaSinc._activate(seq);
            app.enableQE();
            var qs = qe.project.getActiveSequence();
            qs.removeEmptyVideoTracks();
            qs.removeEmptyAudioTracks();
            compacted = true;
        } catch (e7) { compacted = false; }
        /* 6) nomes das trilhas (quando a versão do Premiere permite) */
        var vn = plan.videoNames || [], an = plan.audioTrackNames || [];
        for (i = 0; i < vn.length && i < seq.videoTracks.numTracks; i++) {
            try { seq.videoTracks[i].name = vn[i]; } catch (e3) {}
        }
        var dst = 0;               // índice depois de remover as trilhas de áudio vazias
        for (i = 0; i < emptyA.length; i++) {
            if (compacted && emptyA[i]) { continue; }
            try { if (an[i] && dst < seq.audioTracks.numTracks) { seq.audioTracks[dst].name = an[i]; } } catch (e8) {}
            dst++;
        }
        if (unsynced && plan.unsyncedAt > 0) {
            try {
                var m = seq.markers.createMarker(plan.unsyncedAt);
                m.name = "\u2716 N\u00e3o sincronizados (" + unsynced + ")";
                m.comments = "Clipes que o Mega Sinc n\u00e3o conseguiu sincronizar.";
                try { m.setColorByIndex(1); } catch (e4) {}
            } catch (e5) {}
        }
        return MegaSinc.ok({ sequence: seq.name, sequenceId: seq.sequenceID, placed: placed,
                             failed: failed, backup: backup, backupId: backupId,
                             tracksOk: tracksOk, mismatches: mismatches, compacted: compacted,
                             trimmed: trimmed, channelsRemoved: chRemoved });
    } catch (e) { return MegaSinc.fail(e); }
};


/* Intervalos (s) cobertos por vídeo de câmera, unidos. */
MegaSinc._videoIntervals = function (plan) {
    var iv = [], i;
    for (i = 0; i < plan.items.length; i++) {
        var p = plan.items[i];
        if (p.kind === "video" && !p.unsynced) { iv.push([p.time, p.time + p.duration]); }
    }
    iv.sort(function (a, b) { return a[0] - b[0]; });
    var out = [];
    for (i = 0; i < iv.length; i++) {
        if (out.length && iv[i][0] <= out[out.length - 1][1]) {
            out[out.length - 1][1] = Math.max(out[out.length - 1][1], iv[i][1]);
        } else { out.push([iv[i][0], iv[i][1]]); }
    }
    return out;
};

MegaSinc._timecode = function (sec, fps, sep) {
    var nominal = Math.round(fps);
    var frames = Math.round(sec * fps);
    var f = frames % nominal, tot = Math.floor(frames / nominal);
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    return pad(Math.floor(tot / 3600)) + sep + pad(Math.floor(tot / 60) % 60) + sep + pad(tot % 60) + sep + pad(f);
};

/* Corta (navalha do QE) o áudio dos gravadores nas bordas dos trechos com vídeo e apaga
   o que fica fora deles. Devolve quantos pedaços foram removidos (ou null se o QE não
   permitir nesta versão). */
MegaSinc._trimToVideo = function (seq, plan) {
    try {
        MegaSinc._activate(seq);
        app.enableQE();
        var qs = qe.project.getActiveSequence();
        var fps = 1 / seq.getSettings().videoFrameRate.seconds;
        var iv = MegaSinc._videoIntervals(plan);
        var limit = plan.unsyncedAt > 0 ? plan.unsyncedAt - 0.01 : 1e12;
        var removed = 0;
        for (var t = plan.camAudioTracks; t < seq.audioTracks.numTracks; t++) {
            var track = seq.audioTracks[t];
            var cuts = [];
            for (var j = 0; j < track.clips.numItems; j++) {
                var c = track.clips[j], s0 = c.start.seconds, s1 = c.end.seconds;
                if (s0 >= limit) { continue; }
                for (var k = 0; k < iv.length; k++) {
                    if (iv[k][0] > s0 + 0.05 && iv[k][0] < s1 - 0.05) { cuts.push(iv[k][0]); }
                    if (iv[k][1] > s0 + 0.05 && iv[k][1] < s1 - 0.05) { cuts.push(iv[k][1]); }
                }
            }
            var qt = qs.getAudioTrackAt(t);
            for (var u = 0; u < cuts.length; u++) {
                var n0 = track.clips.numItems;
                qt.razor(MegaSinc._timecode(cuts[u], fps, ":"));
                if (track.clips.numItems === n0) { qt.razor(MegaSinc._timecode(cuts[u], fps, ";")); }
            }
            for (var r = track.clips.numItems - 1; r >= 0; r--) {
                var cc = track.clips[r];
                var mid = (cc.start.seconds + cc.end.seconds) / 2;
                if (mid >= limit) { continue; }
                var inside = false;
                for (var q = 0; q < iv.length; q++) { if (mid > iv[q][0] && mid < iv[q][1]) { inside = true; } }
                if (!inside) { try { cc.remove(false, false); removed++; } catch (e1) {} }
            }
        }
        return removed;
    } catch (e) { return null; }
};

MegaSinc._seqById = function (id) {
    for (var i = 0; i < app.project.sequences.numSequences; i++) {
        if (app.project.sequences[i].sequenceID === id) { return app.project.sequences[i]; }
    }
    return null;
};

MegaSinc.openSequenceById = function (id) {
    try {
        var s = MegaSinc._seqById(id);
        if (!s) { return MegaSinc.fail("Sequência não encontrada."); }
        app.project.openSequence(id);
        return MegaSinc.ok({ sequence: s.name });
    } catch (e) { return MegaSinc.fail(e); }
};

/* Multicâmera: cria uma sequência com a sincronizada aninhada (cada trilha de vídeo
   vira um ângulo) e tenta ativar a multicâmera; se a versão do Premiere não permitir
   por script, basta 1 clique (botão direito › Multicâmera › Ativar). */
MegaSinc.createMulticam = function (syncedId, name) {
    try {
        var src = MegaSinc._seqById(syncedId);
        if (!src) { return MegaSinc.fail("Sequência sincronizada não encontrada."); }
        var item = src.projectItem;
        if (!item) { return MegaSinc.fail("Não encontrei a sequência no projeto."); }
        var before = {}, i;
        for (i = 0; i < app.project.sequences.numSequences; i++) { before[app.project.sequences[i].sequenceID] = true; }
        var bin = item.getBin ? item.getBin() : app.project.rootItem;
        var made = app.project.createNewSequenceFromClips(name, [item], bin || app.project.rootItem);
        var seq = null;
        for (i = 0; i < app.project.sequences.numSequences; i++) {
            if (!before[app.project.sequences[i].sequenceID]) { seq = app.project.sequences[i]; }
        }
        if (!seq && made && made.sequenceID) { seq = made; }
        if (!seq) { return MegaSinc.fail("O Premiere não criou a sequência multicâmera."); }
        var enabled = false;
        try {
            var nested = seq.videoTracks[0].clips[0];
            if (nested && nested.setMulticam) { nested.setMulticam(true); enabled = true; }
            else if (nested && nested.setMultiCam) { nested.setMultiCam(true); enabled = true; }
        } catch (e2) { enabled = false; }
        app.project.openSequence(seq.sequenceID);
        return MegaSinc.ok({ sequence: seq.name, sequenceId: seq.sequenceID, enabled: enabled });
    } catch (e) { return MegaSinc.fail(e); }
};
